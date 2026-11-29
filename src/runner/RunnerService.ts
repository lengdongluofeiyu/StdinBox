/**
 * 运行服务：把「读取配置 → 生成输入文件 → 编译 → 终端启动」串成可复用流程。
 *
 * 设计要点：
 * - 所有平台相关的路径都走 Node 的 path/fs；终端命令由 {@link buildRunCommand}
 *   按 shell 家族转义，运行阶段**直接执行被测程序**并用 shell 原生重定向喂 stdin，
 *   不经过 node / Electron / 临时脚本等任何中间层。
 * - 编译在独立进程中完成（{@link runProcess}），编译器输出实时写入 OutputChannel。
 * - 程序本身在集成终端（或 Windows 独立控制台）中运行，因此扩展拿不到退出码，
 *   这里只报告「已启动」，不伪造退出状态。
 * - 失败信息统一写入 OutputChannel；需要用户操作的场景由 {@link RunnerService.execute} 弹出提示。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

import type { CompilePlan, CompilerSettings } from '../core/compilePlan';
import { createCompilePlan } from '../core/compilePlan';
import type { FileState, LanguageChoice } from '../core/fileState';
import { resolveLanguage } from '../core/language';
import { runProcess } from '../core/process';
import type { ExecutionRequest, ShellKind } from '../core/terminal';
import { startExternalConsole } from '../core/terminal';

/** prepare 的结果：调用方拿到文档、计划与所属工作区，用于后续编译/启动/调试。 */
export interface RunPreparation {
  document: vscode.TextDocument;
  plan: CompilePlan;
  workspaceFolder: vscode.WorkspaceFolder | undefined;
}

const DEFAULT_CPP_STANDARD = 'cpp17';
const DEFAULT_C_STANDARD = 'c11';

/** 可从参数里识别为源文件的扩展名（用于反查源文件目录）。 */
const SOURCE_EXTENSION = /\.(?:c|cc|cp|cpp|cxx|c\+\+|cppm|ixx|py|pyw)$/i;

function isCppStandard(value: string): value is LanguageChoice {
  return value === 'cpp11' || value === 'cpp17' || value === 'cpp20' || value === 'cpp23';
}

function isCStandard(value: string): value is LanguageChoice {
  return value === 'c11' || value === 'c17';
}

/**
 * 决定传给 {@link createCompilePlan} 的语言/标准选择。
 *
 * `auto` 时先按扩展名与 VS Code 语言模式解析出实际语言，再取
 * `cpRunner.standard.cpp` / `cpRunner.standard.c` 里的具体标准，
 * 这样编译器参数才会跟随用户设置，而不是落回 core 层的固定默认值。
 * 显式选择（cpp11 / c11 / python…）原样返回。
 */
export function readChoice(document: vscode.TextDocument, stateChoice: LanguageChoice): LanguageChoice {
  if (stateChoice !== 'auto') {
    return stateChoice;
  }

  const resolved = resolveLanguage(document.uri.fsPath, 'auto', document.languageId);
  if (resolved === null) {
    return 'auto';
  }
  if (resolved === 'python') {
    return 'python';
  }

  const configuration = vscode.workspace.getConfiguration('cpRunner', document.uri);
  if (resolved === 'cpp') {
    const configured = configuration.get<string>('standard.cpp', DEFAULT_CPP_STANDARD);
    const standard = typeof configured === 'string' ? configured.trim() : '';
    return isCppStandard(standard) ? standard : DEFAULT_CPP_STANDARD;
  }

  const configured = configuration.get<string>('standard.c', DEFAULT_C_STANDARD);
  const standard = typeof configured === 'string' ? configured.trim() : '';
  return isCStandard(standard) ? standard : DEFAULT_C_STANDARD;
}

function firstNonEmpty(value: unknown, fallback: string): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return fallback;
}

/** 读取字符串数组设置：只保留字符串项，去掉首尾空白与空项。 */
function readArgumentList(configuration: vscode.WorkspaceConfiguration, section: string): string[] {
  const raw = configuration.get<unknown>(section, []);
  if (!Array.isArray(raw)) {
    return [];
  }
  const result: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'string') {
      continue;
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * 读取并归一化编译/解释器设置。
 *
 * - Python 解释器：设置留空或保持默认 `python` 时，非 Windows 平台使用 `python3`。
 * - 参数数组只保留字符串项，去掉首尾空白与空项，避免把 `""` 传给编译器。
 */
export function readCompilerSettings(document: vscode.TextDocument): CompilerSettings {
  const configuration = vscode.workspace.getConfiguration('cpRunner', document.uri);

  const gppPath = firstNonEmpty(configuration.get<string>('compilers.gppPath', 'g++'), 'g++');
  const gccPath = firstNonEmpty(configuration.get<string>('compilers.gccPath', 'gcc'), 'gcc');
  let pythonPath = firstNonEmpty(configuration.get<string>('compilers.pythonPath', 'python'), 'python');
  if (process.platform !== 'win32' && pythonPath.toLowerCase() === 'python') {
    pythonPath = 'python3';
  }

  return {
    gppPath,
    gccPath,
    pythonPath,
    cppArgs: readArgumentList(configuration, 'args.cpp'),
    cArgs: readArgumentList(configuration, 'args.c'),
    pythonArgs: readArgumentList(configuration, 'args.python'),
  };
}

/**
 * 从编译/解释器参数里反查源文件绝对路径。
 *
 * {@link CompilePlan} 不直接暴露 sourcePath，但 C/C++ 的 `compilerArgs` 与
 * Python 的 `programArgs` 都会带上源文件绝对路径；据此确定 cwd 与终端名称。
 */
export function locateSourcePath(plan: CompilePlan): string | undefined {
  const candidates: readonly string[] = [...plan.compilerArgs, ...plan.programArgs];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.startsWith('-')) {
      continue;
    }
    if (candidate === plan.program) {
      continue;
    }
    if (!SOURCE_EXTENSION.test(candidate)) {
      continue;
    }
    return path.isAbsolute(candidate) ? candidate : path.resolve(candidate);
  }
  return undefined;
}

/** 计划是否属于 Python（无需编译）。 */
export function isPythonPlan(plan: CompilePlan): boolean {
  return plan.language === 'python' || plan.needsCompile === false;
}

/**
 * 运行/调试共用的工作目录。
 *
 * 与 {@link RunnerService.getWorkspaceRoot} 的 `storage.workspaceOnly` 判定保持一致：
 * 调用方传入的 `workspaceRoot` 为 undefined 时，回退到源文件所在目录（单文件场景），
 * 找不到源文件时再回退到程序所在目录。运行与调试必须用同一个值，否则
 * 程序相对路径行为在"运行"和"调试"之间会不一致。
 */
export function resolveRunCwd(plan: CompilePlan, workspaceRoot: string | undefined): string {
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0) {
    return workspaceRoot;
  }
  const sourcePath = locateSourcePath(plan);
  return sourcePath !== undefined ? path.dirname(sourcePath) : path.dirname(plan.program);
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

/**
 * cmd 命令行的双引号参数：内部 `"` 翻倍。
 *
 * 双引号内 cmd 不再把 `& | < > ^` 当控制符，因此路径里的空格、中文、
 * 反斜杠都无需额外处理。
 */
function quoteForCmdLine(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

/**
 * posix 双引号参数：转义 `\`、`"`、`$`、反引号，避免变量展开与命令替换。
 */
function quoteForPosixLine(value: string): string {
  const escaped = value.replace(/[\\"$`]/g, (match) => `\\${match}`);
  return `"${escaped}"`;
}

/**
 * 构造"运行程序并把 stdin 文件重定向进去"的一行命令。
 *
 * 直接让 shell 执行被测程序，不经过任何 node / Electron / 临时脚本中间层：
 * 程序自己的 stdout/stderr 就是终端输出，不存在"中间层吞掉输出"的可能。
 *
 * 各 shell 家族的写法：
 * - `cmd`：`"prog" "arg" < "stdin"`
 * - `powershell`：PowerShell **不支持** `<` 输入重定向（会报
 *   "The '<' operator is reserved for future use"），因此整条命令委托给 cmd：
 *   `cmd /c '"prog" "arg" < "stdin"'`，外层用 PowerShell 单引号字符串，
 *   内部引号原样交给 cmd，不需要再转义。
 * - `posix`：`"prog" "arg" < "stdin"`
 *
 * `stdinPath` 为空串时省略重定向（程序立即读到 EOF），不产生悬空的 `< `。
 */
export function buildRunCommand(
  program: string,
  args: string[],
  stdinPath: string,
  shell: ShellKind
): string {
  const redirect = stdinPath.length > 0;

  switch (shell) {
    case 'cmd': {
      const parts = [quoteForCmdLine(program), ...args.map(quoteForCmdLine)];
      if (redirect) {
        parts.push('<', quoteForCmdLine(stdinPath));
      }
      return parts.join(' ');
    }
    case 'powershell': {
      // 内部用 cmd 语法，外层 PowerShell 单引号：单引号内只有 `'` 需要翻倍。
      const parts = [quoteForCmdLine(program), ...args.map(quoteForCmdLine)];
      if (redirect) {
        parts.push('<', quoteForCmdLine(stdinPath));
      }
      return `cmd /c '${parts.join(' ').replace(/'/g, "''")}'`;
    }
    case 'posix': {
      const parts = [quoteForPosixLine(program), ...args.map(quoteForPosixLine)];
      if (redirect) {
        parts.push('<', quoteForPosixLine(stdinPath));
      }
      return parts.join(' ');
    }
    default: {
      const exhaustive: never = shell;
      throw new Error(`未知的 shell 类型：${String(exhaustive)}`);
    }
  }
}

/**
 * 集成终端 shell 推断结果。
 *
 * `shellPath` 只在"必须锁定实际 shell"时给出（Windows 未配置/无法识别 profile），
 * 此时 VS Code 会用这个可执行文件创建终端，命令语法与实际 shell 一定一致。
 */
export interface TerminalShell {
  shellKind: ShellKind;
  /** 需要显式指定的 shell 可执行文件；undefined 表示沿用用户默认 profile。 */
  shellPath: string | undefined;
  /** 用于输出面板的诊断说明。 */
  reason: string;
}

/** 从 profile 名推断 shell 家族；无法识别时返回 undefined（不猜）。 */
function shellKindFromName(profile: string): ShellKind | undefined {
  const normalized = profile.toLowerCase();
  // PowerShell 名字里也含 "sh"，必须先判。
  if (normalized.includes('pwsh') || normalized.includes('powershell')) {
    return 'powershell';
  }
  if (normalized.includes('cmd') || normalized.includes('command prompt')) {
    return 'cmd';
  }
  if (
    normalized.includes('bash') ||
    normalized.includes('zsh') ||
    normalized.includes('fish') ||
    normalized.includes('wsl') ||
    normalized.includes('sh')
  ) {
    return 'posix';
  }
  return undefined;
}

function readTerminalDefaultProfile(platform: NodeJS.Platform): string {
  const key =
    platform === 'win32'
      ? 'defaultProfile.windows'
      : platform === 'darwin'
        ? 'defaultProfile.osx'
        : 'defaultProfile.linux';
  try {
    const configured = vscode.workspace.getConfiguration('terminal.integrated').get<unknown>(key);
    return typeof configured === 'string' ? configured.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 决定终端 shell 家族，并保证"命令语法 == 实际 shell"。
 *
 * 策略（宁可不猜，也不往未知 shell 里发错语法的命令）：
 * 1. 用户显式配置了可识别的 `terminal.integrated.defaultProfile.<平台>`：
 *    用对应语法，且**不覆盖** shellPath，完全尊重用户 profile（含其 shellArgs）。
 * 2. Windows 上未配置或名字无法识别：显式用 `ComSpec`（缺省 `cmd.exe`）创建终端，
 *    语法固定为 cmd。VS Code 新版默认 profile 可能是 cmd 也可能是 PowerShell，
 *    只有锁定 shellPath 才能保证 `set "VAR=1" && ...` 一定被正确解释。
 * 3. Linux/macOS 未配置或名字无法识别：按 posix 语法，沿用用户默认 shell
 *    （这些平台默认 profile 基本都是 posix 家族）。
 *
 * 已知局限：Windows 上自定义 profile（名字里没有 pwsh/powershell/cmd 等关键字，
 * 底层却是 PowerShell）会被当成 cmd 处理——此时我们强制使用 cmd.exe，命令仍然正确，
 * 只是没有复用用户的自定义 profile。
 */
export function resolveTerminalShell(platform: NodeJS.Platform = process.platform): TerminalShell {
  const profile = readTerminalDefaultProfile(platform);
  if (profile.length > 0) {
    const kind = shellKindFromName(profile);
    if (kind !== undefined) {
      return { shellKind: kind, shellPath: undefined, reason: `默认终端 profile “${profile}”` };
    }
  }

  if (platform === 'win32') {
    const comSpec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe';
    const shellPath = comSpec.trim().length > 0 ? comSpec : 'cmd.exe';
    const reason =
      profile.length > 0
        ? `无法识别默认终端 profile “${profile}”，改用 ${shellPath}`
        : `未配置默认终端 profile，改用 ${shellPath}`;
    return { shellKind: 'cmd', shellPath, reason };
  }

  return { shellKind: 'posix', shellPath: undefined, reason: 'posix 默认 shell' };
}

export class RunnerService {
  /** 复用的运行终端：同一扩展会话内所有运行都在这一个终端里，避免标签堆积。 */
  private runTerminal: vscode.Terminal | undefined;

  public constructor(
    private readonly context: Pick<vscode.ExtensionContext, 'extensionPath'>,
    private readonly output: vscode.OutputChannel
  ) {}

  /** 释放缓存的终端引用（终端已被用户关闭时不要继续复用）。 */
  public dispose(): void {
    this.runTerminal = undefined;
  }

  /**
   * 校验文档、解析语言、生成编译计划并把输入写入 stdin 文件。
   *
   * 返回 `null` 表示无法运行；原因已写入 OutputChannel，调用方可据此决定是否弹窗。
   */
  public async prepare(
    document: vscode.TextDocument,
    state: FileState,
    workspaceRoot: string | undefined
  ): Promise<RunPreparation | null> {
    if (document.uri.scheme !== 'file') {
      this.reportError(`只支持本地文件，当前文档不是 file 协议：${document.uri.toString(true)}`);
      return null;
    }

    const sourcePath = document.uri.fsPath;
    const fileName = path.basename(sourcePath);
    const choice = readChoice(document, state.language);
    const settings = readCompilerSettings(document);

    const resolved = resolveLanguage(sourcePath, choice, document.languageId);
    if (resolved === null) {
      this.reportError(
        `无法识别 ${fileName} 的语言。支持 .c / .cpp / .py，可在输入面板中手动指定语言。`
      );
      return null;
    }

    let plan: CompilePlan | null = null;
    try {
      plan = createCompilePlan(sourcePath, choice, settings, process.platform, workspaceRoot);
    } catch (error) {
      this.reportError(`生成运行计划失败：${errorText(error)}`);
      return null;
    }
    if (plan === null) {
      this.reportError(
        `无法为 ${fileName} 生成运行计划，请检查 cpRunner.standard.* 与 cpRunner.compilers.* 设置。`
      );
      return null;
    }

    const stdin = typeof state.stdin === 'string' ? state.stdin : '';
    try {
      await mkdir(path.dirname(plan.stdinPath), { recursive: true });
      await writeFile(plan.stdinPath, stdin, 'utf8');
    } catch (error) {
      this.reportError(`写入输入文件失败：${errorText(error)}（${plan.stdinPath}）`);
      return null;
    }

    this.output.appendLine(`[准备] ${fileName} · ${choice} · 输入 ${plan.stdinPath}（${stdin.length} 字符）`);
    return {
      document,
      plan,
      workspaceFolder: vscode.workspace.getWorkspaceFolder(document.uri),
    };
  }

  /**
   * 按计划编译。Python 无需编译直接返回 true。
   *
   * 编译器 stdout/stderr 通过 OutputChannel 实时显示；失败时返回 false 并提示用户。
   */
  public async compile(plan: CompilePlan): Promise<boolean> {
    if (isPythonPlan(plan)) {
      this.output.appendLine('[编译] Python 无需编译，直接运行。');
      return true;
    }

    const sourcePath = locateSourcePath(plan);
    const cwd = sourcePath ? path.dirname(sourcePath) : path.dirname(plan.program);
    const programDirectory = path.dirname(plan.program);

    try {
      await mkdir(programDirectory, { recursive: true });
    } catch (error) {
      const message = `无法创建输出目录 ${programDirectory}：${errorText(error)}`;
      this.reportError(message);
      void vscode.window.showErrorMessage(`CP Runner：${message}`);
      return false;
    }

    this.output.appendLine(`[编译] ${plan.compiler} ${plan.compilerArgs.join(' ')}（仅显示，不经过 shell）`);
    this.output.appendLine(`[编译] 工作目录 ${cwd}`);

    const result = await runProcess({ executable: plan.compiler, args: plan.compilerArgs, cwd }, this.output);

    if (result.error !== undefined) {
      const code = (result.error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        const message = `未找到编译器“${plan.compiler}”，请在设置 cpRunner.compilers.gppPath / gccPath 中配置完整路径。`;
        this.reportError(message);
        void vscode.window.showErrorMessage(`CP Runner：${message}`);
        return false;
      }
      const message = `编译进程出错：${errorText(result.error)}`;
      this.reportError(message);
      void vscode.window.showErrorMessage(`CP Runner：${message}`);
      return false;
    }

    if (result.code !== 0) {
      const reason =
        result.signal !== null ? `被信号 ${result.signal} 终止` : `退出码 ${String(result.code)}`;
      this.reportError(`编译失败（${reason}），编译器输出见上方。`);
      void vscode.window.showErrorMessage('CP Runner 编译失败，请查看输出面板中的编译器错误。');
      return false;
    }

    this.output.appendLine(`[编译] 完成 → ${plan.program}`);
    return true;
  }

  /**
   * 在集成终端（或 Windows 独立控制台）中启动程序。
   *
   * 终端分支**直接执行被测程序**，用 shell 原生的输入重定向把 stdin 文件喂进去：
   * `"<program>" < "<stdinPath>"`。不经过 node、Electron、临时脚本或 base64 负载，
   * 因此程序的 stdout/stderr 就是终端输出本身，不存在中间层吞掉输出的可能。
   * PowerShell 不支持 `<`，由 {@link buildRunCommand} 委托给 `cmd /c`。
   */
  public async launch(plan: CompilePlan, workspaceRoot: string | undefined): Promise<void> {
    const cwd = resolveRunCwd(plan, workspaceRoot);
    const request: ExecutionRequest = {
      executable: plan.program,
      args: plan.programArgs,
      cwd,
      stdinPath: plan.stdinPath,
    };
    const sourcePath = locateSourcePath(plan);
    const displayName = path.basename(sourcePath ?? plan.program);
    const runnerPath = path.join(this.context.extensionPath, 'dist', 'terminalRunner.js');

    if (this.useExternalConsole()) {
      await startExternalConsole(request, process.execPath, runnerPath);
      this.output.appendLine(`[运行] 已在独立控制台窗口启动 ${displayName}（工作目录 ${cwd}）。`);
      return;
    }

    const terminalName = `CP Runner · ${displayName}`;
    const shell = resolveTerminalShell();
    const command = buildRunCommand(plan.program, plan.programArgs, plan.stdinPath, shell.shellKind);

    // 清理同名遗留终端（例如上一个会话留下的），避免用户看到多个同名标签。
    for (const existing of vscode.window.terminals) {
      if (existing.name === terminalName) {
        existing.dispose();
      }
    }

    // 复用同一个终端：已有一个仍然存活的就 dispose 掉重建（VS Code 的 Terminal
    // 一旦启动进程就无法再换命令重跑，所以"清屏重跑"要靠重建终端实现）。
    // 这样同一时刻最多只留一个 CP Runner 终端，不会随运行次数堆积标签。
    this.runTerminal?.dispose();
    const terminal = vscode.window.createTerminal({
      name: terminalName,
      cwd,
      // shellPath 仅在 resolveTerminalShell 无法识别用户 profile 时给出（Windows 上是
      // cmd.exe），此时命令语法固定为 cmd，两者必然一致；否则沿用用户默认 profile。
      ...(shell.shellPath === undefined ? {} : { shellPath: shell.shellPath }),
    });
    this.runTerminal = terminal;
    terminal.show(true);
    // true = 发送后回车执行；命令行只含程序名与重定向，回显很短，不遮挡程序输出。
    terminal.sendText(command, true);

    this.output.appendLine(`[运行] 已在终端“${terminalName}”中启动 ${displayName}（工作目录 ${cwd}）。`);
    this.output.appendLine(`[运行] shell=${shell.shellKind}（${shell.reason}），命令：${command}`);
    this.output.appendLine('[运行] 程序在终端中独立运行，退出码不会回传到扩展。');
  }

  /** prepare + compile + launch；异常写入输出面板并提示用户。 */
  public async execute(
    document: vscode.TextDocument,
    state: FileState,
    workspaceRoot: string | undefined
  ): Promise<boolean> {
    try {
      const preparation = await this.prepare(document, state, workspaceRoot);
      if (preparation === null) {
        void vscode.window.showErrorMessage(
          'CP Runner：无法准备运行，请查看“CP Runner”输出面板中的详细错误。'
        );
        return false;
      }

      const compiled = await this.compile(preparation.plan);
      if (!compiled) {
        return false;
      }

      await this.launch(preparation.plan, workspaceRoot);
      return true;
    } catch (error) {
      const message = errorText(error);
      this.reportError(`运行失败：${message}`);
      void vscode.window.showErrorMessage(`CP Runner 运行失败：${message}`);
      return false;
    }
  }

  /**
   * 运行/调试的工作区根目录。
   *
   * `cpRunner.storage.workspaceOnly` 为 false 时返回 undefined，让 core 层把构建产物放在源文件目录；
   * 单文件（未打开文件夹）场景同样返回 undefined。
   */
  public getWorkspaceRoot(document: vscode.TextDocument): string | undefined {
    if (document.uri.scheme !== 'file') {
      return undefined;
    }
    const configuration = vscode.workspace.getConfiguration('cpRunner', document.uri);
    const workspaceOnly = configuration.get<boolean>('storage.workspaceOnly', true);
    if (workspaceOnly === false) {
      return undefined;
    }
    return vscode.workspace.getWorkspaceFolder(document.uri)?.uri.fsPath;
  }

  private useExternalConsole(): boolean {
    if (process.platform !== 'win32') {
      return false;
    }
    return vscode.workspace.getConfiguration('cpRunner').get<boolean>('run.externalConsole', false) === true;
  }

  private reportError(message: string): void {
    this.output.appendLine(`[错误] ${message}`);
  }
}
