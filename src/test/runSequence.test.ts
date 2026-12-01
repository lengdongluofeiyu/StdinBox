/**
 * `buildRunSequence` 的单元测试。
 *
 * 被测函数只返回"要逐条 sendText 的命令数组"，不启动任何进程；`RunnerService.ts`
 * 依赖 `vscode`，所以沿用 `runCommand.test.ts` 的做法用 `Module._load` 注入替身。
 *
 * 覆盖重点：
 * - cmd：5 条，第 1 条是原命令，先用 set 落盘退出码，再 echo，再按非零提示，最后清变量
 * - posix：3 条，`STDINBOX_EXIT=$?` 紧跟程序之后
 * - 顺序：保存退出码必须早于 echo / 非零提示（否则 %ERRORLEVEL% 已被 echo 重置）
 * - 未知 shell 抛错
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
const { buildRunSequence, EXIT_CODE_LABEL, NONZERO_EXIT_HINT } =
  require('../runner/RunnerService') as typeof import('../runner/RunnerService');

const WORK = path.join(process.cwd(), 'work');
const PROGRAM = path.join(WORK, 'bin', 'a.exe');
const STDIN = path.join(WORK, 'bin', 'a.stdin.txt');
const COMMAND = `"${PROGRAM}" < "${STDIN}"`;

// ------------------------------------------------------------------ cmd

test('buildRunSequence cmd：返回 5 条，第 1 条是原命令', () => {
  const sequence = buildRunSequence(COMMAND, 'cmd');
  assert.equal(sequence.length, 5);
  assert.equal(sequence[0], COMMAND);
});

test('buildRunSequence cmd：第 2 条用 set 落盘 %ERRORLEVEL%', () => {
  const sequence = buildRunSequence(COMMAND, 'cmd');
  assert.equal(sequence[1], 'set "STDINBOX_EXIT=%ERRORLEVEL%"');
});

test('buildRunSequence cmd：第 3 条输出 STDINBOX_EXIT 里的退出码', () => {
  const sequence = buildRunSequence(COMMAND, 'cmd');
  const echo = sequence[2];
  assert.ok(echo !== undefined);
  assert.ok(echo.startsWith('echo '), 'echo 是 cmd 内置命令，不需要额外转义');
  assert.ok(echo.includes('%STDINBOX_EXIT%'), '必须读取变量，而不是再读一次 %ERRORLEVEL%');
  assert.ok(echo.includes(EXIT_CODE_LABEL));
  assert.ok(!echo.includes('%ERRORLEVEL%'), 'echo 之后 %ERRORLEVEL% 已被重置，不能依赖它');
});

test('buildRunSequence cmd：第 4 条只在非零时提示崩溃可能', () => {
  const sequence = buildRunSequence(COMMAND, 'cmd');
  const hint = sequence[3];
  assert.ok(hint !== undefined);
  assert.ok(hint.startsWith('if not "%STDINBOX_EXIT%"=="0" '));
  assert.ok(hint.includes(NONZERO_EXIT_HINT));
});

test('buildRunSequence cmd：最后一条清空 STDINBOX_EXIT，不污染终端会话', () => {
  const sequence = buildRunSequence(COMMAND, 'cmd');
  assert.equal(sequence[4], 'set "STDINBOX_EXIT="');
});

test('buildRunSequence cmd：保存退出码早于 echo 与非零提示（%ERRORLEVEL% 不被重置）', () => {
  const sequence = buildRunSequence(COMMAND, 'cmd');
  const saveIndex = sequence.findIndex((line) => line === 'set "STDINBOX_EXIT=%ERRORLEVEL%"');
  const echoIndex = sequence.findIndex((line) => line.includes(EXIT_CODE_LABEL));
  const hintIndex = sequence.findIndex((line) => line.includes(NONZERO_EXIT_HINT));
  assert.ok(saveIndex > 0, '保存退出码必须在程序之后');
  assert.ok(saveIndex < echoIndex, '先保存再输出');
  assert.ok(echoIndex < hintIndex, '先输出退出码再给提示');
  // 只有第 2 条允许出现 %ERRORLEVEL%，其余必须走 STDINBOX_EXIT。
  const errorLevelLines = sequence.filter((line) => line.includes('%ERRORLEVEL%'));
  assert.deepEqual(errorLevelLines, ['set "STDINBOX_EXIT=%ERRORLEVEL%"']);
});

// ---------------------------------------------------------------- posix

test('buildRunSequence posix：返回 3 条，第 1 条是原命令', () => {
  const sequence = buildRunSequence('"/tmp/a.out" < "/tmp/a.stdin.txt"', 'posix');
  assert.equal(sequence.length, 3);
  assert.equal(sequence[0], '"/tmp/a.out" < "/tmp/a.stdin.txt"');
});

test('buildRunSequence posix：第 2 条用 $? 落盘并输出退出码', () => {
  const sequence = buildRunSequence(COMMAND, 'posix');
  const line = sequence[1];
  assert.ok(line !== undefined);
  assert.ok(line.startsWith('STDINBOX_EXIT=$?;'), '$? 必须紧跟程序之后读取');
  assert.ok(line.includes(`echo "${EXIT_CODE_LABEL} $STDINBOX_EXIT"`));
});

test('buildRunSequence posix：第 3 条用 test 只在非零时提示', () => {
  const sequence = buildRunSequence(COMMAND, 'posix');
  const line = sequence[2];
  assert.ok(line !== undefined);
  assert.ok(line.startsWith('test "$STDINBOX_EXIT" -eq 0 || '));
  assert.ok(line.includes(NONZERO_EXIT_HINT));
});

test('buildRunSequence posix：$? 只出现一次，且早于 echo', () => {
  const sequence = buildRunSequence(COMMAND, 'posix');
  const dollarQuestion = sequence.filter((line) => line.includes('$?'));
  assert.equal(dollarQuestion.length, 1);
  assert.equal(sequence[1], dollarQuestion[0]);
});

// ------------------------------------------------------------ powershell

test('buildRunSequence powershell：用 $LASTEXITCODE 而不是 $?', () => {
  const sequence = buildRunSequence("cmd /c '\"a.exe\"'", 'powershell');
  assert.equal(sequence[0], "cmd /c '\"a.exe\"'");
  assert.equal(sequence.length, 3);
  assert.ok((sequence[1] ?? '').includes('$LASTEXITCODE'));
  assert.ok((sequence[2] ?? '').includes('-ne 0'));
});

// ----------------------------------------------------------------- 兜底

test('buildRunSequence：未知 shell 抛错而不是静默返回空数组', () => {
  assert.throws(
    () => buildRunSequence(COMMAND, 'fish' as unknown as 'cmd'),
    /未知的 shell 类型/
  );
});

test('buildRunSequence：命令里含 & 等元字符时原样保留在第 1 条', () => {
  const weird = '"C:\\a&b\\x.exe" < "C:\\in put\\1.txt"';
  const sequence = buildRunSequence(weird, 'cmd');
  assert.equal(sequence[0], weird);
  assert.equal(sequence.length, 5);
});
