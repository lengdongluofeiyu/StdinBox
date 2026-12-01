/**
 * 代码透镜：在 C / C++ / Python 源文件首行提供「▶ 运行」「调试」两个入口。
 *
 * 设计要点：
 * - 只提供 CodeLens，不注册命令；命令由主入口 `stdinBox.run` / `stdinBox.debug` 处理。
 * - 命令参数传 `vscode.Uri`，由主入口按 Uri 找到对应文档，因此后台文件也能正确运行。
 * - 不监听文档修改事件：CodeLens 内容只依赖语言与固定位置，无需刷新，避免冗余事件。
 */

import * as vscode from 'vscode';

export const RUN_COMMAND = 'stdinBox.run';
export const DEBUG_COMMAND = 'stdinBox.debug';

/** CodeLens 支持的语言（与 package.json 中 editor/title 的 when 条件保持一致）。 */
const SUPPORTED_LANGUAGE_IDS: readonly string[] = ['c', 'cpp', 'c++', 'python'];

const SUPPORTED_EXTENSIONS: readonly string[] = ['.c', '.cc', '.cp', '.cpp', '.cxx', '.c++', '.py', '.pyw'];

/** 判断文档是否应显示运行/调试透镜：语言 ID 优先，未知语言时回退到扩展名。 */
export function isSupportedDocument(document: vscode.TextDocument): boolean {
  const languageId = typeof document.languageId === 'string' ? document.languageId.toLowerCase() : '';
  if (SUPPORTED_LANGUAGE_IDS.indexOf(languageId) >= 0) {
    return true;
  }
  const filePath = document.uri.path.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((extension) => filePath.endsWith(extension));
}

/**
 * 构造首行的两个 CodeLens。
 *
 * 空文档同样返回位置 (0,0) 的透镜，保证新建文件也能立即运行/调试。
 * 位置固定在首行行首，不依赖文档内容，因此不需要监听修改事件。
 */
export function createCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
  const range = new vscode.Range(0, 0, 0, 0);
  return [
    new vscode.CodeLens(range, {
      title: '▶ 运行',
      command: RUN_COMMAND,
      arguments: [document.uri],
      tooltip: '使用题目输入运行当前文件',
    }),
    new vscode.CodeLens(range, {
      title: '调试',
      command: DEBUG_COMMAND,
      arguments: [document.uri],
      tooltip: '使用题目输入断点调试当前文件',
    }),
  ];
}

/** CodeLens 提供者：不缓存、不发事件，`provideCodeLenses` 纯函数化便于测试。 */
export class StdinBoxCodeLensProvider implements vscode.CodeLensProvider {
  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!isSupportedDocument(document)) {
      return [];
    }
    return createCodeLenses(document);
  }
}

/** 供主入口注册使用的工厂（注册与释放由调用方负责）。 */
export function createCodeLensProvider(): vscode.CodeLensProvider {
  return new StdinBoxCodeLensProvider();
}
