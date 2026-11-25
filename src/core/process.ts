/**
 * 进程运行核心：编译阶段与一切"拿到退出码/输出"的场景都走这里。
 *
 * 设计要点：
 * - 只用 `child_process.spawn`，`shell: false`，可执行文件与参数分别传入，
 *   因此用户路径里的空格、引号、`$`、`%` 都不会被 shell 二次解析。
 * - `stdin` 固定为 ignore：编译不需要输入，避免子进程等待输入卡死。
 * - `stdout` / `stderr` 都转发给调用方提供的 {@link ProcessOutput}，由上层决定合并还是分栏展示。
 * - `error` 与 `close` 只允许结算一次，spawn 失败（如 ENOENT）时也会给出可读的中文错误，
 *   并保留原始 errno code，便于上层区分"找不到编译器"与"编译器返回非零"。
 */

import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';

/** 一次进程调用的完整描述。 */
export interface ProcessRequest {
  /** 可执行文件路径或命令名，不经过 shell 解析。 */
  executable: string;
  /** 参数列表，逐项传给子进程，不需要也不允许调用方自己拼引号。 */
  args: string[];
  /** 子进程工作目录。 */
  cwd: string;
  /** 额外环境变量，与 `process.env` 合并后传给子进程。 */
  env?: Record<string, string>;
}

/** 进程结束结果；`error` 非空表示根本没跑起来或运行时出错。 */
export interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

/** 输出接收器，`append` 收到的文本可能按任意块边界切分。 */
export interface ProcessOutput {
  append(text: string): void;
}

/**
 * 运行一个子进程并等待它结束。
 *
 * 永远不会 reject：启动失败通过 `result.error` 返回，便于把错误和退出码统一展示。
 */
export function runProcess(request: ProcessRequest, output?: ProcessOutput): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve) => {
    let settled = false;
    const settle = (result: ProcessResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const spawned = spawnChild(request);
    if (!spawned.ok) {
      // 参数非法（例如 executable 为空串）时 spawn 会同步抛错。
      settle({ code: null, signal: null, error: spawned.error });
      return;
    }
    const child = spawned.child;

    const stdout = child.stdout;
    const stderr = child.stderr;
    if (stdout) {
      stdout.setEncoding('utf8');
      stdout.on('data', (chunk: string) => {
        output?.append(chunk);
      });
    }
    if (stderr) {
      stderr.setEncoding('utf8');
      stderr.on('data', (chunk: string) => {
        output?.append(chunk);
      });
    }

    child.on('error', (error: Error) => {
      // spawn 失败时 Node 之后仍可能补一个 close，这里先结算保证不会挂起。
      settle({ code: null, signal: null, error: createSpawnError(request, error) });
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      settle({ code, signal });
    });
  });
}

/**
 * 启动子进程，把同步抛出的参数错误统一转换成 {@link ProcessResult.error}。
 *
 * 单独抽出来是为了让 `child` 的类型收窄不依赖 `let` + try/catch 的赋值分析；
 * 用布尔判别字段而不是 `'error' in x`，避免可选属性收窄带来的 `unknown`。
 */
function spawnChild(request: ProcessRequest): { ok: true; child: ChildProcess } | { ok: false; error: Error } {
  try {
    const child = spawn(request.executable, request.args, {
      cwd: request.cwd,
      env: request.env ? { ...process.env, ...request.env } : process.env,
      // stdin 不接入：编译阶段不需要输入，也避免子进程阻塞在 read 上。
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    return { ok: true, child };
  } catch (error) {
    return { ok: false, error: createSpawnError(request, error) };
  }
}

/** 把底层 errno 错误包装成带可执行文件、工作目录与中文提示的错误。 */
function createSpawnError(request: ProcessRequest, raw: unknown): Error {
  const cause = raw instanceof Error ? raw : new Error(String(raw));
  const code = (cause as NodeJS.ErrnoException).code;
  const hint =
    code === 'ENOENT'
      ? '未找到该可执行文件，请检查路径或把它加入 PATH。'
      : code === 'EACCES'
        ? '没有执行权限。'
        : code === 'EINVAL'
          ? '可执行文件路径无效。'
          : '';
  const message =
    `无法启动程序 "${request.executable}"（工作目录：${request.cwd}）：${cause.message}` +
    (hint ? ` ${hint}` : '');
  const error = new Error(message, { cause });
  if (code) {
    (error as NodeJS.ErrnoException).code = code;
  }
  return error;
}
