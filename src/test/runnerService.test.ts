/**
 * `runner/RunnerService.ts` 的单元测试。
 *
 * 这些模块依赖 `vscode`，而测试跑在纯 Node（`node --test dist/test`）下，
 * 因此这里用 `Module._load` 钩子注入一个最小 `vscode` 替身，
 * 只覆盖纯逻辑（设置读取、语言选择、路径反查、工作区根与 shell 判定），
 * 不启动真实终端，也不真正编译。
 *
 * 所有路径都用 `path.join` 生成，保证断言在任意平台成立。
 */

import { strict as assert } from 'assert';
import Module from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';

import type * as vscode from 'vscode';

import type { CompilePlan } from '../core/compilePlan';

interface LoaderModule {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
}

/** 终端替身：记录 show / sendText / dispose 调用，用于验证复用行为。 */
interface FakeTerminal {
  name: string;
  /** 收到的 sendText 文本（按调用顺序）。 */
  sent: string[];
  /** show 调用次数。 */
  shown: number;
  /** 是否被 dispose 过；复用实现绝不允许对已有终端 dispose。 */
  disposed: boolean;
  show(): void;
  sendText(text: string, addNewLine?: boolean): void;
  dispose(): void;
}

/** 可变的配置与工作区状态，供替身读取。 */
const state: {
  settings: Map<string, unknown>;
  workspaceFolderPath: string | undefined;
  terminals: FakeTerminal[];
  closeListeners: Array<(terminal: FakeTerminal) => void>;
} = {
  settings: new Map<string, unknown>(),
  workspaceFolderPath: undefined,
  terminals: [],
  closeListeners: [],
};

function createFakeTerminal(name: string): FakeTerminal {
  return {
    name,
    sent: [],
    shown: 0,
    disposed: false,
    show() {
      this.shown += 1;
    },
    sendText(text: string) {
      this.sent.push(text);
    },
    dispose() {
      this.disposed = true;
    },
  };
}

/** 模拟用户关闭终端：标记销毁并触发所有 onDidCloseTerminal 监听器。 */
function closeFakeTerminal(terminal: FakeTerminal): void {
  terminal.disposed = true;
  state.terminals = state.terminals.filter((item) => item !== terminal);
  for (const listener of [...state.closeListeners]) {
    listener(terminal);
  }
}

/** 工作目录：测试里所有路径都挂在这个绝对路径下。 */
const WORK = path.join(process.cwd(), 'work');

function setSetting(key: string, value: unknown): void {
  state.settings.set(key, value);
}

function resetState(): void {
  state.settings.clear();
  state.workspaceFolderPath = undefined;
  state.terminals = [];
  state.closeListeners = [];
}

const vscodeStub = {
  workspace: {
    getConfiguration(section?: string) {
      return {
        get(key: string, defaultValue?: unknown): unknown {
          const fullKey = section ? `${section}.${key}` : key;
          return state.settings.has(fullKey) ? state.settings.get(fullKey) : defaultValue;
        },
      };
    },
    getWorkspaceFolder(): unknown {
      const folderPath = state.workspaceFolderPath;
      if (folderPath === undefined) {
        return undefined;
      }
      return { uri: { scheme: 'file', fsPath: folderPath, path: folderPath } };
    },
  },
  window: {
    get terminals(): FakeTerminal[] {
      return state.terminals;
    },
    createTerminal(options: { name?: string }): FakeTerminal {
      const terminal = createFakeTerminal(options.name ?? 'terminal');
      state.terminals.push(terminal);
      return terminal;
    },
    onDidCloseTerminal(listener: (terminal: FakeTerminal) => void): { dispose(): void } {
      state.closeListeners.push(listener);
      return {
        dispose() {
          state.closeListeners = state.closeListeners.filter((item) => item !== listener);
        },
      };
    },
  },
  languages: {
    createDiagnosticCollection(): { set(): void; clear(): void; dispose(): void } {
      return { set() {}, clear() {}, dispose() {} };
    },
  },
  Uri: {
    file(fsPath: string): { scheme: string; fsPath: string } {
      return { scheme: 'file', fsPath };
    },
  },
  Range: class {
    constructor(
      public readonly startLine: number,
      public readonly startCharacter: number,
      public readonly endLine: number,
      public readonly endCharacter: number
    ) {}
  },
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2 },
  Diagnostic: class {
    constructor(
      public readonly range: unknown,
      public readonly message: string,
      public readonly severity: number
    ) {}
  },
};

function installVscodeStub(): void {
  const loader = Module as unknown as LoaderModule;
  const original = loader._load;
  loader._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    if (request === 'vscode') {
      return vscodeStub;
    }
    return original.call(loader, request, parent, isMain);
  };
}

installVscodeStub();

// 必须在安装替身之后加载被测模块。
const runnerService = require('../runner/RunnerService') as typeof import('../runner/RunnerService');
const {
  RunnerService,
  buildRunCommand,
  buildRunSequence,
  isPythonPlan,
  locateSourcePath,
  parseCompilerDiagnostics,
  readChoice,
  readCompilerSettings,
  resolveRunCwd,
  resolveTerminalShell,
  shouldUseUtf8Console,
  terminalTitle,
} = runnerService;

function fakeDocument(fsPath: string, languageId: string): vscode.TextDocument {
  return {
    uri: { scheme: 'file', fsPath, path: fsPath.split(path.sep).join('/') },
    languageId,
  } as unknown as vscode.TextDocument;
}

function fakeOutput(): vscode.OutputChannel {
  return { appendLine() {}, append() {} } as unknown as vscode.OutputChannel;
}

const SOURCE = path.join(WORK, 'a.cpp');
const BIN_DIR = path.join(WORK, 'bin');
const PROGRAM = path.join(BIN_DIR, 'a.exe');
const STDIN = path.join(BIN_DIR, 'a.stdin.txt');

function fakePlan(overrides: Partial<CompilePlan> = {}): CompilePlan {
  return {
    language: 'cpp',
    compiler: 'g++',
    compilerArgs: ['-std=c++17', '-g', SOURCE, '-o', PROGRAM],
    program: PROGRAM,
    programArgs: [],
    stdinPath: STDIN,
    needsCompile: true,
    ...overrides,
  };
}

test('readCompilerSettings 返回默认编译器与平台相关 Python 解释器', () => {
  resetState();
  const settings = readCompilerSettings(fakeDocument(SOURCE, 'cpp'));
  assert.equal(settings.gppPath, 'g++');
  assert.equal(settings.gccPath, 'gcc');
  assert.equal(settings.pythonPath, process.platform === 'win32' ? 'python' : 'python3');
  assert.deepEqual(settings.cppArgs, []);
  assert.deepEqual(settings.cArgs, []);
  assert.deepEqual(settings.pythonArgs, []);
});

test('readCompilerSettings 使用配置路径并去掉首尾空白', () => {
  resetState();
  const gpp = path.join(WORK, 'mingw', 'g++.exe');
  const python = path.join(WORK, 'Python311', 'python.exe');
  setSetting('cpRunner.compilers.gppPath', `  ${gpp}  `);
  setSetting('cpRunner.compilers.pythonPath', ` ${python} `);
  const settings = readCompilerSettings(fakeDocument(SOURCE, 'cpp'));
  assert.equal(settings.gppPath, gpp);
  assert.equal(settings.pythonPath, python);
});

test('readCompilerSettings 忽略空白路径并回退默认值', () => {
  resetState();
  setSetting('cpRunner.compilers.gccPath', '   ');
  const settings = readCompilerSettings(fakeDocument(path.join(WORK, 'a.c'), 'c'));
  assert.equal(settings.gccPath, 'gcc');
});

test('readCompilerSettings 过滤非字符串参数与空项', () => {
  resetState();
  setSetting('cpRunner.args.cpp', ['-Wall', '  -O2  ', '', 42, null, '-Wextra']);
  setSetting('cpRunner.args.c', '-Wall');
  setSetting('cpRunner.args.python', ['-u']);
  const settings = readCompilerSettings(fakeDocument(SOURCE, 'cpp'));
  assert.deepEqual(settings.cppArgs, ['-Wall', '-O2', '-Wextra']);
  assert.deepEqual(settings.cArgs, []);
  assert.deepEqual(settings.pythonArgs, ['-u']);
});

test('readCompilerSettings 在非 Windows 上把默认 python 换成 python3', () => {
  resetState();
  setSetting('cpRunner.compilers.pythonPath', 'python');
  const settings = readCompilerSettings(fakeDocument(path.join(WORK, 'a.py'), 'python'));
  assert.equal(settings.pythonPath, process.platform === 'win32' ? 'python' : 'python3');
});

test('readChoice 原样返回显式选择', () => {
  resetState();
  const document = fakeDocument(SOURCE, 'cpp');
  const choices = ['cpp11', 'cpp17', 'cpp20', 'cpp23', 'c11', 'c17', 'python'] as const;
  for (const choice of choices) {
    assert.equal(readChoice(document, choice), choice);
  }
});

test('readChoice 在 auto 下按扩展名取配置的标准', () => {
  resetState();
  setSetting('cpRunner.standard.cpp', 'cpp20');
  setSetting('cpRunner.standard.c', 'c17');

  assert.equal(readChoice(fakeDocument(SOURCE, 'cpp'), 'auto'), 'cpp20');
  assert.equal(readChoice(fakeDocument(path.join(WORK, 'a.c'), 'c'), 'auto'), 'c17');
  // Python 自动模式固定为 python，不受 C/C++ 标准影响。
  assert.equal(readChoice(fakeDocument(path.join(WORK, 'a.py'), 'python'), 'auto'), 'python');
});

test('readChoice 在 auto 且扩展名未知时回退 auto', () => {
  resetState();
  assert.equal(readChoice(fakeDocument(path.join(WORK, 'notes.txt'), 'plaintext'), 'auto'), 'auto');
});

test('readChoice 对非法标准值回退默认标准', () => {
  resetState();
  setSetting('cpRunner.standard.cpp', 'cpp99');
  setSetting('cpRunner.standard.c', 'c99');
  assert.equal(readChoice(fakeDocument(SOURCE, 'cpp'), 'auto'), 'cpp17');
  assert.equal(readChoice(fakeDocument(path.join(WORK, 'a.c'), 'c'), 'auto'), 'c11');
});

test('locateSourcePath 从 C/C++ 编译参数中找出源文件', () => {
  assert.equal(locateSourcePath(fakePlan()), SOURCE);
});

test('locateSourcePath 从 Python 解释器参数中找出源文件', () => {
  const pythonSource = path.join(WORK, 'a.py');
  const plan = fakePlan({
    language: 'python',
    compiler: 'python3',
    compilerArgs: [],
    program: 'python3',
    programArgs: ['-u', pythonSource],
    needsCompile: false,
  });
  assert.equal(locateSourcePath(plan), pythonSource);
});

test('locateSourcePath 无源文件时返回 undefined', () => {
  const plan = fakePlan({ compilerArgs: ['-std=c++17', '-o', 'x.exe'], programArgs: [] });
  assert.equal(locateSourcePath(plan), undefined);
});

test('isPythonPlan 只对 Python 计划为真', () => {
  assert.equal(isPythonPlan(fakePlan({ language: 'python', needsCompile: false })), true);
  assert.equal(isPythonPlan(fakePlan({ language: 'cpp', needsCompile: true })), false);
  assert.equal(isPythonPlan(fakePlan({ language: 'c', needsCompile: false })), true);
});

test('getWorkspaceRoot 返回工作区根目录', () => {
  resetState();
  state.workspaceFolderPath = WORK;
  const service = new RunnerService({ extensionPath: WORK }, fakeOutput(), '0.2.0');
  assert.equal(service.getWorkspaceRoot(fakeDocument(SOURCE, 'cpp')), WORK);
});

test('getWorkspaceRoot 在没有工作区时返回 undefined', () => {
  resetState();
  const service = new RunnerService({ extensionPath: WORK }, fakeOutput(), '0.2.0');
  assert.equal(service.getWorkspaceRoot(fakeDocument(SOURCE, 'cpp')), undefined);
});

test('getWorkspaceRoot 在 storage.workspaceOnly 为 false 时返回 undefined', () => {
  resetState();
  state.workspaceFolderPath = WORK;
  setSetting('cpRunner.storage.workspaceOnly', false);
  const service = new RunnerService({ extensionPath: WORK }, fakeOutput(), '0.2.0');
  assert.equal(service.getWorkspaceRoot(fakeDocument(SOURCE, 'cpp')), undefined);
});

test('getWorkspaceRoot 拒绝非 file 协议文档', () => {
  resetState();
  state.workspaceFolderPath = WORK;
  const service = new RunnerService({ extensionPath: WORK }, fakeOutput(), '0.2.0');
  const document = {
    uri: { scheme: 'untitled', fsPath: 'Untitled-1', path: '/Untitled-1' },
    languageId: 'cpp',
  } as unknown as vscode.TextDocument;
  assert.equal(service.getWorkspaceRoot(document), undefined);
});

test('resolveRunCwd 优先使用工作区根', () => {
  const workspace = path.join(WORK, 'ws');
  assert.equal(resolveRunCwd(fakePlan(), workspace), workspace);
});

test('resolveRunCwd 在工作区根缺失时回退源文件目录', () => {
  assert.equal(resolveRunCwd(fakePlan(), undefined), path.dirname(SOURCE));
});

test('resolveRunCwd 忽略空白工作区根', () => {
  assert.equal(resolveRunCwd(fakePlan(), '   '), path.dirname(SOURCE));
});

test('resolveRunCwd 无源文件时回退程序目录', () => {
  const plan = fakePlan({
    compilerArgs: ['-std=c++17'],
    program: PROGRAM,
    programArgs: [],
  });
  assert.equal(resolveRunCwd(plan, undefined), BIN_DIR);
});

test('resolveTerminalShell 在 Windows 上无视 PowerShell profile，强制 cmd + ComSpec', () => {
  resetState();
  setSetting('terminal.integrated.defaultProfile.windows', 'PowerShell');
  const shell = resolveTerminalShell('win32');
  // Windows 上命令恒为 cmd 语法（`<` 重定向），因此必须锁定 cmd.exe，
  // 绝不能沿用 PowerShell profile 去解释 cmd 命令。
  assert.equal(shell.shellKind, 'cmd');
  assert.ok(typeof shell.shellPath === 'string' && shell.shellPath.length > 0);
});

test('resolveTerminalShell 在 Windows 上无视 pwsh / bash profile，一律 cmd', () => {
  resetState();
  setSetting('terminal.integrated.defaultProfile.windows', 'PowerShell 7 (pwsh)');
  assert.equal(resolveTerminalShell('win32').shellKind, 'cmd');

  resetState();
  setSetting('terminal.integrated.defaultProfile.windows', 'Git Bash');
  const shell = resolveTerminalShell('win32');
  assert.equal(shell.shellKind, 'cmd');
  assert.ok(typeof shell.shellPath === 'string' && shell.shellPath.length > 0);
});

test('resolveTerminalShell 在 Windows 识别 cmd profile 时同样锁定 cmd.exe', () => {
  resetState();
  setSetting('terminal.integrated.defaultProfile.windows', 'Command Prompt');
  const shell = resolveTerminalShell('win32');
  assert.equal(shell.shellKind, 'cmd');
  assert.ok(typeof shell.shellPath === 'string' && shell.shellPath.length > 0);
});

test('resolveTerminalShell 在非 Windows 识别 bash profile 时按 posix 且不覆盖 shellPath', () => {
  resetState();
  setSetting('terminal.integrated.defaultProfile.linux', 'bash');
  const shell = resolveTerminalShell('linux');
  assert.equal(shell.shellKind, 'posix');
  assert.equal(shell.shellPath, undefined);
});

test('resolveTerminalShell 在 Windows 未配置 profile 时锁定 cmd.exe', () => {
  resetState();
  const shell = resolveTerminalShell('win32');
  assert.equal(shell.shellKind, 'cmd');
  // 必须显式指定 shellPath，否则无法保证实际 shell 与 cmd 语法一致。
  assert.ok(typeof shell.shellPath === 'string' && shell.shellPath.length > 0);
});

test('resolveTerminalShell 在 Windows 自定义 profile 无法识别时锁定 cmd.exe', () => {
  resetState();
  setSetting('terminal.integrated.defaultProfile.windows', 'My Custom Profile');
  const shell = resolveTerminalShell('win32');
  assert.equal(shell.shellKind, 'cmd');
  assert.ok(typeof shell.shellPath === 'string' && shell.shellPath.length > 0);
});

test('resolveTerminalShell 在非 Windows 未配置时使用 posix 且不覆盖 shellPath', () => {
  resetState();
  const shell = resolveTerminalShell('linux');
  assert.equal(shell.shellKind, 'posix');
  assert.equal(shell.shellPath, undefined);
});

test('terminalTitle 在拿到版本号时把版本写进终端名', () => {
  assert.equal(terminalTitle('a.cpp', '0.2.0'), 'CP Runner v0.2.0 · a.cpp');
  // 首尾空白不参与拼接。
  assert.equal(terminalTitle('a.py', ' 0.2.0 '), 'CP Runner v0.2.0 · a.py');
});

test('terminalTitle 在版本号缺失时退化为原格式，绝不出现 vundefined', () => {
  for (const version of ['', '   ']) {
    assert.equal(terminalTitle('a.cpp', version), 'CP Runner · a.cpp');
  }
  const title = terminalTitle('a.cpp', undefined as unknown as string);
  assert.equal(title, 'CP Runner · a.cpp');
  assert.ok(!title.includes('undefined'));
});

// ------------------------------------------------------------------ UTF-8 代码页判定

test('shouldUseUtf8Console：win32 + true → true', () => {
  assert.equal(shouldUseUtf8Console('win32', true), true);
});

test('shouldUseUtf8Console：win32 + false → false', () => {
  assert.equal(shouldUseUtf8Console('win32', false), false);
});

test('shouldUseUtf8Console：linux + true → false', () => {
  assert.equal(shouldUseUtf8Console('linux', true), false);
});

test('shouldUseUtf8Console：darwin + true → false', () => {
  assert.equal(shouldUseUtf8Console('darwin', true), false);
});

// ------------------------------------------------------------------ 终端复用

/** 当前平台下 launch 应使用的清屏命令（与实现保持一致）。 */
function expectedClearCommand(): string {
  return resolveTerminalShell().shellKind === 'posix' ? 'clear' : 'cls';
}

/** 当前平台、默认设置下首次创建终端时清屏前是否多一条 chcp。 */
function expectedUtf8Prefix(): string[] {
  return shouldUseUtf8Console(process.platform, true) ? ['chcp 65001 >nul'] : [];
}

/**
 * 一次运行实际发送的条数：清屏 1 条 + `buildRunSequence` 的若干条。
 *
 * 退出码报告让运行命令从 1 条变成多条（cmd 5 条 / posix 3 条 / PowerShell 3 条），
 * 所以断言条数不能再写死为 2，改为跟随 `buildRunSequence` 的实际长度。
 */
function expectedRunLength(command: string): number {
  return 1 + buildRunSequence(command, resolveTerminalShell().shellKind).length;
}

/** 新建一个不带版本号的服务，避免断言依赖具体版本号。 */
function newService(): InstanceType<typeof RunnerService> {
  return new RunnerService({ extensionPath: WORK }, fakeOutput(), '');
}

/** 取出唯一的替身终端；数量不为 1 时直接断言失败。 */
function onlyTerminal(): FakeTerminal {
  assert.equal(state.terminals.length, 1);
  const terminal = state.terminals[0];
  assert.ok(terminal !== undefined);
  return terminal;
}

test('launch 首次运行创建终端，先清屏再发送运行命令', async () => {
  resetState();
  const service = newService();
  await service.launch(fakePlan(), undefined);

  const terminal = onlyTerminal();
  const prefix = expectedUtf8Prefix();
  const command = buildRunCommand(PROGRAM, [], STDIN, resolveTerminalShell().shellKind);
  assert.equal(terminal.sent.length, prefix.length + expectedRunLength(command));
  assert.deepEqual(terminal.sent.slice(0, prefix.length), prefix);
  assert.equal(terminal.sent[prefix.length], expectedClearCommand());
  assert.ok((terminal.sent[prefix.length + 1] ?? '').includes(PROGRAM));
  // 每次运行都必须把终端带到前台。
  assert.equal(terminal.shown, 1);
  service.dispose();
});

test('launch 发送的序列以退出码报告结尾（程序结束后能看到退出码）', async () => {
  resetState();
  const service = newService();
  await service.launch(fakePlan(), undefined);

  const terminal = onlyTerminal();
  const shellKind = resolveTerminalShell().shellKind;
  const command = buildRunCommand(PROGRAM, [], STDIN, shellKind);
  const sequence = buildRunSequence(command, shellKind);
  const prefix = expectedUtf8Prefix();
  // 清屏之后的若干条必须与 buildRunSequence 完全一致（顺序也不能变）。
  assert.deepEqual(
    terminal.sent.slice(prefix.length + 1),
    sequence
  );
  // 序列里必须真的有退出码输出与非零提示。
  assert.ok(terminal.sent.some((line) => line.includes('退出码')));
  assert.ok(terminal.sent.some((line) => line.includes('非零退出码')));
  service.dispose();
});

test('launch 第二次运行复用同一终端：不新建、不 dispose、仍先清屏', async () => {
  resetState();
  const service = newService();
  await service.launch(fakePlan(), undefined);
  const first = onlyTerminal();
  const prefix = expectedUtf8Prefix();
  const shellKind = resolveTerminalShell().shellKind;
  const sequence = buildRunSequence(buildRunCommand(PROGRAM, [], STDIN, shellKind), shellKind);
  assert.deepEqual(first.sent.slice(prefix.length + 1), sequence);

  await service.launch(fakePlan(), undefined);

  // 关键断言：终端总数不增加，说明复用了同一个终端标签。
  const reused = onlyTerminal();
  assert.equal(reused, first);
  assert.equal(first.disposed, false);
  assert.equal(first.shown, 2);
  // 每次运行都先清屏再发完整序列；chcp 只在首次创建时发送一次。
  assert.deepEqual(first.sent, [
    ...prefix,
    expectedClearCommand(), ...sequence,
    expectedClearCommand(), ...sequence,
  ]);
  service.dispose();
});

test('launch 在终端被用户关闭后重新创建终端', async () => {
  resetState();
  const service = newService();
  await service.launch(fakePlan(), undefined);
  const first = onlyTerminal();

  closeFakeTerminal(first);
  await service.launch(fakePlan(), undefined);

  const second = onlyTerminal();
  assert.notEqual(second, first);
  assert.equal(second.disposed, false);
  const command = buildRunCommand(PROGRAM, [], STDIN, resolveTerminalShell().shellKind);
  assert.equal(second.sent.length, expectedUtf8Prefix().length + expectedRunLength(command));
  service.dispose();
});

test('launch 在 Windows 上 utf8Console=true 时首次创建先发 chcp 65001 >nul', async () => {
  if (process.platform !== 'win32') {
    return;
  }
  resetState();
  setSetting('cpRunner.run.utf8Console', true);
  const service = newService();
  await service.launch(fakePlan(), undefined);

  const terminal = onlyTerminal();
  assert.equal(terminal.sent[0], 'chcp 65001 >nul');
  assert.equal(terminal.sent[1], 'cls');
  service.dispose();
});

test('launch 在 Windows 上 utf8Console=false 时不发 chcp', async () => {
  if (process.platform !== 'win32') {
    return;
  }
  resetState();
  setSetting('cpRunner.run.utf8Console', false);
  const service = newService();
  await service.launch(fakePlan(), undefined);

  const terminal = onlyTerminal();
  assert.equal(terminal.sent[0], 'cls');
  assert.ok(!terminal.sent.includes('chcp 65001 >nul'));
  service.dispose();
});

test('launch 在 Windows 上复用终端时不重复发送 chcp', async () => {
  if (process.platform !== 'win32') {
    return;
  }
  resetState();
  setSetting('cpRunner.run.utf8Console', true);
  const service = newService();
  await service.launch(fakePlan(), undefined);
  await service.launch(fakePlan(), undefined);

  const terminal = onlyTerminal();
  assert.equal(terminal.sent.filter((text) => text === 'chcp 65001 >nul').length, 1);
  service.dispose();
});

test('dispose 释放终端关闭监听器', async () => {
  resetState();
  const service = newService();
  assert.equal(state.closeListeners.length, 1);

  service.dispose();
  assert.equal(state.closeListeners.length, 0);
});

test('dispose 之后再 launch 仍可创建新终端（引用已清空）', async () => {
  resetState();
  const service = newService();
  await service.launch(fakePlan(), undefined);
  service.dispose();

  await service.launch(fakePlan(), undefined);
  assert.equal(state.terminals.length, 2);
  service.dispose();
});
