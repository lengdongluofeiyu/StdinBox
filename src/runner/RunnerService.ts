/**
 * 运行服务：把「读取配置 → 生成输入文件 → 编译 → 终端启动」串成可复用流程。
 *
 * 设计要点：
 * - 所有平台相关的路径都走 Node 的 path/fs；终端命令由 {@link buildRunCommand}
 *   按 shell 家族转义，运行阶段**直接执行被测程序**并用 shell 原生重定向喂 stdin，
 *   不经过 node / Electron / 临时脚本等任何中间层。
 * - 编译在独立进程中完成（{@link runProcess}），编译器输出实时写入 OutputChannel，
 *   同时收集起来用于终端展示与「问题」面板诊断。
 * - 程序本身在集成终端（或 Windows 独立控制台）中运行，扩展进程拿不到它的退出码，
 *   因此退出码由终端里的 shell 自己打印（{@link buildRunSequence}），扩展不伪造退出状态。
 * - 编译失败信息同时写入集成终端（临时文件 + type/cat）、「问题」面板与 OutputChannel；
 *   需要用户操作的场景由 {@link RunnerService.execute} 弹出提示。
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

/** gcc/g++ 诊断行：`file:line:column: error|warning|note: message`。 */
const COMPILER_DIAGNOSTIC_RE = /^(.+?):(\d+):(\d+):\s+(error|warning|note):\s+(.*)$/;

/** Windows 盘符绝对路径（如 `C:\src\a.cpp`）；在 posix 上跑测试时也要正确识别。 */
const WINDOWS_ABSOLUTE_RE = /^[A-Za-z]:[\\/]/;

/** 从编译器输出中解析出的一条诊断（纯数据，便于单测与 VS Code 层解耦）。 */
export interface ParsedDiagnostic {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning' | 'note';
  message: string;
}

/**
 * 解析 gcc/g++ 的 `file:line:col: severity: message` 诊断行。
 *
 * 相对路径按 `cwd` 解析为绝对路径；无法识别的行静默跳过。
 * Windows 盘符路径（如 `C:\src\a.cpp`）中的冒号不会被误判为分隔符，
 * 因为正则的非贪婪 `(.+?)` 会一直吃到 `:行:列: ` 才算匹配。
 */
export function parseCompilerDiagnostics(output: string, cwd: string): ParsedDiagnostic[] {
  const diagnostics: ParsedDiagnostic[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const match = COMPILER_DIAGNOSTIC_RE.exec(line);
    if (match === null) {
      continue;
    }
    const [, filePath, lineText, columnText, severity, message] = match;
    if (
      filePath === undefined ||
      lineText === undefined ||
      columnText === undefined ||
      severity === undefined ||
      message === undefined
    ) {
      continue;
    }
    const parsedLine = Number(lineText);
    const parsedColumn = Number(columnText);
    if (!Number.isSafeInteger(parsedLine) || parsedLine < 1 ||
        !Number.isSafeInteger(parsedColumn) || parsedColumn < 1) {
      continue;
    }
    const absolutePath =
      path.isAbsolute(filePath) || WINDOWS_ABSOLUTE_RE.test(filePath)
        ? filePath
        : path.resolve(cwd, filePath);
    diagnostics.push({
      file: absolutePath,
      line: parsedLine,
      column: parsedColumn,
      severity: severity as ParsedDiagnostic['severity'],
      message,
    });
  }
  return diagnostics;
}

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
 * `stdinBox.standard.cpp` / `stdinBox.standard.c` 里的具体标准，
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

  const configuration = vscode.workspace.getConfiguration('stdinBox', document.uri);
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
  const configuration = vscode.workspace.getConfiguration('stdinBox', document.uri);

  const gppPath = firstNonEmpty(configuration.get<string>('compilers.gppPath', 'g++'), 'g++');
  const gccPath = firstNonEmpty(configuration.get<string>('compilers.gccPath', 'gcc'), 'gcc');
  let pythonPath = firstNonEmpty(configuration.get<string>('compilers.pythonPath', 'python'), 'python');
  if (process.platform !== 'win32' && pythonPath.toLowerCase() === 'python') {
    pythonPath = 'python3';
  }

  const stackRaw = configuration.get<number>('run.stackSizeMB', 0);
  const stackSizeMB = typeof stackRaw === 'number' && Number.isFinite(stackRaw) && stackRaw > 0 ? stackRaw : 0;

  return {
    gppPath,
    gccPath,
    pythonPath,
    cppArgs: readArgumentList(configuration, 'args.cpp'),
    cArgs: readArgumentList(configuration, 'args.c'),
    pythonArgs: readArgumentList(configuration, 'args.python'),
    stackSizeMB,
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

/** 程序结束后终端里打印的退出码提示前缀（cmd / posix 共用同一句中文）。 */
export const EXIT_CODE_LABEL = '[StdinBox] 程序结束，退出码';

/** 非零退出码时的中文解释：帮助用户区分"崩溃"与"正常结束但没输出"。 */
export const NONZERO_EXIT_HINT =
  '[StdinBox] 非零退出码说明程序异常结束（崩溃/数组越界/栈溢出/除零等），请检查逻辑。';

/** 保存退出码的临时变量名；cmd 用 `%STDINBOX_EXIT%`，posix 用 `$STDINBOX_EXIT`。 */
const EXIT_VAR = 'STDINBOX_EXIT';

/**
 * 生成"运行程序 + 报告退出码"的终端命令序列（按顺序逐条 sendText）。
 *
 * 为什么必须**分多条**发送，而不是拼成一行：
 * - cmd 的 `%ERRORLEVEL%` 是**解析时**展开的。写在同一行 `a.exe & echo %ERRORLEVEL%`
 *   会在整行解析阶段就替换成上一条命令的退出码，拿不到本次程序的退出码。
 *   交互式 cmd 每次读取一行才解析执行，所以"程序一条、读退出码一条"才能读对。
 * - 读取退出码后先存进 `STDINBOX_EXIT`：后面的 `echo` 自己会把 `%ERRORLEVEL%` 重置为 0，
 *   不存变量的话第二句 `if` 永远看不到真实退出码。
 * - posix 同理：`$?` 必须紧跟在程序之后那一行，先存变量再输出。
 *
 * 返回数组的第 1 项永远是原样传入的 `command`（由 {@link buildRunCommand} 生成），
 * 其余项只做"读退出码 / 打印 / 非零提示 / 清理变量"，不含任何程序逻辑。
 */
export function buildRunSequence(command: string, shell: ShellKind): string[] {
  switch (shell) {
    case 'cmd':
      return [
        command,
        // 先落盘退出码：下一句 echo 会覆盖 %ERRORLEVEL%。
        `set "${EXIT_VAR}=%ERRORLEVEL%"`,
        `echo ${EXIT_CODE_LABEL} %${EXIT_VAR}%`,
        `if not "%${EXIT_VAR}%"=="0" echo ${NONZERO_EXIT_HINT}`,
        // 清理变量，避免污染用户后续在这个终端里的命令。
        `set "${EXIT_VAR}="`,
      ];
    case 'powershell':
      // PowerShell 里 $? 是布尔值，真实退出码在 $LASTEXITCODE。
      return [
        command,
        `$cpExit = $LASTEXITCODE; Write-Host "${EXIT_CODE_LABEL} $cpExit"`,
        `if ($cpExit -ne 0) { Write-Host "${NONZERO_EXIT_HINT}" }`,
      ];
    case 'posix':
      return [
        command,
        // $? 必须紧跟在程序之后，先存变量再输出（echo 会重置 $?）。
        `${EXIT_VAR}=$?; echo "${EXIT_CODE_LABEL} $${EXIT_VAR}"`,
        `test "$${EXIT_VAR}" -eq 0 || echo "${NONZERO_EXIT_HINT}"`,
      ];
    default: {
      const exhaustive: never = shell;
      throw new Error(`未知的 shell 类型：${String(exhaustive)}`);
    }
  }
}

/**
 * 集成终端 shell 推断结果。
 *
 * `shellPath` 只在"必须锁定实际 shell"时给出（Windows 上总是给出 cmd.exe），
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
 * 策略：
 * 1. **Windows：永远走 cmd**。无论用户默认 profile 是什么（含 PowerShell / pwsh），
 *    都显式用 `ComSpec`（缺省 `cmd.exe`）创建终端，`shellKind` 固定为 `cmd`。
 *    理由：我们发送的命令天然是 cmd 语法（`"exe" < "stdin"`），而 PowerShell 不支持
 *    `<` 输入重定向、单引号里再嵌引号还有一堆边界；强制用 cmd 执行最可靠。
 * 2. Linux/macOS：按 posix 语法；能识别 profile 就沿用用户默认 shell，
 *    无法识别也按 posix 处理（这些平台默认 profile 基本都是 posix 家族）。
 */
export function resolveTerminalShell(platform: NodeJS.Platform = process.platform): TerminalShell {
  if (platform === 'win32') {
    const comSpec = process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe';
    const shellPath = comSpec.trim().length > 0 ? comSpec : 'cmd.exe';
    const profile = readTerminalDefaultProfile(platform);
    const reason =
      profile.length > 0
        ? `Windows 强制使用 cmd（忽略默认 profile “${profile}”），命令为 cmd 语法`
        : 'Windows 强制使用 cmd，命令为 cmd 语法';
    return { shellKind: 'cmd', shellPath, reason };
  }

  const profile = readTerminalDefaultProfile(platform);
  if (profile.length > 0) {
    const kind = shellKindFromName(profile);
    if (kind !== undefined) {
      return { shellKind: kind, shellPath: undefined, reason: `默认终端 profile “${profile}”` };
    }
  }

  return { shellKind: 'posix', shellPath: undefined, reason: 'posix 默认 shell' };
}

/**
 * 是否需要在 Windows 集成终端里先切到 UTF-8 代码页（`chcp 65001 >nul`）。
 *
 * 只在 Windows（win32）且设置 `stdinBox.run.utf8Console` 为真时返回 true。
 * 抽成纯函数，便于在纯 Node（`node --test`）下验证平台与设置的组合，
 * 不涉及 VS Code API，也不读取真实环境。
 */
export function shouldUseUtf8Console(platform: NodeJS.Platform, settingEnabled: boolean): boolean {
  return platform === 'win32' && settingEnabled;
}

/**
 * 集成终端标题。
 *
 * 带版本号是为了让用户一眼确认实际安装的是哪一版扩展（同名同版本的 VSIX
 * 不会被 `code --install-extension` 覆盖，装错版本是常见故障）；
 * 版本号取不到时退化为 `StdinBox · <文件名>`，绝不出现 `vundefined`。
 */
export function terminalTitle(displayName: string, extensionVersion: string): string {
  const version = typeof extensionVersion === 'string' ? extensionVersion.trim() : '';
  return version.length > 0 ? `StdinBox v${version} · ${displayName}` : `StdinBox · ${displayName}`;
}

export class RunnerService {
  /** 复用的运行终端；undefined 表示尚未创建或已被用户关闭。 */
  private runTerminal: vscode.Terminal | undefined;

  /** 终端关闭监听器；在构造函数中创建，{@link dispose} 中释放。 */
  private readonly terminalCloseListener: vscode.Disposable;

  /** gcc/g++ 编译诊断；每次编译前清空，失败时按文件写入。 */
  private readonly diagnostics: vscode.DiagnosticCollection;

  /**
   * @param context 只取 `extensionPath`（外部控制台脚本路径）。
   * @param output 输出面板。
   * @param extensionVersion 扩展版本号，由 `context.extension.packageJSON.version` 传入；
   *   仅用于把版本写进终端标题（便于用户确认实际安装的是哪一版）。取不到时为空串。
   */
  public constructor(
    private readonly context: Pick<vscode.ExtensionContext, 'extensionPath'>,
    private readonly output: vscode.OutputChannel,
    private readonly extensionVersion: string = ''
  ) {
    // 用户关掉运行终端后必须丢弃引用，否则下次运行会把命令发进已销毁的终端。
    this.terminalCloseListener = vscode.window.onDidCloseTerminal((closed) => {
      if (closed === this.runTerminal) {
        this.runTerminal = undefined;
      }
    });
    this.diagnostics = vscode.languages.createDiagnosticCollection('stdinbox');
  }

  /**
   * 释放运行服务持有的资源。
   *
   * 只释放监听器，**不 dispose 运行终端**：终端属于用户的窗口，扩展退出时
   * 由 VS Code 自行处理；主动 dispose 还可能引入异步销毁的竞态。
   */
  public dispose(): void {
    this.terminalCloseListener.dispose();
    this.diagnostics.dispose();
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
        `无法为 ${fileName} 生成运行计划，请检查 stdinBox.standard.* 与 stdinBox.compilers.* 设置。`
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
   * 编译器 stdout/stderr 同时写入 OutputChannel 和内存缓冲区；失败时把错误写入
   * 终端（临时文件 + type/cat）、「问题」面板，并提示用户。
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
      void vscode.window.showErrorMessage(`StdinBox：${message}`);
      return false;
    }

    this.diagnostics.clear();
    this.output.appendLine(`[编译] ${plan.compiler} ${plan.compilerArgs.join(' ')}（仅显示，不经过 shell）`);
    this.output.appendLine(`[编译] 工作目录 ${cwd}`);

    // 编译器 stdout/stderr 同时进 OutputChannel 与本地缓冲区：
    // OutputChannel 保留历史记录，缓冲区用于终端展示与「问题」面板。
    const chunks: string[] = [];
    const collector = {
      append: (text: string) => {
        chunks.push(text);
        this.output.append(text);
      },
    };
    const result = await runProcess({ executable: plan.compiler, args: plan.compilerArgs, cwd }, collector);
    const compilerOutput = chunks.join('');

    if (result.error !== undefined) {
      const code = (result.error as NodeJS.ErrnoException).code;
      const failure = code === 'ENOENT'
        ? `未找到编译器“${plan.compiler}”，请在设置 stdinBox.compilers.gppPath / gccPath 中配置完整路径。`
        : `编译进程出错：${errorText(result.error)}`;
      this.reportError(failure);
      await this.showCompileErrorInTerminal(compilerOutput.length > 0 ? compilerOutput : failure, plan);
      this.publishDiagnostics(compilerOutput, cwd);
      void vscode.window.showErrorMessage('StdinBox 编译失败，错误已显示在终端。');
      return false;
    }

    if (result.code !== 0) {
      const reason =
        result.signal !== null ? `被信号 ${result.signal} 终止` : `退出码 ${String(result.code)}`;
      this.reportError(`编译失败（${reason}），编译器输出见上方与终端。`);
      await this.showCompileErrorInTerminal(compilerOutput, plan);
      this.publishDiagnostics(compilerOutput, cwd);
      void vscode.window.showErrorMessage('StdinBox 编译失败，错误已显示在终端。');
      return false;
    }

    this.output.appendLine(`[编译] 完成 → ${plan.program}`);
    return true;
  }

  /**
   * 把编译错误写入临时文件，再让集成终端 `type`（cmd）/ `cat`（posix）原样显示。
   *
   * 相比逐行 echo，这个方案不需要处理 `& | < > ^ %` 等 shell 元字符的转义：
   * 文件路径用引号包裹，内容由 type/cat 原样输出。终端复用运行终端对象，
   * 清屏后先显示错误再显示提示；不 dispose 终端（复用规则同 {@link launch}）。
   */
  private async showCompileErrorInTerminal(compilerOutput: string, plan: CompilePlan): Promise<void> {
    const shell = resolveTerminalShell();
    const errorFile = path.join(path.dirname(plan.stdinPath), 'compile-error.txt');
    const content = compilerOutput.trim().length > 0
      ? compilerOutput.trimEnd()
      : '(编译器没有输出任何内容)';
    try {
      await writeFile(errorFile, `${content}\n`, 'utf8');
    } catch (error) {
      // 写临时文件失败不应该遮蔽原本的编译失败提示。
      this.output.appendLine(`[错误] 无法写入编译错误文件 ${errorFile}：${errorText(error)}`);
      return;
    }

    const terminal = this.runTerminal ?? vscode.window.createTerminal({
      name: terminalTitle(path.basename(plan.program), this.extensionVersion),
      ...(shell.shellPath === undefined ? {} : { shellPath: shell.shellPath }),
    });
    this.runTerminal = terminal;
    terminal.show();

    const clearCommand = shell.shellKind === 'posix' ? 'clear' : 'cls';
    const quotedPath = shell.shellKind === 'posix'
      ? `"${errorFile.replace(/[\\"$`]/g, (match) => `\\${match}`)}"`
      : `"${errorFile.replace(/"/g, '""')}"`;
    const readCommand = shell.shellKind === 'posix' ? `cat ${quotedPath}` : `type ${quotedPath}`;
    if (shell.shellKind === 'posix') {
      terminal.sendText(clearCommand, true);
      terminal.sendText(readCommand, true);
    } else {
      // cmd 默认代码页是 936(GBK)，type 会把 UTF-8 文件按 GBK 解码导致中文乱码。
      // 先切到 65001(UTF-8) 再输出，中文才正确；>nul 吞掉提示行，保持界面干净。
      if (this.useUtf8Console()) {
        terminal.sendText('chcp 65001 >nul', true);
      }
      terminal.sendText(clearCommand, true);
      terminal.sendText(readCommand, true);
    }
    terminal.sendText(shell.shellKind === 'posix' ? 'echo ""' : 'echo.', true);
    terminal.sendText(
      shell.shellKind === 'posix'
        ? 'echo "[StdinBox] 编译失败，请修正后重新运行。"'
        : 'echo [StdinBox] 编译失败，请修正后重新运行。',
      true
    );
    this.output.appendLine(`[编译] 错误已写入终端：${errorFile}`);
  }

  /** 把 gcc/g++ 错误行写入「问题」面板；解析失败或无匹配时静默跳过。 */
  private publishDiagnostics(compilerOutput: string, cwd: string): void {
    const parsed = parseCompilerDiagnostics(compilerOutput, cwd);
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const item of parsed) {
      const severity = item.severity === 'error'
        ? vscode.DiagnosticSeverity.Error
        : item.severity === 'warning'
          ? vscode.DiagnosticSeverity.Warning
          : vscode.DiagnosticSeverity.Information;
      const range = new vscode.Range(item.line - 1, item.column - 1, item.line - 1, item.column);
      const diagnostic = new vscode.Diagnostic(range, item.message, severity);
      const list = byFile.get(item.file) ?? [];
      list.push(diagnostic);
      byFile.set(item.file, list);
    }
    for (const [file, list] of byFile) {
      this.diagnostics.set(vscode.Uri.file(file), list);
    }
  }

  /**
   * 在集成终端（或 Windows 独立控制台）中启动程序。
   *
   * **集成终端跨运行复用同一个终端对象**：反复点运行时不再新建终端标签，而是在
   * 原终端里先清屏（`cls` / `clear`）再发送新命令，输出始终从干净界面开始。
   * 复用绝不调用 `Terminal.dispose()`：`dispose()` 是异步的，随后创建同名终端
   * 会让新终端的 `sendText` 被丢弃/吞掉，表现为终端一片空白（连命令回显都没有）。
   * 终端被用户关闭时由构造函数注册的 `onDidCloseTerminal` 把引用清空，
   * 下次运行自然走"首次创建"分支，因此不会向已销毁的终端发命令。
   *
   * 终端分支**直接执行被测程序**，用 shell 原生的输入重定向把 stdin 文件喂进去：
   * `"<program>" < "<stdinPath>"`。不经过 node、Electron、临时脚本或 base64 负载，
   * 因此程序的 stdout/stderr 就是终端输出本身，不存在中间层吞掉输出的可能。
   * Windows 上命令固定为 cmd 语法（`<` 重定向），因此 shell 也固定为 cmd。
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

    const terminalName = terminalTitle(displayName, this.extensionVersion);
    const shell = resolveTerminalShell();
    const command = buildRunCommand(plan.program, plan.programArgs, plan.stdinPath, shell.shellKind);
    // posix 下没有 cls；cmd / PowerShell 都支持 cls（PowerShell 里是 Clear-Host 的别名）。
    const clearCommand = shell.shellKind === 'posix' ? 'clear' : 'cls';

    // 诊断信息只写 OutputChannel，绝不写进终端（否则会污染程序输出）。
    this.output.appendLine(`[运行] 终端名：${terminalName}`);
    this.output.appendLine(`[运行] cwd：${cwd}`);
    this.output.appendLine(`[运行] shellKind：${shell.shellKind}（${shell.reason}）`);
    this.output.appendLine(
      `[运行] shellPath：${shell.shellPath === undefined ? '沿用默认 profile' : shell.shellPath}`
    );
    this.output.appendLine(`[运行] 将要发送的命令：${command}`);

    let terminal = this.runTerminal;
    const reused = terminal !== undefined;
    const firstCreation = !reused;
    if (terminal === undefined) {
      // 首次运行（或上次的终端已被用户关闭）：创建终端，并记下引用供后续复用。
      terminal = vscode.window.createTerminal({
        name: terminalName,
        cwd,
        // shellPath 仅在 resolveTerminalShell 明确给出时传入（Windows 上需要锁定 cmd 时）；
        // undefined 表示完全沿用用户默认 profile。
        ...(shell.shellPath === undefined ? {} : { shellPath: shell.shellPath }),
      });
      this.runTerminal = terminal;
      this.output.appendLine('[运行] 新建终端（首次运行）');
    } else {
      this.output.appendLine('[运行] 复用已有终端');
    }
    this.output.appendLine(`[运行] 是否复用：${reused ? '是' : '否'}`);
    this.output.appendLine(`[运行] 清屏命令：${clearCommand}`);

    // 不传 preserveFocus：终端必须真正激活，否则 sendText 可能被延迟/丢弃。
    // 复用场景同样要 show，否则终端在后台时输出看不到。
    terminal.show();
    // createTerminal → show → sendText 之间不允许插入任何 await。
    // Windows 上首次创建终端后先切到 UTF-8 代码页，让程序输出（如 cout << "中文"）正确显示。
    // chcp 只在当前终端会话生效，不改系统设置；复用终端时不再重复发送。
    if (firstCreation && this.useUtf8Console()) {
      terminal.sendText('chcp 65001 >nul', true);
    }
    // 先清屏，让本次运行的输出从干净界面开始（复用时不残留上一次的输出）。
    terminal.sendText(clearCommand, true);
    // 程序本身 + 退出码报告：分多条发送，cmd 的 %ERRORLEVEL% 才能取到程序的退出码。
    const sequence = buildRunSequence(command, shell.shellKind);
    for (const line of sequence) {
      terminal.sendText(line, true);
    }
    this.output.appendLine('[运行] 已调用 sendText');
    // 校验终端真实标签名：terminal.name 是 VS Code 实际采用的名称。
    // 若这里不是 "StdinBox v<版本> · <文件名>"，说明 shell 进程替换了标签名，
    // 那正是"终端一片空白"的线索；终端总数用于确认是否新建了终端而非复用了旧的。
    this.output.appendLine(
      `[运行] 终端就绪，name=${terminal.name}，当前终端总数=${vscode.window.terminals.length}`
    );
    this.output.appendLine('[运行] 程序结束后终端会显示退出码；非零表示异常结束（崩溃/越界/栈溢出等）。');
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
          'StdinBox：无法准备运行，请查看“StdinBox”输出面板中的详细错误。'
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
      void vscode.window.showErrorMessage(`StdinBox 运行失败：${message}`);
      return false;
    }
  }

  /**
   * 运行/调试的工作区根目录。
   *
   * `stdinBox.storage.workspaceOnly` 为 false 时返回 undefined，让 core 层把构建产物放在源文件目录；
   * 单文件（未打开文件夹）场景同样返回 undefined。
   */
  public getWorkspaceRoot(document: vscode.TextDocument): string | undefined {
    if (document.uri.scheme !== 'file') {
      return undefined;
    }
    const configuration = vscode.workspace.getConfiguration('stdinBox', document.uri);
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
    return vscode.workspace.getConfiguration('stdinBox').get<boolean>('run.externalConsole', false) === true;
  }

  /** 读取 `stdinBox.run.utf8Console` 设置，用纯函数判定是否发送 chcp。 */
  private useUtf8Console(): boolean {
    const enabled = vscode.workspace.getConfiguration('stdinBox').get<boolean>('run.utf8Console', true) === true;
    return shouldUseUtf8Console(process.platform, enabled);
  }

  private reportError(message: string): void {
    this.output.appendLine(`[错误] ${message}`);
  }
}
