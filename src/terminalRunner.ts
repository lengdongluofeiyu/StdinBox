#!/usr/bin/env node
/**
 * 运行阶段子进程入口（独立 CommonJS 脚本，由集成终端直接执行）。
 *
 * 为什么单独存在：
 * - VS Code 集成终端只能拿到一条命令行，无法把 stdin 文件直接接到程序上；
 *   这里由 runner 自己打开输入文件并 pipe 到程序的标准输入。
 * - 程序的 stdout/stderr 直接 `inherit`，因此颜色、交互、进度条都保持原样，
 *   输出也不经过扩展宿主，不会被输出面板改写。
 *
 * 用法：`node terminalRunner.js <base64url>`，负载由 `core/terminal.ts` 的
 * `encodeExecutionRequest` 生成。脚本只负责"启动 + 喂 stdin + 汇报退出码"，
 * 并且只设置 `process.exitCode`，绝不调用 `process.exit`，以免提前关闭终端。
 */

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { createReadStream, statSync } from 'fs';
import { Readable } from 'stream';
import type { Readable as ReadableStream } from 'stream';
import { decodeExecutionRequest } from './core/terminal';
import type { ExecutionRequest } from './core/terminal';

const TAG = '[CP Runner]';

/** 统一的错误输出：走 stderr，并标记退出码失败。 */
function fail(message: string): void {
  process.stderr.write(`\n${TAG} ${message}\n`);
  process.exitCode = 1;
}

/**
 * 打开 stdin 数据源。
 *
 * - `stdinPath` 为空表示没有输入文件：返回一个立即结束的空流，程序读到 EOF 正常退出。
 * - 文件不存在 / 是目录 / 无权限：返回错误信息，由调用方提示并中止。
 */
function openStdinSource(stdinPath: string): { ok: true; stream: ReadableStream } | { ok: false; error: string } {
  if (stdinPath.length === 0) {
    return { ok: true, stream: Readable.from([]) };
  }

  try {
    const stat = statSync(stdinPath);
    if (stat.isDirectory()) {
      return { ok: false, error: `输入文件路径是一个目录："${stdinPath}"。` };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ok: false, error: `输入文件不存在："${stdinPath}"。请先在输入面板保存输入内容。` };
    }
    return {
      ok: false,
      error: `无法读取输入文件 "${stdinPath}"：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return { ok: true, stream: createReadStream(stdinPath) };
}

/** 把输入流接到子进程 stdin，处理 EPIPE 与读取错误。 */
function pipeStdin(child: ChildProcess, source: ReadableStream, stdinPath: string): void {
  const stdin = child.stdin;
  if (!stdin) {
    // 理论上不会发生（stdio[0] 是 'pipe'），保守处理避免程序空等。
    source.destroy();
    return;
  }

  // 程序可能不读输入就退出，此时写端 EPIPE 属于正常情况，不该当作错误刷屏。
  stdin.on('error', (error: Error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPIPE') {
      source.destroy();
      return;
    }
    process.stderr.write(`${TAG} 向程序写入输入时出错：${error.message}\n`);
    source.destroy();
  });

  source.on('error', (error: Error) => {
    process.stderr.write(
      `${TAG} 读取输入文件 "${stdinPath}" 失败：${error.message}\n`,
    );
    // 输入不可用时结束程序的 stdin，避免它空等而卡住终端。
    stdin.destroy();
  });

  // pipe 结束（包括空文件）会关闭 child.stdin，程序读到 EOF 后正常结束。
  source.pipe(stdin);
}

/**
 * 启动子进程；同步抛错时转成可展示的中文错误。
 *
 * 抽成 union 返回值，避免 `let` + try/catch 触发"变量在赋值前使用"的严格检查。
 */
function spawnChild(
  request: ExecutionRequest,
): { ok: true; child: ChildProcess } | { ok: false; error: string } {
  try {
    const child = spawn(request.executable, request.args, {
      cwd: request.cwd,
      env: { ...process.env, ...(request.env ?? {}) },
      // stdin 由输入文件接管；stdout/stderr 继承终端，保留颜色与交互。
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: false,
      shell: false,
    });
    return { ok: true, child };
  } catch (error) {
    return {
      ok: false,
      error: `无法启动程序 "${request.executable}"：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 汇报结束状态；只设置 exitCode，保持终端可继续查看输出。 */
function reportClose(code: number | null, signal: NodeJS.Signals | null): void {
  // 先输出空行，把结束提示与程序自己的输出分开。
  if (signal) {
    process.stderr.write(`\n${TAG} 程序被信号 ${signal} 终止。\n`);
  } else if (code === 0) {
    process.stderr.write(`\n${TAG} 程序正常结束（退出码 0）。\n`);
  } else {
    process.stderr.write(`\n${TAG} 程序结束，退出码 ${code ?? 1}。\n`);
  }
  process.exitCode = code ?? 1;
}

/**
 * 解码命令行传入的负载；失败时返回可直接展示的中文错误。
 *
 * 用 union 返回值而不是 try/catch + `let`，避免严格模式下"变量在赋值前使用"的误判。
 */
function parseRequest(encoded: string): { ok: true; request: ExecutionRequest } | { ok: false; error: string } {
  try {
    return { ok: true, request: decodeExecutionRequest(encoded) };
  } catch (error) {
    return { ok: false, error: `运行请求无效：${error instanceof Error ? error.message : String(error)}` };
  }
}

function main(): void {
  const encoded = process.argv[2];
  if (!encoded) {
    fail('缺少运行参数：应传入 base64url 编码的运行请求。');
    return;
  }

  const parsed = parseRequest(encoded);
  if (!parsed.ok) {
    fail(parsed.error);
    return;
  }
  const request = parsed.request;

  const opened = openStdinSource(request.stdinPath);
  if (!opened.ok) {
    fail(opened.error);
    return;
  }
  const source = opened.stream;

  const launched = spawnChild(request);
  if (!launched.ok) {
    source.destroy();
    fail(launched.error);
    return;
  }
  const child = launched.child;

  // 启动失败（ENOENT/EACCES）时 'close' 可能紧随 'error' 到来，用它避免重复汇报。
  let startupFailed = false;

  child.on('error', (error: Error) => {
    startupFailed = true;
    source.destroy();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      fail(`找不到可执行文件："${request.executable}"。请确认已经成功编译。`);
      return;
    }
    if (code === 'EACCES') {
      fail(`没有执行权限："${request.executable}"。`);
      return;
    }
    fail(`无法启动程序 "${request.executable}"：${error.message}`);
  });

  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    source.destroy();
    if (startupFailed) {
      // 启动失败已由 'error' 汇报，这里不覆盖退出码。
      return;
    }
    reportClose(code, signal);
  });

  // 立即接管 stdin：stdio 是 pipe，子进程还没 spawn 完也能先写入缓冲区。
  pipeStdin(child, source, request.stdinPath);
}

main();
