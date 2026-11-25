import { createHash } from 'node:crypto';
import * as path from 'node:path';

/**
 * 用户为单个文件选择的语言。`auto` 表示按 VS Code 语言模式与扩展名推断。
 */
export type LanguageChoice =
  | 'auto'
  | 'cpp11'
  | 'cpp17'
  | 'cpp20'
  | 'cpp23'
  | 'c11'
  | 'c17'
  | 'python';

/** 单文件运行状态：标准输入内容、语言选择、最后一次写入时间。 */
export interface FileState {
  stdin: string;
  language: LanguageChoice;
  updatedAt: number;
}

/** 与 `vscode.Thenable` 结构兼容的最小定义，避免 import vscode。 */
export type Thenable<T> = PromiseLike<T>;

/** 与 `vscode.Memento` 兼容的存储抽象，便于纯 Node 单元测试。 */
export interface MementoLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void>;
}

const LANGUAGE_CHOICES: readonly LanguageChoice[] = [
  'auto',
  'cpp11',
  'cpp17',
  'cpp20',
  'cpp23',
  'c11',
  'c17',
  'python',
];

/** memento key 前缀，只含字母与点号，不会出现路径或 JSON 特殊字符。 */
const KEY_PREFIX = 'vscRunner.fileState.';

export function emptyFileState(): FileState {
  return { stdin: '', language: 'auto', updatedAt: 0 };
}

export function isLanguageChoice(value: unknown): value is LanguageChoice {
  return typeof value === 'string' && (LANGUAGE_CHOICES as readonly string[]).indexOf(value) !== -1;
}

/**
 * 把文件路径规范化为稳定的身份标识。
 *
 * - win32：正反斜杠统一为反斜杠，并统一小写（文件系统大小写不敏感）。
 * - 其他平台：保留大小写，避免把 `A.cpp` 与 `a.cpp` 当成同一个文件。
 *
 * 始终使用 path 平台模块解析，保证在任意 host 上测试时结果可预期。
 */
export function canonicalFilePath(filePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return path.win32.resolve(filePath.replace(/\//g, '\\')).toLowerCase();
  }
  return path.posix.resolve(filePath);
}

/**
 * 由文件路径推导 memento key：固定前缀 + sha256(规范化路径)。
 * key 仅含 `[A-Za-z0-9._-]`，既适合 JSON 也适合作为配置键。
 */
export function fileStateKey(filePath: string): string {
  const digest = createHash('sha256').update(canonicalFilePath(filePath)).digest('hex');
  return `${KEY_PREFIX}${digest}`;
}

function normalizeState(raw: unknown): FileState {
  if (typeof raw !== 'object' || raw === null) {
    return emptyFileState();
  }
  const record = raw as Record<string, unknown>;
  const stdinRaw = record.stdin;
  const languageRaw = record.language;
  const updatedAtRaw = record.updatedAt;
  const stdin = typeof stdinRaw === 'string' ? stdinRaw : '';
  const language = isLanguageChoice(languageRaw) ? languageRaw : 'auto';
  const updatedAt =
    typeof updatedAtRaw === 'number' && Number.isFinite(updatedAtRaw) && updatedAtRaw >= 0
      ? updatedAtRaw
      : 0;
  return { stdin, language, updatedAt };
}

function nextTimestamp(previous: number): number {
  const now = Date.now();
  return now > previous ? now : previous + 1;
}

/**
 * 按文件持久化运行状态。
 *
 * 并发保证：同一文件（以及重命名涉及的两个文件）的写入通过 Promise 链串行执行，
 * 因此快速连续的 `saveInput` 一定按调用顺序落盘，最后一次调用即为最终值；
 * 某次 `update` reject 只会让该次调用失败，不会阻塞后续保存。
 */
export class FileStateStore {
  private readonly storage: MementoLike;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(storage: MementoLike) {
    this.storage = storage;
  }

  load(filePath: string): FileState {
    return normalizeState(this.storage.get<unknown>(fileStateKey(filePath)));
  }

  saveInput(filePath: string, input: string): Promise<void> {
    const key = fileStateKey(filePath);
    return this.runExclusive([key], async () => {
      const current = normalizeState(this.storage.get<unknown>(key));
      await this.storage.update(key, {
        stdin: input,
        language: current.language,
        updatedAt: nextTimestamp(current.updatedAt),
      });
    });
  }

  saveLanguage(filePath: string, language: LanguageChoice): Promise<void> {
    const key = fileStateKey(filePath);
    return this.runExclusive([key], async () => {
      if (!isLanguageChoice(language)) {
        throw new Error(`未知的语言选择：${String(language)}`);
      }
      const current = normalizeState(this.storage.get<unknown>(key));
      await this.storage.update(key, {
        stdin: current.stdin,
        language,
        updatedAt: nextTimestamp(current.updatedAt),
      });
    });
  }

  clearInput(filePath: string): Promise<void> {
    const key = fileStateKey(filePath);
    return this.runExclusive([key], async () => {
      const current = normalizeState(this.storage.get<unknown>(key));
      await this.storage.update(key, {
        stdin: '',
        language: current.language,
        updatedAt: nextTimestamp(current.updatedAt),
      });
    });
  }

  /**
   * 文件重命名/移动后迁移状态。
   *
   * - 目标已有数据：保留目标，原数据同样保留（不删除、不覆盖）。
   * - 目标为空：把原数据写入目标后删除原记录。
   */
  rebind(oldPath: string, newPath: string): Promise<void> {
    const oldKey = fileStateKey(oldPath);
    const newKey = fileStateKey(newPath);
    if (oldKey === newKey) {
      return Promise.resolve();
    }
    return this.runExclusive([oldKey, newKey], async () => {
      if (this.storage.get<unknown>(newKey) !== undefined) {
        return;
      }
      const raw = this.storage.get<unknown>(oldKey);
      if (raw === undefined) {
        return;
      }
      await this.storage.update(newKey, normalizeState(raw));
      await this.storage.update(oldKey, undefined);
    });
  }

  private runExclusive(keys: readonly string[], task: () => Promise<void>): Promise<void> {
    const previous = Promise.all(keys.map((key) => this.locks.get(key) ?? Promise.resolve())).then(
      () => undefined,
    );
    const run = previous.then(task);
    const marker: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    for (const key of keys) {
      this.locks.set(key, marker);
    }
    void marker.then(() => {
      for (const key of keys) {
        if (this.locks.get(key) === marker) {
          this.locks.delete(key);
        }
      }
    });
    return run;
  }
}
