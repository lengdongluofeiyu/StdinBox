/**
 * 调试服务：把运行准备结果翻译成 VS Code 调试配置并交给调试 API。
 *
 * 设计要点：
 * - 不自己拉起 gdb/lldb/debugpy，只用 `vscode.debug.startDebugging` 复用已安装的调试扩展。
 * - stdin 复用运行阶段的输入文件：
 *   - C/C++（cpptools）：按 cpptools 约定把重定向写进 `args: ['<', stdinPath]`；
 *   - C/C++（CodeLLDB）：使用 `stdio: [stdinPath, null, null]`；
 *   - Python（debugpy）：debugpy 无法直接指定 stdin 文件，这里生成一个极薄的 bootstrap 脚本，
 *     重定向 stdin 后用 `runpy.run_path` 执行用户源文件，断点仍落在用户源码上。
 * - 缺失调试扩展时给出带「安装扩展」按钮的错误提示。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { CompilePlan } from '../core/compilePlan';
import type { FileState } from '../core/fileState';
import {
  isPythonPlan,
  locateSourcePath,
  readCompilerSettings,
  resolveRunCwd,
} from '../runner/RunnerService';
import type { RunPreparation } from '../runner/RunnerService';

const CPPTOOLS_EXTENSION = 'ms-vscode.cpptools';
const CODELLDB_EXTENSION = 'vadimcn.vscode-lldb';
const DEBUGPY_EXTENSION = 'ms-python.debugpy';

const INSTALL_ACTION = '安装扩展';

/** `cpRunner.debug.console` 的三种取值。 */
export type DebugConsoleSetting = 'integratedTerminal' | 'internalConsole' | 'newExternalWindow';

/** 把统一控制台设置映射到各调试器自己的字段。 */
export interface DebugConsoleMapping {
  /** cppdbg：仅 newExternalWindow 开独立窗口。 */
  cppExternalConsole: boolean;
  /** CodeLLDB：terminal 字段。 */
  lldbTerminal: 'integrated' | 'console' | 'external';
  /** debugpy：console 字段。 */
  debugpyConsole: 'integratedTerminal' | 'internalConsole' | 'externalTerminal';
}

/** 归一化控制台设置；非法值回退到集成终端。 */
export function normalizeDebugConsole(value: unknown): DebugConsoleSetting {
  return value === 'internalConsole' || value === 'newExternalWindow' || value === 'integratedTerminal'
    ? value
    : 'integratedTerminal';
}

/** 把统一控制台设置映射到 cppdbg / CodeLLDB / debugpy 各自的字段。 */
export function mapDebugConsole(value: unknown): DebugConsoleMapping {
  switch (normalizeDebugConsole(value)) {
    case 'internalConsole':
      return { cppExternalConsole: false, lldbTerminal: 'console', debugpyConsole: 'internalConsole' };
    case 'newExternalWindow':
      return { cppExternalConsole: true, lldbTerminal: 'external', debugpyConsole: 'externalTerminal' };
    case 'integratedTerminal':
    default:
      return { cppExternalConsole: false, lldbTerminal: 'integrated', debugpyConsole: 'integratedTerminal' };
  }
}

/**
 * Python 调试用的 bootstrap 脚本。
 *
 * 先保存 argv 再改写，避免 `sys.argv[1]` 在重排后失效；
 * `run_path(..., run_name='__main__')` 保证 `if __name__ == '__main__'` 分支照常执行。
 */
export function pythonBootstrapSource(): string {
  return [
    '# 由 CP Runner 自动生成：把输入文件接到 stdin，再以 __main__ 执行目标脚本。',
    'import runpy',
    'import sys',
    '',
    '_stdin_path = sys.argv[1]',
    '_source_path = sys.argv[2]',
    'sys.stdin = open(_stdin_path, "r", encoding="utf-8", errors="replace")',
    'sys.argv = [_source_path]',
    'runpy.run_path(_source_path, run_name="__main__")',
    '',
  ].join('\n');
}

/**
 * cppdbg 的启动配置。
 *
 * cpptools 约定：`args` 中的 `'<'` + 文件路径表示把该文件接到被测程序的标准输入。
 * `MIMode` 跟随平台（Windows/Linux 用 gdb，macOS 用 lldb）。
 */
export function cppdbgConfiguration(
  plan: CompilePlan,
  cwd: string,
  mapping: DebugConsoleMapping,
  platform: NodeJS.Platform = process.platform
): vscode.DebugConfiguration {
  return {
    type: 'cppdbg',
    request: 'launch',
    name: 'CP Runner 调试',
    program: plan.program,
    cwd,
    args: ['<', plan.stdinPath],
    stopAtEntry: false,
    externalConsole: mapping.cppExternalConsole,
    MIMode: platform === 'darwin' ? 'lldb' : 'gdb',
    setupCommands: [
      { description: 'Enable pretty-printing', text: '-enable-pretty-printing', ignoreFailures: true },
    ],
  };
}

/** CodeLLDB 的启动配置：`stdio` 第一项直接接输入文件。 */
export function lldbConfiguration(
  plan: CompilePlan,
  cwd: string,
  mapping: DebugConsoleMapping
): vscode.DebugConfiguration {
  return {
    type: 'lldb',
    request: 'launch',
    name: 'CP Runner 调试',
    program: plan.program,
    cwd,
    args: [],
    stdio: [plan.stdinPath, null, null],
    terminal: mapping.lldbTerminal,
    sourceLanguages: ['cpp', 'c'],
  };
}

/**
 * debugpy 的启动配置：以 bootstrap 脚本为 program，参数为「输入文件、目标源文件」。
 *
 * bootstrap 只负责重定向 stdin 与 `runpy`，断点仍然命中用户源文件。
 */
export function debugpyConfiguration(
  bootstrapPath: string,
  stdinPath: string,
  sourcePath: string,
  cwd: string,
  mapping: DebugConsoleMapping,
  interpreter: string | undefined
): vscode.DebugConfiguration {
  const config: vscode.DebugConfiguration = {
    type: 'debugpy',
    request: 'launch',
    name: 'CP Runner 调试',
    program: bootstrapPath,
    args: [stdinPath, sourcePath],
    cwd,
    console: mapping.debugpyConsole,
    justMyCode: false,
    redirectOutput: true,
  };
  if (typeof interpreter === 'string' && interpreter.length > 0) {
    config.python = interpreter;
  }
  return config;
}

function errorText(value: unknown): string {
  if (value instanceof Error) {
    return value.message;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'object' && value !== null && 'message' in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string') {
      return message;
    }
  }
  return String(value);
}

function readDebugConsoleSetting(): DebugConsoleSetting {
  try {
    return normalizeDebugConsole(
      vscode.workspace.getConfiguration('cpRunner').get<string>('debug.console', 'integratedTerminal')
    );
  } catch {
    return 'integratedTerminal';
  }
}

/**
 * 读取 Python 解释器路径（debugpy 的 `python` 字段）。
 *
 * 直接复用 {@link readCompilerSettings}，保证运行与调试使用同一解释器；
 * 读取失败时回退到平台默认（Windows `python`，其他平台 `python3`）。
 */
export function readPythonInterpreter(document: vscode.TextDocument): string | undefined {
  try {
    const settings = readCompilerSettings(document);
    const pythonPath = typeof settings.pythonPath === 'string' ? settings.pythonPath.trim() : '';
    if (pythonPath.length > 0) {
      return pythonPath;
    }
  } catch {
    // 设置读取失败时回退到平台默认解释器
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

export class DebugService {
  public constructor(private readonly output: vscode.OutputChannel) {}

  /**
   * 启动调试会话。
   *
   * @param preparation {@link RunnerService.prepare} 的结果（编译计划与输入文件已就绪）
   * @returns 是否成功交给 VS Code 启动调试
   */
  public async start(preparation: RunPreparation, state: FileState): Promise<boolean> {
    const { document, plan, workspaceFolder } = preparation;

    try {
      const sourcePath = locateSourcePath(plan) ?? document.uri.fsPath;
      // 与 RunnerService.launch 使用同一个 cwd 规则（含 storage.workspaceOnly 判定），
      // 避免"运行"与"调试"下的相对路径行为不一致。
      const cwd = resolveRunCwd(plan, this.readWorkspaceRoot(document));
      const mapping = mapDebugConsole(readDebugConsoleSetting());

      this.output.appendLine(
        `[调试] 源文件 ${sourcePath} · 输入 ${plan.stdinPath}（${state.stdin.length} 字符）`
      );

      if (isPythonPlan(plan)) {
        return await this.startPython(document, plan, sourcePath, cwd, mapping, workspaceFolder);
      }
      return await this.startNative(plan, cwd, mapping, workspaceFolder);
    } catch (error) {
      const message = errorText(error);
      this.output.appendLine(`[错误] 调试启动失败：${message}`);
      void vscode.window.showErrorMessage(`CP Runner 调试启动失败：${message}`);
      return false;
    }
  }

  /**
   * 读取调试用的工作区根目录。
   *
   * 与 {@link RunnerService.getWorkspaceRoot} 同规则：`cpRunner.storage.workspaceOnly` 为 false
   * 时返回 undefined，让 cwd 回退到源文件目录。
   */
  private readWorkspaceRoot(document: vscode.TextDocument): string | undefined {
    if (document.uri.scheme !== 'file') {
      return undefined;
    }
    try {
      const workspaceOnly = vscode.workspace
        .getConfiguration('cpRunner', document.uri)
        .get<boolean>('storage.workspaceOnly', true);
      if (workspaceOnly === false) {
        return undefined;
      }
    } catch {
      // 设置读取失败时按默认（工作区根）处理
    }
    return vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
  }

  /** C/C++：优先 cpptools（cppdbg），退而 CodeLLDB（lldb）。 */
  private async startNative(
    plan: CompilePlan,
    cwd: string,
    mapping: DebugConsoleMapping,
    workspaceFolder: vscode.WorkspaceFolder | undefined
  ): Promise<boolean> {
    const cpptools = vscode.extensions.getExtension(CPPTOOLS_EXTENSION);
    if (cpptools !== undefined) {
      await this.ensureActive(cpptools);
      this.output.appendLine(`[调试] 使用 cpptools（cppdbg），工作目录 ${cwd}`);
      return await this.launchSession(workspaceFolder, cppdbgConfiguration(plan, cwd, mapping));
    }

    const codeLldb = vscode.extensions.getExtension(CODELLDB_EXTENSION);
    if (codeLldb !== undefined) {
      await this.ensureActive(codeLldb);
      this.output.appendLine(`[调试] 使用 CodeLLDB（lldb），工作目录 ${cwd}`);
      return await this.launchSession(workspaceFolder, lldbConfiguration(plan, cwd, mapping));
    }

    this.output.appendLine('[错误] 未找到 C/C++ 调试扩展（ms-vscode.cpptools / vadimcn.vscode-lldb）。');
    await this.promptInstall(CPPTOOLS_EXTENSION, 'C/C++（ms-vscode.cpptools）');
    return false;
  }

  /** Python：使用 debugpy + bootstrap 脚本注入 stdin。 */
  private async startPython(
    document: vscode.TextDocument,
    plan: CompilePlan,
    sourcePath: string,
    cwd: string,
    mapping: DebugConsoleMapping,
    workspaceFolder: vscode.WorkspaceFolder | undefined
  ): Promise<boolean> {
    const extension = vscode.extensions.getExtension(DEBUGPY_EXTENSION);
    if (extension === undefined) {
      this.output.appendLine(`[错误] 未找到 Python 调试扩展（${DEBUGPY_EXTENSION}）。`);
      await this.promptInstall(DEBUGPY_EXTENSION, 'Python（ms-python.debugpy）');
      return false;
    }
    await this.ensureActive(extension);

    const bootstrapPath = path.join(path.dirname(plan.stdinPath), 'stdinBootstrap.py');
    await mkdir(path.dirname(bootstrapPath), { recursive: true });
    await writeFile(bootstrapPath, pythonBootstrapSource(), 'utf8');

    const interpreter = readPythonInterpreter(document);
    const config = debugpyConfiguration(
      bootstrapPath,
      plan.stdinPath,
      sourcePath,
      cwd,
      mapping,
      interpreter
    );

    this.output.appendLine(`[调试] 使用 debugpy（stdin bootstrap：${bootstrapPath}），工作目录 ${cwd}`);
    this.output.appendLine('[调试] 断点会命中用户源文件：bootstrap 仅重定向 stdin 后 runpy 执行目标脚本。');
    return await this.launchSession(workspaceFolder, config);
  }

  private async launchSession(
    workspaceFolder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): Promise<boolean> {
    const started = await vscode.debug.startDebugging(workspaceFolder, config);
    if (!started) {
      this.output.appendLine('[错误] VS Code 拒绝启动调试会话（startDebugging 返回 false）。');
      void vscode.window.showErrorMessage(
        'CP Runner：无法启动调试会话，请检查调试扩展是否已安装并启用。'
      );
      return false;
    }
    this.output.appendLine('[调试] 调试会话已启动。');
    return true;
  }

  private async ensureActive(extension: vscode.Extension<unknown>): Promise<void> {
    if (extension.isActive) {
      return;
    }
    try {
      await extension.activate();
    } catch (error) {
      this.output.appendLine(`[警告] 激活调试扩展失败：${errorText(error)}`);
    }
  }

  private async promptInstall(extensionId: string, label: string): Promise<void> {
    const choice = await vscode.window.showErrorMessage(
      `CP Runner：未找到 ${label} 调试扩展，安装后即可断点调试。`,
      INSTALL_ACTION
    );
    if (choice === INSTALL_ACTION) {
      try {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', extensionId);
      } catch (error) {
        this.output.appendLine(`[错误] 打开扩展安装失败：${errorText(error)}`);
      }
    }
  }
}
