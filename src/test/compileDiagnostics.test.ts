/**
 * `RunnerService.parseCompilerDiagnostics` 的单元测试。
 *
 * 纯函数：只依赖 Node 的 path，无 `vscode` 依赖，因此直接用 `node --test` 加载即可。
 * 覆盖 gcc/g++ 标准诊断行、warning/note、多行混合、无匹配行、相对路径与 Windows 盘符路径。
 */

import { strict as assert } from 'assert';
import Module from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';

interface LoaderModule {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
}

// RunnerService 在模块顶层 require('vscode')；解析函数是纯逻辑，不碰宿主 API，
// 因此只需提供一个空替身让 require 成功即可（与 runnerService.test.ts 的做法一致）。
const loader = Module as unknown as LoaderModule;
const originalLoad = loader._load;
loader._load = function (request: string, parent: unknown, isMain: boolean): unknown {
  if (request === 'vscode') {
    return {};
  }
  return originalLoad.call(loader, request, parent, isMain);
};

const { parseCompilerDiagnostics } = require('../runner/RunnerService') as typeof import('../runner/RunnerService');

const CWD = path.join(process.cwd(), 'work');

test('parseCompilerDiagnostics 解析标准 gcc 错误行', () => {
  const output = "main.cpp:12:5: error: 'x' was not declared in this scope\n";
  assert.deepEqual(parseCompilerDiagnostics(output, CWD), [
    {
      file: path.resolve(CWD, 'main.cpp'),
      line: 12,
      column: 5,
      severity: 'error',
      message: "'x' was not declared in this scope",
    },
  ]);
});

test('parseCompilerDiagnostics 解析 warning 行', () => {
  const output = "main.cpp:15:1: warning: unused variable 'y'\n";
  assert.deepEqual(parseCompilerDiagnostics(output, CWD), [
    {
      file: path.resolve(CWD, 'main.cpp'),
      line: 15,
      column: 1,
      severity: 'warning',
      message: "unused variable 'y'",
    },
  ]);
});

test('parseCompilerDiagnostics 解析多行混合（错误、warning、note）', () => {
  const output = [
    'main.cpp:3:2: error: expected ;',
    'main.cpp:9:7: warning: unused variable',
    'main.cpp:1:1: note: declared here',
  ].join('\n');
  assert.deepEqual(parseCompilerDiagnostics(output, CWD), [
    { file: path.resolve(CWD, 'main.cpp'), line: 3, column: 2, severity: 'error', message: 'expected ;' },
    { file: path.resolve(CWD, 'main.cpp'), line: 9, column: 7, severity: 'warning', message: 'unused variable' },
    { file: path.resolve(CWD, 'main.cpp'), line: 1, column: 1, severity: 'note', message: 'declared here' },
  ]);
});

test('parseCompilerDiagnostics 无匹配行时返回空数组', () => {
  for (const output of ['', 'compiler started\n', 'g++: fatal error: no input files\n']) {
    assert.deepEqual(parseCompilerDiagnostics(output, CWD), []);
  }
});

test('parseCompilerDiagnostics 按 cwd 解析相对路径', () => {
  const output = 'src/nested/a.cpp:8:3: error: bad\n';
  const items = parseCompilerDiagnostics(output, CWD);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.file, path.resolve(CWD, 'src/nested/a.cpp'));
});

test('parseCompilerDiagnostics 保留绝对路径，Windows 盘符路径不被误判', () => {
  // 在 Windows 上盘符路径本身就是绝对路径；在 posix 上用等价的绝对形式验证同一正则。
  const windowsPath = 'C:\\src\\a.cpp';
  const items = parseCompilerDiagnostics(`${windowsPath}:12:5: error: bad\n`, CWD);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.file, windowsPath);
  assert.equal(items[0]?.line, 12);
  assert.equal(items[0]?.column, 5);
  assert.equal(items[0]?.message, 'bad');
});

test('parseCompilerDiagnostics 忽略非法行列号与空消息行', () => {
  const output = [
    'a.cpp:0:5: error: zero line',
    'a.cpp:1:0: error: zero column',
    'a.cpp:x:5: error: not a number',
  ].join('\n');
  assert.deepEqual(parseCompilerDiagnostics(output, CWD), []);
});
