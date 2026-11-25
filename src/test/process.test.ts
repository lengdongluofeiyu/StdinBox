/**
 * `core/process.ts` 的单元测试。
 *
 * 全部使用真实子进程（当前 node 可执行文件），不 mock `child_process`：
 * 这样才能覆盖"stdout 转发 + 退出码 + spawn 失败"这条真实链路。
 */

import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';

import { runProcess } from '../core/process';
import type { ProcessOutput } from '../core/process';

/** 真实子进程测试的统一超时，避免异常情况下挂住整个测试进程。 */
const SUBPROCESS_TIMEOUT = 20_000;

/** 把输出片段收集成完整字符串，模拟上层的输出面板。 */
function createCollector(): ProcessOutput & { text(): string } {
  const chunks: string[] = [];
  return {
    append(text: string): void {
      chunks.push(text);
    },
    text(): string {
      return chunks.join('');
    },
  };
}

test('runProcess 转发 stdout 并返回退出码 0', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  const output = createCollector();
  const result = await runProcess(
    {
      executable: process.execPath,
      args: ['-e', 'process.stdout.write("hello from child\\n");'],
      cwd: os.tmpdir(),
    },
    output,
  );

  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.error, undefined);
  assert.match(output.text(), /hello from child/);
});

test('runProcess 保留非零退出码并转发 stderr', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  const output = createCollector();
  const result = await runProcess(
    {
      executable: process.execPath,
      args: ['-e', 'process.stderr.write("boom\\n"); process.exit(3);'],
      cwd: os.tmpdir(),
    },
    output,
  );

  assert.equal(result.code, 3);
  assert.equal(result.signal, null);
  assert.match(output.text(), /boom/);
});

test('runProcess 在指定 cwd 中运行子进程', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  const output = createCollector();
  const cwd = os.tmpdir();
  const result = await runProcess(
    {
      executable: process.execPath,
      args: ['-e', 'process.stdout.write(process.cwd());'],
      cwd,
    },
    output,
  );

  assert.equal(result.code, 0);
  // Windows 上 tmpdir 可能返回 8.3 短名或大小写不同的形式，用 realpath 归一后再比较。
  const normalize = (value: string): string => {
    const trimmed = value.trim();
    try {
      return fs.realpathSync.native(trimmed);
    } catch {
      return path.resolve(trimmed);
    }
  };
  const actual = normalize(output.text());
  const expected = normalize(cwd);
  if (process.platform === 'win32') {
    assert.equal(actual.toLowerCase(), expected.toLowerCase());
  } else {
    assert.equal(actual, expected);
  }
});

test('runProcess 把 env 合并进子进程环境', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  const output = createCollector();
  const result = await runProcess(
    {
      executable: process.execPath,
      args: ['-e', 'process.stdout.write(process.env.CP_RUNNER_TEST ?? "missing");'],
      cwd: os.tmpdir(),
      env: { CP_RUNNER_TEST: '中文-value' },
    },
    output,
  );

  assert.equal(result.code, 0);
  assert.equal(output.text(), '中文-value');
});

test('runProcess 对不存在的可执行文件返回 ENOENT 错误', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  const result = await runProcess({
    executable: 'cp-runner-command-that-does-not-exist-xyz',
    args: [],
    cwd: os.tmpdir(),
  });

  assert.equal(result.code, null);
  const error = result.error;
  assert.ok(error);
  assert.equal((error as NodeJS.ErrnoException).code, 'ENOENT');
  // 错误信息要能被人看懂：带上可执行文件名与中文提示。
  assert.match(error.message, /cp-runner-command-that-does-not-exist-xyz/);
  assert.match(error.message, /未找到该可执行文件/);
});

test('runProcess 不因缺少 output 参数而失败', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', 'process.stdout.write("ignored");'],
    cwd: os.tmpdir(),
  });

  assert.equal(result.code, 0);
  assert.equal(result.error, undefined);
});

test('runProcess 的 stdin 是 ignore，子进程立即读到 EOF', { timeout: SUBPROCESS_TIMEOUT }, async () => {
  // 若 stdin 被继承成管道/终端，readFileSync(0) 会一直阻塞；ignore 让它立刻拿到空内容。
  const output = createCollector();
  const result = await runProcess(
    {
      executable: process.execPath,
      args: ['-e', 'const data = require("fs").readFileSync(0); process.stdout.write("eof:" + data.length);'],
      cwd: os.tmpdir(),
    },
    output,
  );

  assert.equal(result.code, 0);
  assert.match(output.text(), /eof:0/);
});
