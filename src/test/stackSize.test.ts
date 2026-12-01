import { strictEqual } from 'node:assert/strict';
import { test } from 'node:test';

import { stackSizeArg } from '../core/compilePlan';

test('win32 上 64MB 生成字节数参数', () => {
  strictEqual(stackSizeArg('win32', 64), '-Wl,--stack,67108864');
});

test('win32 上 0 表示使用编译器默认栈，不追加参数', () => {
  strictEqual(stackSizeArg('win32', 0), null);
});

test('win32 上未配置（undefined）不追加参数', () => {
  strictEqual(stackSizeArg('win32', undefined), null);
});

test('linux 上栈由 ulimit 控制，编译参数不适用', () => {
  strictEqual(stackSizeArg('linux', 64), null);
});

test('darwin 上栈由 ulimit 控制，编译参数不适用', () => {
  strictEqual(stackSizeArg('darwin', 64), null);
});

test('负数被忽略', () => {
  strictEqual(stackSizeArg('win32', -5), null);
});

test('NaN 被忽略', () => {
  strictEqual(stackSizeArg('win32', Number.NaN), null);
});

test('超过上限 512MB 被忽略', () => {
  strictEqual(stackSizeArg('win32', 1000), null);
  strictEqual(stackSizeArg('win32', 513), null);
});

test('小数向下取整到整 MB', () => {
  strictEqual(stackSizeArg('win32', 1.7), '-Wl,--stack,1048576');
});

test('Infinity 被忽略', () => {
  strictEqual(stackSizeArg('win32', Number.POSITIVE_INFINITY), null);
});
