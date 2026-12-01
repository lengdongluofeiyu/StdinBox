import { ok, strictEqual, throws } from 'node:assert/strict';
import { test } from 'node:test';
import * as path from 'node:path';

import type { CompilePlan, CompilerSettings } from '../core/compilePlan';
import { createCompilePlan, outputDirectoryFor, standardForChoice } from '../core/compilePlan';

const ROOT = path.resolve('work');

function source(...segments: string[]): string {
  return path.join(ROOT, ...segments);
}

function settings(overrides: Partial<CompilerSettings> = {}): CompilerSettings {
  const base: CompilerSettings = {
    gppPath: 'g++',
    gccPath: 'gcc',
    pythonPath: 'python3',
    cppArgs: [],
    cArgs: [],
    pythonArgs: [],
  };
  return Object.assign(base, overrides);
}

/** 断言规划非空，并返回收窄后的对象（避免依赖 assert 的断言收窄）。 */
function requirePlan(plan: CompilePlan | null): CompilePlan {
  if (plan === null) {
    throw new Error('预期生成编译计划，实际返回 null');
  }
  return plan;
}

test('Python 计划不需要编译，直接以解释器运行源文件', () => {
  const file = source('solution.py');
  const plan = requirePlan(createCompilePlan(file, 'python', settings({ pythonPath: '/usr/bin/python3' })));
  strictEqual(plan.language, 'python');
  strictEqual(plan.needsCompile, false);
  strictEqual(plan.compiler, '/usr/bin/python3');
  strictEqual(plan.compilerArgs.length, 0);
  strictEqual(plan.program, '/usr/bin/python3');
  strictEqual(plan.programArgs.length, 1);
  strictEqual(plan.programArgs[0], path.resolve(file));
  ok(plan.stdinPath.length > 0);
});

test('Python 额外参数位于源文件之前，且各自为独立元素', () => {
  const file = source('solution.py');
  const plan = requirePlan(createCompilePlan(file, 'python', settings({ pythonArgs: ['-u', '-X utf8'] })));
  strictEqual(plan.programArgs.length, 3);
  strictEqual(plan.programArgs[0], '-u');
  strictEqual(plan.programArgs[1], '-X utf8');
  strictEqual(plan.programArgs[2], path.resolve(file));
});

test('cpp17 使用 g++ 与 -std=c++17 及固定调试参数', () => {
  const file = source('main.cpp');
  const plan = requirePlan(createCompilePlan(file, 'cpp17', settings()));
  strictEqual(plan.language, 'cpp');
  strictEqual(plan.needsCompile, true);
  strictEqual(plan.compiler, 'g++');
  strictEqual(plan.programArgs.length, 0);
  strictEqual(plan.compilerArgs[0], '-std=c++17');
  strictEqual(plan.compilerArgs[1], '-g');
  strictEqual(plan.compilerArgs[2], '-O0');
  strictEqual(plan.compilerArgs[3], '-Wall');
  strictEqual(plan.compilerArgs[4], path.resolve(file));
  strictEqual(plan.compilerArgs[5], '-o');
  strictEqual(plan.compilerArgs[6], plan.program);
});

test('c11 使用 gcc 与 -std=c11', () => {
  const file = source('main.c');
  const plan = requirePlan(createCompilePlan(file, 'c11', settings()));
  strictEqual(plan.language, 'c');
  strictEqual(plan.compiler, 'gcc');
  strictEqual(plan.compilerArgs[0], '-std=c11');
});

test('额外编译参数逐个放在固定参数之后、源文件之前', () => {
  const file = source('main.cpp');
  const plan = requirePlan(
    createCompilePlan(file, 'cpp20', settings({ cppArgs: ['-I include', '-DSOME_FLAG', '  '] })),
  );
  strictEqual(plan.compilerArgs[0], '-std=c++20');
  strictEqual(plan.compilerArgs[4], '-I include');
  strictEqual(plan.compilerArgs[5], '-DSOME_FLAG');
  strictEqual(plan.compilerArgs[6], path.resolve(file));
  strictEqual(plan.compilerArgs.filter((arg) => arg === '-I include').length, 1);
});

test('auto 默认使用 c++17 / c11', () => {
  const cppPlan = requirePlan(createCompilePlan(source('auto.cpp'), 'auto', settings()));
  strictEqual(cppPlan.compilerArgs[0], '-std=c++17');

  const cPlan = requirePlan(createCompilePlan(source('auto.c'), 'auto', settings()));
  strictEqual(cPlan.compilerArgs[0], '-std=c11');
  strictEqual(cPlan.compiler, 'gcc');
});

test('显式语言与文件后缀不冲突时按显式标准编译', () => {
  const plan = requirePlan(createCompilePlan(source('weird.py'), 'cpp23', settings()));
  strictEqual(plan.language, 'cpp');
  strictEqual(plan.compilerArgs[0], '-std=c++23');

  const cPlan = requirePlan(createCompilePlan(source('weird.cpp'), 'c17', settings()));
  strictEqual(cPlan.language, 'c');
  strictEqual(cPlan.compilerArgs[0], '-std=c17');
});

test('未知后缀且 auto 时返回 null', () => {
  strictEqual(createCompilePlan(source('notes.txt'), 'auto', settings()), null);
  strictEqual(createCompilePlan(source('script.rs'), 'auto', settings()), null);
});

test('空编译器路径抛出清晰错误', () => {
  throws(() => createCompilePlan(source('main.cpp'), 'cpp17', settings({ gppPath: '   ' })), /stdinBox\.gppPath/);
  throws(() => createCompilePlan(source('main.c'), 'c11', settings({ gccPath: '' })), /stdinBox\.gccPath/);
  throws(() => createCompilePlan(source('main.py'), 'python', settings({ pythonPath: '' })), /stdinBox\.pythonPath/);
});

test('编译器路径两端空白被 trim', () => {
  const plan = requirePlan(createCompilePlan(source('main.cpp'), 'cpp17', settings({ gppPath: '  /opt/g++  ' })));
  strictEqual(plan.compiler, '/opt/g++');
});

test('默认输出目录位于源文件目录下的 .vsc-runner/bin', () => {
  const file = source('contest', 'a.cpp');
  const plan = requirePlan(createCompilePlan(file, 'cpp17', settings()));
  const expected = path.join(path.dirname(path.resolve(file)), '.vsc-runner', 'bin');
  strictEqual(outputDirectoryFor(file), expected);
  strictEqual(path.dirname(plan.program), expected);
  strictEqual(path.dirname(plan.stdinPath), expected);
});

test('提供工作区根目录时输出集中到工作区，不污染源码目录', () => {
  const file = source('deep', 'nested', 'a.cpp');
  const workspaceRoot = path.resolve('ws');
  const plan = requirePlan(createCompilePlan(file, 'cpp17', settings(), process.platform, workspaceRoot));
  const expected = path.join(workspaceRoot, '.vsc-runner', 'bin');
  strictEqual(path.dirname(plan.program), expected);
  strictEqual(path.dirname(plan.stdinPath), expected);
  ok(!path.dirname(plan.program).startsWith(path.dirname(path.resolve(file))));
});

test('outputDirectory 设置优先于工作区根目录', () => {
  const file = source('a.cpp');
  const custom = path.join(ROOT, 'custom-out');
  const plan = requirePlan(
    createCompilePlan(
      file,
      'cpp17',
      settings({ outputDirectory: custom }),
      process.platform,
      path.resolve('ws'),
    ),
  );
  strictEqual(path.dirname(plan.program), custom);
});

test('outputDirectory 为空字符串时回退默认逻辑', () => {
  const file = source('a.cpp');
  const plan = requirePlan(createCompilePlan(file, 'cpp17', settings({ outputDirectory: '   ' })));
  strictEqual(path.dirname(plan.program), outputDirectoryFor(file));
});

test('不同目录同名文件输出不冲突，输出文件名不含 ../', () => {
  const first = requirePlan(createCompilePlan(source('dir-a', 'main.cpp'), 'cpp17', settings()));
  const second = requirePlan(createCompilePlan(source('dir-b', 'main.cpp'), 'cpp17', settings()));
  ok(first.program !== second.program);
  ok(path.basename(first.program) !== path.basename(second.program));
  for (const plan of [first, second]) {
    ok(!plan.program.includes('..'));
    ok(!plan.stdinPath.includes('..'));
    ok(/^[A-Za-z0-9._-]+$/.test(path.basename(plan.program)), path.basename(plan.program));
    ok(/^[A-Za-z0-9._-]+$/.test(path.basename(plan.stdinPath)), path.basename(plan.stdinPath));
  }
});

test('输出文件名保留清理后的源文件名并包含稳定 hash', () => {
  const file = source('我的 题 (1).cpp');
  const first = requirePlan(createCompilePlan(file, 'cpp17', settings()));
  const second = requirePlan(createCompilePlan(file, 'cpp17', settings()));
  strictEqual(first.program, second.program);
  const base = path.basename(first.program);
  strictEqual(base.replace(/[^A-Za-z0-9._-]/g, ''), base);
  ok(base.length <= 64, base);
});

test('stdinPath 与 program 同基名并带 .stdin.txt 后缀', () => {
  const plan = requirePlan(createCompilePlan(source('a.cpp'), 'cpp17', settings()));
  const programBase = path.basename(plan.program);
  const extension = path.extname(programBase);
  const stem = programBase.slice(0, programBase.length - extension.length);
  strictEqual(path.basename(plan.stdinPath), `${stem}.stdin.txt`);
});

test('win32 平台的可执行文件带 .exe 后缀', () => {
  const plan = requirePlan(createCompilePlan(source('a.cpp'), 'cpp17', settings(), 'win32'));
  ok(plan.program.endsWith('.exe'), plan.program);
});

test('非 win32 平台的可执行文件不带 .exe 后缀', () => {
  const plan = requirePlan(createCompilePlan(source('a.cpp'), 'cpp17', settings(), 'linux'));
  ok(!plan.program.endsWith('.exe'), plan.program);
});

test('win32 上 stackSizeMB 插入栈参数，位置在源文件与 -o 之前', () => {
  const file = source('main.cpp');
  const plan = requirePlan(createCompilePlan(file, 'cpp17', settings({ stackSizeMB: 64 }), 'win32'));
  const stackIndex = plan.compilerArgs.indexOf('-Wl,--stack,67108864');
  ok(stackIndex >= 0, plan.compilerArgs.join(' '));
  const sourceIndex = plan.compilerArgs.indexOf(path.resolve(file));
  const outputIndex = plan.compilerArgs.indexOf('-o');
  ok(stackIndex < sourceIndex, '栈参数必须在源文件之前');
  ok(stackIndex < outputIndex, '栈参数必须在 -o 之前');
  strictEqual(plan.compilerArgs.filter((arg) => arg.startsWith('-Wl,--stack,')).length, 1);
});

test('非 win32 上 stackSizeMB 不产生任何栈参数', () => {
  const plan = requirePlan(createCompilePlan(source('main.cpp'), 'cpp17', settings({ stackSizeMB: 64 }), 'linux'));
  strictEqual(plan.compilerArgs.filter((arg) => arg.startsWith('-Wl,--stack,')).length, 0);
});

test('Python 计划不受 stackSizeMB 影响', () => {
  const plan = requirePlan(createCompilePlan(source('main.py'), 'python', settings({ stackSizeMB: 64 }), 'win32'));
  strictEqual(plan.compilerArgs.length, 0);
});

test('standardForChoice 覆盖所有显式标准', () => {
  strictEqual(standardForChoice('cpp11'), 'c++11');
  strictEqual(standardForChoice('cpp17'), 'c++17');
  strictEqual(standardForChoice('cpp20'), 'c++20');
  strictEqual(standardForChoice('cpp23'), 'c++23');
  strictEqual(standardForChoice('c11'), 'c11');
  strictEqual(standardForChoice('c17'), 'c17');
  strictEqual(standardForChoice('auto'), null);
  strictEqual(standardForChoice('python'), null);
});
