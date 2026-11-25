/**
 * `terminalRunner.ts` 的端到端测试。
 *
 * 这里不 mock 任何东西：测试真的 `spawn` 编译后的 `dist/terminalRunner.js`
 * （用当前 `process.execPath`），由 runner 再启动一个真实的 node 子进程，
 * 从而覆盖"读输入文件 → 喂 stdin → 汇报退出码"的完整链路。
 *
 * 为什么用 node 自己当业务程序：
 * - 不需要 g++ / python，也不依赖任何 shell，任何平台都能跑；
 * - 用 `-e` 内联脚本就能精确控制"读多少 stdin、何时退出"。
 *
 * 注意：runner 把子进程的 stdout/stderr 设为 `inherit`，所以对 runner 的
 * stdout/stderr 做 pipe 就能完整拿到业务程序的输出，顺序也保持原样。
 */

import { strict as assert } from 'assert';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, test } from 'node:test';

import { encodeExecutionRequest } from '../core/terminal';
import type { ExecutionRequest } from '../core/terminal';

/** 编译后的 runner 入口；要求从仓库根目录运行测试（`npm test` 即是如此）。 */
const RUNNER_PATH = path.resolve('dist/terminalRunner.js');

if (!fs.existsSync(RUNNER_PATH)) {
  throw new Error(`缺少编译产物 ${RUNNER_PATH}：请先运行 npm run compile 再跑测试。`);
}

/** 单次 runner 运行的观测结果。 */
interface RunnerResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** 超时被强杀：用它区分"程序自己失败"和"测试兜底杀进程"。 */
  timedOut: boolean;
}

/** 每次测试创建的临时目录，`afterEach` 统一删除。 */
const tempDirs: string[] = [];

/** 读全部 stdin 后用 JSON.stringify 原样输出（换行会被转义，保证只占一行）。 */
const ECHO_STDIN_SCRIPT = [
  'let data = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { data += chunk; });',
  'process.stdin.on("end", () => { process.stdout.write(JSON.stringify(data)); });',
].join('\n');

/** 只统计 stdin 的字符数，用来验证空文件读到的确实是 0。 */
const COUNT_STDIN_SCRIPT = [
  'let length = 0;',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (chunk) => { length += chunk.length; });',
  'process.stdin.on("end", () => { process.stdout.write("stdin-length:" + length); });',
].join('\n');

/** 读完全部输入后主动以 7 退出，验证退出码透传。 */
const READ_THEN_EXIT_7_SCRIPT = [
  'process.stdin.resume();',
  'process.stdin.on("data", () => {});',
  'process.stdin.on("end", () => { process.exit(7); });',
].join('\n');

/** 完全不读 stdin 就退出：runner 往已关闭的管道写数据时会撞上 EPIPE。 */
const EXIT_WITHOUT_READING_SCRIPT = 'process.exit(0);';

/** 创建临时目录并登记，测试结束后删除。 */
async function makeTempDir(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cp-runner-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir === undefined) {
      continue;
    }
    // Windows 上杀掉的子进程可能还短暂占用文件句柄，maxRetries 让清理不至于偶发失败。
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  }
});

/**
 * 启动 runner 并收集输出。
 *
 * `payload === undefined` 时不传参数，用来验证"缺少运行参数"的提示。
 * 兜底 timer 保证任何情况下测试都不会永久挂住。
 */
function runRunner(payload: string | undefined, timeoutMs = 20_000): Promise<RunnerResult> {
  return new Promise<RunnerResult>((resolve, reject) => {
    const args = payload === undefined ? [RUNNER_PATH] : [RUNNER_PATH, payload];
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    child.once('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        // 统一按 UTF-8 解码：中文输入与提示都靠它还原。
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
      });
    });
  });
}

/**
 * 从 stdout 里取出第一行 JSON。
 *
 * runner 的状态行走 stderr，但业务程序自己的输出可能和别的行交错，
 * 因此逐行尝试解析，只认第一个能解析成 JSON 的行。
 */
function firstJsonLine(stdout: string): unknown {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    try {
      return JSON.parse(trimmed);
    } catch {
      // 不是 JSON 的行直接跳过。
    }
  }
  throw new Error(`stdout 里没有可解析的 JSON 行，实际输出：${JSON.stringify(stdout)}`);
}

/** 构造一个"用当前 node 跑内联脚本"的请求。 */
function createRequest(overrides: Partial<ExecutionRequest> & Pick<ExecutionRequest, 'args' | 'cwd' | 'stdinPath'>): ExecutionRequest {
  return {
    executable: process.execPath,
    ...overrides,
  };
}

test('端到端：中文/空格/尾随空行的输入文件被原样注入程序 stdin', { timeout: 60_000 }, async () => {
  const root = await makeTempDir();
  // 带空格和中文的工作目录：验证全路径与 cwd 在 Windows 上也能正确传递。
  const workDir = path.join(root, '中文 工作 目录');
  await fs.promises.mkdir(workDir, { recursive: true });

  const input = '第一行 中文\r\n第二行 with spaces\t\n\n  \n尾随换行\n\n';
  const stdinPath = path.join(workDir, '输入 数据.txt');
  await fs.promises.writeFile(stdinPath, input, 'utf8');

  const encoded = encodeExecutionRequest(
    createRequest({
      args: ['-e', ECHO_STDIN_SCRIPT],
      cwd: workDir,
      stdinPath,
    }),
  );

  const result = await runRunner(encoded);

  assert.equal(result.timedOut, false, 'runner 不应超时');
  assert.equal(result.code, 0, `runner 退出码应为 0，stderr：${result.stderr}`);
  // JSON 输出必须和输入文件字节级一致（含 CRLF、制表符、尾随空行）。
  assert.equal(firstJsonLine(result.stdout), input);
  assert.match(result.stderr, /程序正常结束/);
});

test('端到端：空输入文件让程序读到 0 个字符并以 0 退出', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir();
  const stdinPath = path.join(dir, 'empty 输入.txt');
  await fs.promises.writeFile(stdinPath, '', 'utf8');

  const encoded = encodeExecutionRequest(
    createRequest({
      args: ['-e', COUNT_STDIN_SCRIPT],
      cwd: dir,
      stdinPath,
    }),
  );

  const result = await runRunner(encoded);

  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0, `runner 退出码应为 0，stderr：${result.stderr}`);
  assert.match(result.stdout, /stdin-length:0/);
  assert.match(result.stderr, /程序正常结束/);
});

test('端到端：输入文件不存在时给出中文提示且不启动业务程序', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir();
  const stdinPath = path.join(dir, '不存在的 输入.txt');
  const marker = path.join(dir, 'cp-runner-started-marker.txt');

  const encoded = encodeExecutionRequest(
    createRequest({
      args: ['-e', 'require("fs").writeFileSync("cp-runner-started-marker.txt", "started");'],
      cwd: dir,
      stdinPath,
    }),
  );

  const result = await runRunner(encoded);

  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0, 'runner 应以非零码退出');
  assert.match(result.stderr, /输入文件不存在/);
  // 业务程序根本没被启动：它写出的标记文件不能出现。
  assert.equal(fs.existsSync(marker), false, '业务程序不应被启动');
});

test('端到端：可执行文件不存在时给出中文提示并非零退出', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir();
  const stdinPath = path.join(dir, 'in.txt');
  await fs.promises.writeFile(stdinPath, '1 2 3\n', 'utf8');

  const encoded = encodeExecutionRequest({
    executable: path.join(dir, 'cp-runner-no-such-program.exe'),
    args: [],
    cwd: dir,
    stdinPath,
  });

  const result = await runRunner(encoded);

  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /找不到可执行文件/);
});

test('端到端：程序读 stdin 后 exit(7)，runner 以 7 退出并提示退出码', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir();
  const stdinPath = path.join(dir, 'in.txt');
  await fs.promises.writeFile(stdinPath, '3 1 2\n', 'utf8');

  const encoded = encodeExecutionRequest(
    createRequest({
      args: ['-e', READ_THEN_EXIT_7_SCRIPT],
      cwd: dir,
      stdinPath,
    }),
  );

  const result = await runRunner(encoded);

  assert.equal(result.timedOut, false);
  assert.equal(result.code, 7, `runner 应透传退出码 7，stderr：${result.stderr}`);
  assert.match(result.stderr, /退出码 7/);
});

test('端到端：程序不读 stdin 就退出时，大输入触发的 EPIPE 不会卡住或报错', { timeout: 60_000 }, async () => {
  const dir = await makeTempDir();
  const stdinPath = path.join(dir, 'large 输入.txt');
  // 1MB 输入远大于管道缓冲，必然在程序退出后仍有待写数据。
  await fs.promises.writeFile(stdinPath, 'x'.repeat(1024 * 1024), 'utf8');

  const encoded = encodeExecutionRequest(
    createRequest({
      args: ['-e', EXIT_WITHOUT_READING_SCRIPT],
      cwd: dir,
      stdinPath,
    }),
  );

  const result = await runRunner(encoded, 15_000);

  assert.equal(result.timedOut, false, 'EPIPE 不应让 runner 挂起');
  // 业务程序正常退出 0，runner 也应报 0，而不是把 EPIPE 当成失败。
  assert.equal(result.code, 0, `runner 退出码应为 0，stderr：${result.stderr}`);
  assert.match(result.stderr, /程序正常结束/);
  // 不能出现未处理异常/流错误这类"非预期报错"。
  assert.doesNotMatch(result.stderr, /ERR_STREAM|Unhandled|Uncaught/);
});

test('端到端：非 base64url 负载被拒绝', { timeout: 60_000 }, async () => {
  const result = await runRunner('abc$def');

  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /base64url/);
});

test('端到端：base64url 但内容不是 JSON 的负载被拒绝', { timeout: 60_000 }, async () => {
  const payload = Buffer.from('not json at all', 'utf8').toString('base64url');
  const result = await runRunner(payload);

  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /不是合法的 JSON/);
});

test('端到端：缺少运行参数时给出中文提示并非零退出', { timeout: 60_000 }, async () => {
  const result = await runRunner(undefined);

  assert.equal(result.timedOut, false);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /缺少运行参数/);
});
