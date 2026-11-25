/**
 * `debug/DebugService.ts` 的单元测试。
 *
 * 只覆盖纯逻辑：控制台设置映射、各调试器配置生成、Python bootstrap 脚本内容。
 * 不调用 `vscode.debug.startDebugging`，也不依赖任何调试扩展真的安装。
 * 通过 `Module._load` 注入最小 `vscode` 替身，使模块可在纯 Node 下加载。
 */

import { strict as assert } from 'assert';
import Module from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';

import type { CompilePlan } from '../core/compilePlan';

interface LoaderModule {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
}

const settings = new Map<string, unknown>();

const vscodeStub = {
  workspace: {
    getConfiguration(section?: string) {
      return {
        get(key: string, defaultValue?: unknown): unknown {
          const fullKey = section ? `${section}.${key}` : key;
          return settings.has(fullKey) ? settings.get(fullKey) : defaultValue;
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

const debugModule = require('../debug/DebugService') as typeof import('../debug/DebugService');
const {
  cppdbgConfiguration,
  debugpyConfiguration,
  lldbConfiguration,
  mapDebugConsole,
  normalizeDebugConsole,
  pythonBootstrapSource,
} = debugModule;

const WORK = path.join(process.cwd(), 'work');
const PROGRAM = path.join(WORK, 'bin', 'a.exe');
const STDIN = path.join(WORK, 'bin', 'a.stdin.txt');
const SOURCE = path.join(WORK, 'a.cpp');

function fakePlan(overrides: Partial<CompilePlan> = {}): CompilePlan {
  return {
    language: 'cpp',
    compiler: 'g++',
    compilerArgs: ['-std=c++17', SOURCE, '-o', PROGRAM],
    program: PROGRAM,
    programArgs: [],
    stdinPath: STDIN,
    needsCompile: true,
    ...overrides,
  };
}

test('normalizeDebugConsole 保留合法值并对非法值回退集成终端', () => {
  assert.equal(normalizeDebugConsole('integratedTerminal'), 'integratedTerminal');
  assert.equal(normalizeDebugConsole('internalConsole'), 'internalConsole');
  assert.equal(normalizeDebugConsole('newExternalWindow'), 'newExternalWindow');
  assert.equal(normalizeDebugConsole('bogus'), 'integratedTerminal');
  assert.equal(normalizeDebugConsole(undefined), 'integratedTerminal');
  assert.equal(normalizeDebugConsole(42), 'integratedTerminal');
});

test('mapDebugConsole 为三种调试器给出对应字段', () => {
  assert.deepEqual(mapDebugConsole('integratedTerminal'), {
    cppExternalConsole: false,
    lldbTerminal: 'integrated',
    debugpyConsole: 'integratedTerminal',
  });
  assert.deepEqual(mapDebugConsole('internalConsole'), {
    cppExternalConsole: false,
    lldbTerminal: 'console',
    debugpyConsole: 'internalConsole',
  });
  assert.deepEqual(mapDebugConsole('newExternalWindow'), {
    cppExternalConsole: true,
    lldbTerminal: 'external',
    debugpyConsole: 'externalTerminal',
  });
});

test('cppdbgConfiguration 用 args 注入 stdin 且不开独立窗口', () => {
  const plan = fakePlan();
  const config = cppdbgConfiguration(plan, WORK, mapDebugConsole('integratedTerminal'), 'win32');
  assert.equal(config['type'], 'cppdbg');
  assert.equal(config['request'], 'launch');
  assert.equal(config['program'], plan.program);
  assert.equal(config['cwd'], WORK);
  // cpptools 约定：'<' + 文件路径 = 标准输入重定向。
  assert.deepEqual(config['args'], ['<', plan.stdinPath]);
  assert.equal(config['externalConsole'], false);
  assert.equal(config['MIMode'], 'gdb');
});

test('cppdbgConfiguration 在 macOS 使用 lldb MIMode', () => {
  const config = cppdbgConfiguration(fakePlan(), WORK, mapDebugConsole('integratedTerminal'), 'darwin');
  assert.equal(config['MIMode'], 'lldb');
});

test('cppdbgConfiguration 在 Linux 使用 gdb MIMode', () => {
  const config = cppdbgConfiguration(fakePlan(), WORK, mapDebugConsole('integratedTerminal'), 'linux');
  assert.equal(config['MIMode'], 'gdb');
});

test('cppdbgConfiguration 在 newExternalWindow 下开启 externalConsole', () => {
  const config = cppdbgConfiguration(fakePlan(), WORK, mapDebugConsole('newExternalWindow'), 'win32');
  assert.equal(config['externalConsole'], true);
});

test('lldbConfiguration 用 stdio 第一项接输入文件', () => {
  const plan = fakePlan();
  const config = lldbConfiguration(plan, WORK, mapDebugConsole('internalConsole'));
  assert.equal(config['type'], 'lldb');
  assert.equal(config['program'], plan.program);
  assert.deepEqual(config['args'], []);
  assert.deepEqual(config['stdio'], [plan.stdinPath, null, null]);
  assert.equal(config['terminal'], 'console');
});

test('debugpyConfiguration 以 bootstrap 为 program 并传输入与源文件', () => {
  const plan = fakePlan({ language: 'python', needsCompile: false });
  const bootstrap = path.join(WORK, 'bin', 'stdinBootstrap.py');
  const pythonSource = path.join(WORK, 'a.py');
  const config = debugpyConfiguration(
    bootstrap,
    plan.stdinPath,
    pythonSource,
    WORK,
    mapDebugConsole('newExternalWindow'),
    'python3'
  );
  assert.equal(config['type'], 'debugpy');
  assert.equal(config['program'], bootstrap);
  assert.deepEqual(config['args'], [plan.stdinPath, pythonSource]);
  assert.equal(config['console'], 'externalTerminal');
  assert.equal(config['justMyCode'], false);
  assert.equal(config['redirectOutput'], true);
  assert.equal(config['python'], 'python3');
});

test('debugpyConfiguration 未提供解释器时不写 python 字段', () => {
  const config = debugpyConfiguration(
    'b.py',
    'in.txt',
    'a.py',
    WORK,
    mapDebugConsole('integratedTerminal'),
    undefined
  );
  assert.equal('python' in config, false);
});

test('pythonBootstrapSource 先保存 argv 再改写并 runpy 执行目标', () => {
  const source = pythonBootstrapSource();
  // 先读取 argv[1]/argv[2]，之后才改写 sys.argv，顺序不能反。
  const stdinIndex = source.indexOf('_stdin_path = sys.argv[1]');
  const sourceIndex = source.indexOf('_source_path = sys.argv[2]');
  const rewriteIndex = source.indexOf('sys.argv = [_source_path]');
  assert.ok(stdinIndex >= 0);
  assert.ok(sourceIndex > stdinIndex);
  assert.ok(rewriteIndex > sourceIndex);
  assert.ok(source.includes('runpy.run_path(_source_path, run_name="__main__")'));
  assert.ok(source.includes('sys.stdin = open(_stdin_path'));
});
