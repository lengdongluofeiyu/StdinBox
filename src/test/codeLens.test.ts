/**
 * `codeLens.ts` 的单元测试。
 *
 * CodeLens 只做「首行两个入口」这一件事，测试覆盖：支持语言判定、
 * 两个透镜的命令与参数、空文档位置、非支持语言返回空数组。
 */

import { strict as assert } from 'assert';
import Module from 'node:module';
import * as path from 'node:path';
import { test } from 'node:test';

import type * as vscode from 'vscode';

interface LoaderModule {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
}

/** 与 `vscode.Range` 的 `(startLine, startCharacter, endLine, endCharacter)` 构造签名对齐。 */
class FakeRange {
  public readonly start: { line: number; character: number };
  public readonly end: { line: number; character: number };

  public constructor(
    startLine: number,
    startCharacter: number,
    endLine: number,
    endCharacter: number
  ) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}

class FakeCodeLens {
  public constructor(
    public readonly range: FakeRange,
    public readonly command: unknown
  ) {}
}

const vscodeStub = {
  Range: FakeRange,
  CodeLens: FakeCodeLens,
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

const codeLensModule = require('../codeLens') as typeof import('../codeLens');
const {
  StdinBoxCodeLensProvider,
  DEBUG_COMMAND,
  RUN_COMMAND,
  createCodeLenses,
  createCodeLensProvider,
  isSupportedDocument,
} = codeLensModule;

const WORK = path.join(process.cwd(), 'work');

function fakeDocument(fsPath: string, languageId: string): vscode.TextDocument {
  return {
    uri: { scheme: 'file', fsPath, path: fsPath.split(path.sep).join('/') },
    languageId,
  } as unknown as vscode.TextDocument;
}

interface FakeCommand {
  title: string;
  command: string;
  arguments: unknown[];
}

test('isSupportedDocument 支持 c / cpp / python 语言模式', () => {
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.c'), 'c')), true);
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.cpp'), 'cpp')), true);
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.py'), 'python')), true);
});

test('isSupportedDocument 语言模式未知时按扩展名判断', () => {
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.cc'), 'plaintext')), true);
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.cxx'), 'plaintext')), true);
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.pyw'), 'plaintext')), true);
});

test('isSupportedDocument 拒绝不相关文件', () => {
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'a.js'), 'javascript')), false);
  assert.equal(isSupportedDocument(fakeDocument(path.join(WORK, 'README.md'), 'markdown')), false);
});

test('createCodeLenses 返回运行与调试两个透镜', () => {
  const document = fakeDocument(path.join(WORK, 'a.cpp'), 'cpp');
  const lenses = createCodeLenses(document);
  assert.equal(lenses.length, 2);

  const [run, debug] = lenses;
  // 分开断言：`asserts condition` 对复合表达式不会收窄，逐个断言才能让 TS 收窄类型。
  assert.ok(run !== undefined);
  assert.ok(debug !== undefined);

  const runCommand = run.command as unknown as FakeCommand;
  assert.equal(runCommand.title, '▶ 运行');
  assert.equal(runCommand.command, RUN_COMMAND);
  assert.equal(runCommand.arguments.length, 1);
  assert.equal(runCommand.arguments[0], document.uri);

  const debugCommand = debug.command as unknown as FakeCommand;
  assert.equal(debugCommand.title, '调试');
  assert.equal(debugCommand.command, DEBUG_COMMAND);
  assert.equal(debugCommand.arguments.length, 1);
  assert.equal(debugCommand.arguments[0], document.uri);
});

test('createCodeLenses 位置固定为首行行首（空文档也有位置）', () => {
  const lenses = createCodeLenses(fakeDocument(path.join(WORK, 'empty.cpp'), 'cpp'));
  assert.equal(lenses.length, 2);
  for (const lens of lenses) {
    assert.deepEqual(lens.range.start, { line: 0, character: 0 });
    assert.deepEqual(lens.range.end, { line: 0, character: 0 });
  }
});

test('provideCodeLenses 对不相关语言返回空数组', () => {
  const provider = new StdinBoxCodeLensProvider();
  assert.deepEqual(provider.provideCodeLenses(fakeDocument(path.join(WORK, 'a.js'), 'javascript')), []);
});

test('provideCodeLenses 对支持的语言返回两个透镜', () => {
  const provider = new StdinBoxCodeLensProvider();
  assert.equal(provider.provideCodeLenses(fakeDocument(path.join(WORK, 'a.py'), 'python')).length, 2);
});

test('createCodeLensProvider 返回提供者实例', () => {
  assert.ok(createCodeLensProvider() instanceof StdinBoxCodeLensProvider);
});
