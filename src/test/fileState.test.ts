import { deepStrictEqual, ok, rejects, strictEqual } from 'node:assert/strict';
import { test } from 'node:test';

import type { FileState, MementoLike } from '../core/fileState';
import {
  FileStateStore,
  canonicalFilePath,
  fileStateKey,
  isLanguageChoice,
} from '../core/fileState';

class MemoryMemento implements MementoLike {
  readonly data = new Map<string, unknown>();

  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }

  update(key: string, value: unknown): Promise<void> {
    if (value === undefined) {
      this.data.delete(key);
      return Promise.resolve();
    }
    this.data.set(key, value);
    return Promise.resolve();
  }
}

/** 越晚的写入反而越快完成，用于暴露缺少串行化时的乱序覆盖。 */
class SlowMemento implements MementoLike {
  readonly data = new Map<string, unknown>();
  private calls = 0;

  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }

  update(key: string, value: unknown): Promise<void> {
    const delay = Math.max(0, 20 - this.calls * 5);
    this.calls += 1;
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        if (value === undefined) {
          this.data.delete(key);
        } else {
          this.data.set(key, value);
        }
        resolve();
      }, delay);
    });
  }
}

/** 第一次 update 失败，之后恢复，用于验证失败不阻塞后续保存。 */
class FlakyMemento implements MementoLike {
  readonly data = new Map<string, unknown>();
  private calls = 0;

  get<T>(key: string): T | undefined {
    return this.data.get(key) as T | undefined;
  }

  update(key: string, value: unknown): Promise<void> {
    this.calls += 1;
    if (this.calls === 1) {
      return Promise.reject(new Error('boom'));
    }
    return Promise.resolve().then(() => {
      if (value === undefined) {
        this.data.delete(key);
      } else {
        this.data.set(key, value);
      }
    });
  }
}

const SRC = 'C:\\workspace\\main.cpp';

test('canonicalFilePath 在 win32 统一分隔符并忽略大小写', () => {
  strictEqual(canonicalFilePath('C:/Work/A.cpp', 'win32'), canonicalFilePath('c:\\work\\a.CPP', 'win32'));
  strictEqual(canonicalFilePath('C:\\Work\\A.cpp', 'win32'), 'c:\\work\\a.cpp');
  strictEqual(canonicalFilePath('C:/Work/./A.cpp', 'win32'), 'c:\\work\\a.cpp');
});

test('canonicalFilePath 在 posix 保留大小写', () => {
  strictEqual(canonicalFilePath('/work/A.cpp', 'linux'), '/work/A.cpp');
  ok(canonicalFilePath('/work/A.cpp', 'linux') !== canonicalFilePath('/work/a.cpp', 'linux'));
});

test('fileStateKey 稳定且只含安全字符', () => {
  const key = fileStateKey(SRC);
  strictEqual(key, fileStateKey(SRC));
  ok(/^[A-Za-z0-9._-]+$/.test(key), `key 含非法字符: ${key}`);
  if (process.platform === 'win32') {
    strictEqual(key, fileStateKey('C:/workspace/main.cpp'));
    strictEqual(key, fileStateKey('c:\\workspace\\MAIN.cpp'));
  }
  ok(key.length >= 32);
  ok(fileStateKey(SRC) !== fileStateKey('C:\\workspace\\other.cpp'));
});

test('load 无记录时返回空状态', () => {
  const store = new FileStateStore(new MemoryMemento());
  deepStrictEqual(store.load(SRC), { stdin: '', language: 'auto', updatedAt: 0 });
});

test('saveInput 保留尾随空白并保留语言', async () => {
  const storage = new MemoryMemento();
  const store = new FileStateStore(storage);
  await store.saveLanguage(SRC, 'cpp20');

  const input = '3 4  \n\n  ';
  await store.saveInput(SRC, input);

  const state = store.load(SRC);
  strictEqual(state.stdin, input);
  strictEqual(state.language, 'cpp20');
  ok(state.updatedAt > 0);
  strictEqual(state.stdin.endsWith('\n  '), true);
});

test('saveLanguage 保留 stdin，clearInput 保留语言', async () => {
  const store = new FileStateStore(new MemoryMemento());
  await store.saveInput(SRC, '42\n');
  await store.saveLanguage(SRC, 'python');

  const afterLanguage = store.load(SRC);
  strictEqual(afterLanguage.stdin, '42\n');
  strictEqual(afterLanguage.language, 'python');

  await store.clearInput(SRC);
  const afterClear = store.load(SRC);
  strictEqual(afterClear.stdin, '');
  strictEqual(afterClear.language, 'python');
});

test('load 对无效数据做防御性回退', () => {
  const storage = new MemoryMemento();
  const store = new FileStateStore(storage);
  const key = fileStateKey(SRC);

  storage.data.set(key, null);
  deepStrictEqual(store.load(SRC), { stdin: '', language: 'auto', updatedAt: 0 });

  storage.data.set(key, { stdin: 42, language: 'java', updatedAt: 'x' });
  deepStrictEqual(store.load(SRC), { stdin: '', language: 'auto', updatedAt: 0 });

  storage.data.set(key, { stdin: 'ok', language: 'c17', updatedAt: 7 });
  deepStrictEqual(store.load(SRC), { stdin: 'ok', language: 'c17', updatedAt: 7 });
});

test('rebind 在目标为空时迁移并清理源记录', async () => {
  const storage = new MemoryMemento();
  const store = new FileStateStore(storage);
  await store.saveInput(SRC, 'old\n');
  await store.saveLanguage(SRC, 'cpp23');

  await store.rebind(SRC, 'C:\\workspace\\renamed.cpp');

  const moved = store.load('C:\\workspace\\renamed.cpp');
  strictEqual(moved.stdin, 'old\n');
  strictEqual(moved.language, 'cpp23');
  deepStrictEqual(store.load(SRC), { stdin: '', language: 'auto', updatedAt: 0 });
});

test('rebind 不覆盖已有目标数据，也不丢原数据', async () => {
  const storage = new MemoryMemento();
  const store = new FileStateStore(storage);
  const target = 'C:\\workspace\\target.cpp';
  await store.saveInput(SRC, 'source\n');
  await store.saveInput(target, 'target\n');

  await store.rebind(SRC, target);

  strictEqual(store.load(target).stdin, 'target\n');
  strictEqual(store.load(SRC).stdin, 'source\n');
});

test('rebind 对相同路径是无操作', async () => {
  const store = new FileStateStore(new MemoryMemento());
  await store.saveInput(SRC, 'keep\n');
  await store.rebind(SRC, SRC);
  strictEqual(store.load(SRC).stdin, 'keep\n');
});

test('连续保存按调用顺序落盘，最后一次调用生效', async () => {
  const storage = new SlowMemento();
  const store = new FileStateStore(storage);

  const saves = ['first\n', 'second\n', 'third\n', 'final value\n'].map((value) => store.saveInput(SRC, value));
  await Promise.all(saves);

  const state = store.load(SRC);
  strictEqual(state.stdin, 'final value\n');

  const stored = storage.data.get(fileStateKey(SRC)) as FileState;
  strictEqual(stored.stdin, 'final value\n');
});

test('update 失败后后续保存仍可继续', async () => {
  const storage = new FlakyMemento();
  const store = new FileStateStore(storage);

  await rejects(store.saveInput(SRC, 'lost\n'), /boom/);
  await store.saveInput(SRC, 'kept\n');

  strictEqual(store.load(SRC).stdin, 'kept\n');
});

test('isLanguageChoice 只接受已知枚举值', () => {
  strictEqual(isLanguageChoice('cpp17'), true);
  strictEqual(isLanguageChoice('java'), false);
  strictEqual(isLanguageChoice(undefined), false);
});
