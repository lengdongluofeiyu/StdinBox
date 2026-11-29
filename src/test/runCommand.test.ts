/**
 * `buildRunCommand` 的单元测试。
 *
 * 被测函数是纯字符串构造，不启动任何进程；`runner/RunnerService.ts` 依赖 `vscode`，
 * 所以这里沿用 `runnerService.test.ts` 的做法，用 `Module._load` 钩子注入最小替身。
 *
 * 覆盖重点：
 * - cmd：含空格/中文路径加引号、内部 `"` 翻倍、`<` 与 stdin 路径位置
 * - powershell：委托 `cmd /c '...'` 的形式、单引号翻倍
 * - posix：`\`、`"`、`$`、反引号转义
 * - 参数顺序：args 逐个出现在程序名之后、`<` 之前
 * - 空 stdinPath：不产生悬空的 `< `
 */

import { strict as assert } from 'assert';
import Module from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';

interface LoaderModule {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
}

const vscodeStub = {
  workspace: {
    getConfiguration() {
      return {
        get(_key: string, defaultValue?: unknown): unknown {
          return defaultValue;
        },
      };
    },
    getWorkspaceFolder(): unknown {
      return undefined;
    },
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
const { buildRunCommand } = require('../runner/RunnerService') as typeof import('../runner/RunnerService');

const WORK = path.join(process.cwd(), 'work');
const PROGRAM = path.join(WORK, 'bin', 'a.exe');
const STDIN = path.join(WORK, 'bin', 'a.stdin.txt');

// ------------------------------------------------------------------ cmd

test('buildRunCommand cmd：程序与 stdin 都加双引号，中间是 <', () => {
  const command = buildRunCommand(PROGRAM, [], STDIN, 'cmd');
  assert.equal(command, `"${PROGRAM}" < "${STDIN}"`);
});

test('buildRunCommand cmd：含空格与中文的路径保持完整并加引号', () => {
  const program = path.join(WORK, '我的 程序', 'a b.exe');
  const stdin = path.join(WORK, '输入 文件', 'in put.txt');
  const command = buildRunCommand(program, [], stdin, 'cmd');
  assert.equal(command, `"${program}" < "${stdin}"`);
  assert.ok(command.includes('我的 程序'));
  assert.ok(command.includes('输入 文件'));
});

test('buildRunCommand cmd：参数内部双引号翻倍', () => {
  const command = buildRunCommand(PROGRAM, ['say "hi"'], STDIN, 'cmd');
  assert.equal(command, `"${PROGRAM}" "say ""hi""" < "${STDIN}"`);
});

test('buildRunCommand cmd：程序路径含双引号时翻倍', () => {
  const command = buildRunCommand('C:\\we"ird\\a.exe', [], '', 'cmd');
  assert.equal(command, '"C:\\we""ird\\a.exe"');
});

test('buildRunCommand cmd：参数逐个出现在程序名之后、< 之前', () => {
  const command = buildRunCommand(PROGRAM, ['-u', '--flag=1'], STDIN, 'cmd');
  const programIndex = command.indexOf(`"${PROGRAM}"`);
  const firstArg = command.indexOf('"-u"');
  const secondArg = command.indexOf('"--flag=1"');
  const redirect = command.indexOf('<');
  const stdinIndex = command.indexOf(`"${STDIN}"`);
  assert.ok(programIndex >= 0, '命令里应有程序路径');
  assert.ok(programIndex < firstArg, '程序名在第一个参数之前');
  assert.ok(firstArg < secondArg, '参数保持给定顺序');
  assert.ok(secondArg < redirect, '所有参数都在 < 之前');
  assert.ok(redirect < stdinIndex, '< 之后紧跟 stdin 路径');
});

// ----------------------------------------------------------- powershell

test('buildRunCommand powershell：整条命令委托给 cmd /c', () => {
  const command = buildRunCommand(PROGRAM, [], STDIN, 'powershell');
  assert.equal(command, `cmd /c '"${PROGRAM}" < "${STDIN}"'`);
});

test('buildRunCommand powershell：外层用单引号包裹，内部双引号原样保留', () => {
  const command = buildRunCommand(PROGRAM, [], STDIN, 'powershell');
  // 必须以 cmd /c 开头，且整条 cmd 命令被一对单引号包住。
  assert.ok(command.startsWith("cmd /c '"));
  assert.ok(command.endsWith("'"));
  const inner = command.slice("cmd /c '".length, -1);
  assert.equal(inner, `"${PROGRAM}" < "${STDIN}"`);
  // 内部不应残留 PowerShell 的调用运算符写法。
  assert.ok(!command.startsWith('& '));
});

test('buildRunCommand powershell：内部单引号翻倍（PowerShell 单引号字符串规则）', () => {
  const command = buildRunCommand("C:\\it's here\\a.exe", [], STDIN, 'powershell');
  assert.ok(command.includes("C:\\it''s here\\a.exe"));
  // 单引号总数必须是偶数（每个字面量单引号都翻倍成两个）。
  const singleQuotes = (command.match(/'/g) ?? []).length;
  assert.equal(singleQuotes % 2, 0);
});

test('buildRunCommand powershell：参数放在程序名之后、< 之前', () => {
  const command = buildRunCommand(PROGRAM, ['-u', 'x y'], STDIN, 'powershell');
  assert.equal(command, `cmd /c '"${PROGRAM}" "-u" "x y" < "${STDIN}"'`);
});

// ---------------------------------------------------------------- posix

test('buildRunCommand posix：程序与 stdin 加双引号，用 < 重定向', () => {
  const command = buildRunCommand('/tmp/work/a.out', [], '/tmp/work/a.stdin.txt', 'posix');
  assert.equal(command, '"/tmp/work/a.out" < "/tmp/work/a.stdin.txt"');
});

test('buildRunCommand posix：转义 \\ " $ 与反引号', () => {
  const command = buildRunCommand(
    '/tmp/a$b/c`d/e\\f/"g".out',
    ['$HOME', 'a`b`c', 'back\\slash', 'quo"te'],
    '/tmp/in$put/`x`.txt',
    'posix'
  );
  assert.equal(
    command,
    '"/tmp/a\\$b/c\\`d/e\\\\f/\\"g\\".out" ' +
      '"\\$HOME" "a\\`b\\`c" "back\\\\slash" "quo\\"te" ' +
      '< "/tmp/in\\$put/\\`x\\`.txt"'
  );
});

// ------------------------------------------------------- 空 stdin / 兜底

test('buildRunCommand：空 stdinPath 时省略重定向（三种 shell）', () => {
  const cmd = buildRunCommand(PROGRAM, [], '', 'cmd');
  assert.equal(cmd, `"${PROGRAM}"`);
  assert.ok(!cmd.includes('<'));

  const powershell = buildRunCommand(PROGRAM, [], '', 'powershell');
  assert.equal(powershell, `cmd /c '"${PROGRAM}"'`);

  const posix = buildRunCommand('/tmp/a.out', [], '', 'posix');
  assert.equal(posix, '"/tmp/a.out"');
  assert.ok(!posix.includes('<'));
});

test('buildRunCommand：空 stdinPath 且带参数时也不留悬空的 <', () => {
  const command = buildRunCommand(PROGRAM, ['-u'], '', 'cmd');
  assert.equal(command, `"${PROGRAM}" "-u"`);
  assert.ok(!command.trimEnd().endsWith('<'));
  assert.ok(!command.includes('< '));
});

test('buildRunCommand：未知 shell 抛错而不是静默拼错命令', () => {
  assert.throws(
    () => buildRunCommand(PROGRAM, [], STDIN, 'fish' as unknown as 'cmd'),
    /未知的 shell 类型/
  );
});
