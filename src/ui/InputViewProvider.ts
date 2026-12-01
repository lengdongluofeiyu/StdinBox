/**
 * 输入侧边栏 Webview（竞赛刷题用的标准输入面板）。
 *
 * 设计要点：
 * - 只负责渲染与交互，所有持久化 / 运行 / 调试都通过 {@link InputViewDelegate} 交给宿主。
 * - 不依赖任何网络资源或第三方库，图标使用内联 SVG，样式使用 VS Code 主题变量。
 * - 严格 CSP（default-src 'none'；style/script 走 nonce），不使用 innerHTML 渲染用户数据。
 * - 输入内容在宿主 postMessage 时按“是否正在编辑”决定是否覆盖，避免用户打字被状态刷新打断；
 *   初始值经脚本以 JSON 字面量注入，避免 textarea 起始标签后的换行被 HTML 解析器吞掉。
 */

import { randomBytes } from 'crypto';
import * as vscode from 'vscode';

export type LanguageChoice =
  | 'auto'
  | 'cpp11'
  | 'cpp17'
  | 'cpp20'
  | 'cpp23'
  | 'c11'
  | 'c17'
  | 'python';

export interface InputViewState {
  filePath: string | null;
  displayPath: string;
  input: string;
  language: LanguageChoice;
  status: string;
  running: boolean;
  supported: boolean;
  /** Windows 上的栈大小（MB）；0 表示沿用编译器默认值。 */
  stackSizeMB: number;
  /** `stdinBox.args.cpp` 的空格分隔原始字符串，供输入框回显。 */
  extraCppArgs: string;
}

export interface InputViewDelegate {
  getState(): Promise<InputViewState>;
  saveInput(text: string): Promise<void>;
  setLanguage(language: LanguageChoice): Promise<void>;
  /** 面板内直接改栈大小（MB）；0 表示恢复默认。 */
  setStackSize(sizeMB: number): Promise<void>;
  /** 面板内直接改额外编译参数（空格分隔的原始字符串）。 */
  setExtraArgs(raw: string): Promise<void>;
  run(): Promise<void>;
  debug(): Promise<void>;
  clearInput(): Promise<void>;
  openSettings(): Promise<void>;
  openFile(): Promise<void>;
}

interface LanguageOption {
  readonly value: LanguageChoice;
  readonly label: string;
}

const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { value: 'auto', label: '自动检测' },
  { value: 'cpp11', label: 'C++11' },
  { value: 'cpp17', label: 'C++17' },
  { value: 'cpp20', label: 'C++20' },
  { value: 'cpp23', label: 'C++23' },
  { value: 'c11', label: 'C11' },
  { value: 'c17', label: 'C17' },
  { value: 'python', label: 'Python' },
];

const LANGUAGE_VALUES: readonly string[] = LANGUAGE_OPTIONS.map((option) => option.value);

interface StackOption {
  readonly value: number;
  readonly label: string;
}

/** 栈大小预设：0 = 编译器默认（Windows 通常 1MB）。 */
const STACK_OPTIONS: readonly StackOption[] = [
  { value: 0, label: '默认' },
  { value: 16, label: '16 MB' },
  { value: 64, label: '64 MB' },
  { value: 256, label: '256 MB' },
];

const STACK_VALUES: readonly number[] = STACK_OPTIONS.map((option) => option.value);

/** 与 package.json 的 maximum 保持一致：超出范围的值直接忽略，避免写入非法配置。 */
const MAX_STACK_SIZE_MB = 512;

function normalizeStackSize(value: unknown): number {
  const size = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(size) || size < 0 || size > MAX_STACK_SIZE_MB) {
    return 0;
  }
  return Math.floor(size);
}

function isStackChoice(value: unknown): value is number {
  return typeof value === 'number' && STACK_VALUES.indexOf(value) >= 0;
}

/** 无可用源文件时的兜底提示（宿主没有给 status 时使用）。 */
const UNSUPPORTED_HINT = '当前文件不是可运行的源文件（.c / .cpp / .py），打开一个源文件后即可编辑输入。';

function isLanguageChoice(value: unknown): value is LanguageChoice {
  return typeof value === 'string' && LANGUAGE_VALUES.indexOf(value) >= 0;
}

/** HTML 文本与属性值转义（含引号），用于把宿主文本安全注入模板。 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 把任意文本转成可安全嵌进内联脚本的 JS 字符串字面量（含 `</script>` 与行分隔符防护）。 */
function toScriptLiteral(value: string): string {
  const json = JSON.stringify(value);
  return (typeof json === 'string' ? json : '""')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function countLines(value: string): number {
  if (value.length === 0) {
    return 0;
  }
  let lines = 1;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) {
      lines += 1;
    }
  }
  return lines;
}

export class InputViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  /** 与 package.json 中 views 的 id 保持一致，便于主程序注册。 */
  public static readonly viewType = 'stdinBox.inputView';

  private view: vscode.WebviewView | undefined;
  private state: InputViewState | undefined;
  private disposables: vscode.Disposable[] = [];
  private loading: Promise<InputViewState | undefined> | undefined;
  private disposed = false;

  public constructor(private readonly delegate: InputViewDelegate) {}

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext<unknown>,
    _token: vscode.CancellationToken
  ): void {
    this.releaseView();

    this.disposed = false;
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.buildHtml();

    this.disposables.push(
      webviewView.webview.onDidReceiveMessage((message: unknown) => {
        void this.handleMessage(message);
      }),
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          void this.refresh();
        }
      }),
      webviewView.onDidDispose(() => {
        this.releaseView();
      })
    );

    void this.refresh();
  }

  /** 重新拉取状态并推给 webview（不重建 HTML，保留焦点与光标）。 */
  public async refresh(): Promise<void> {
    const state = await this.loadState();
    if (!state) {
      return;
    }
    this.postState(state);
  }

  public reveal(): void {
    this.view?.show(true);
  }

  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.releaseView();
    this.state = undefined;
  }

  private releaseView(): void {
    for (const disposable of this.disposables) {
      try {
        disposable.dispose();
      } catch {
        // 忽略重复释放
      }
    }
    this.disposables = [];
    this.view = undefined;
  }

  private loadState(): Promise<InputViewState | undefined> {
    const pending = this.loading;
    if (pending) {
      return pending;
    }
    const task = this.fetchState();
    this.loading = task;
    const clear = (): void => {
      if (this.loading === task) {
        this.loading = undefined;
      }
    };
    void task.then(clear, clear);
    return task;
  }

  private async fetchState(): Promise<InputViewState | undefined> {
    try {
      const state = await this.delegate.getState();
      this.state = state;
      return state;
    } catch {
      // 错误提示由主程序负责，这里保留上一次状态
      return this.state;
    }
  }

  private postState(state: InputViewState): void {
    const view = this.view;
    if (!view || this.disposed) {
      return;
    }
    void view.webview.postMessage({ type: 'state', state }).then(undefined, () => undefined);
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const message = raw as { type?: string; text?: unknown; language?: unknown; sizeMB?: unknown; raw?: unknown };
    switch (message.type) {
      case 'ready':
        await this.refresh();
        return;
      case 'input': {
        const text = message.text;
        if (typeof text === 'string') {
          await this.invoke(() => this.delegate.saveInput(text));
        }
        return;
      }
      case 'language': {
        const language = message.language;
        if (isLanguageChoice(language)) {
          await this.invoke(() => this.delegate.setLanguage(language));
          await this.refresh();
        }
        return;
      }
      case 'stackSize': {
        const sizeMB = typeof message.sizeMB === 'number' ? message.sizeMB : Number.NaN;
        if (isStackChoice(sizeMB)) {
          await this.invoke(() => this.delegate.setStackSize(sizeMB));
          await this.refresh();
        }
        return;
      }
      case 'extraArgs': {
        const rawArgs = message.raw;
        if (typeof rawArgs === 'string') {
          await this.invoke(() => this.delegate.setExtraArgs(rawArgs));
          await this.refresh();
        }
        return;
      }
      case 'run':
        await this.invoke(() => this.delegate.run());
        await this.refresh();
        return;
      case 'debug':
        await this.invoke(() => this.delegate.debug());
        await this.refresh();
        return;
      case 'clear':
        await this.invoke(() => this.delegate.clearInput());
        await this.refresh();
        return;
      case 'settings':
        await this.invoke(() => this.delegate.openSettings());
        return;
      case 'openFile':
        await this.invoke(() => this.delegate.openFile());
        await this.refresh();
        return;
      default:
        return;
    }
  }

  /** delegate Promise 的错误保护：主程序会自行提示错误，这里只保证不会冒泡成未处理拒绝。 */
  private async invoke(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch {
      // 交由主程序提示
    }
  }

  private buildHtml(): string {
    const nonce = randomBytes(16).toString('hex');
    const state = this.state;

    const supported = state ? state.supported !== false : true;
    const running = state ? state.running === true : false;
    const inputValue = state && typeof state.input === 'string' ? state.input : '';
    const rawStatusText = state && typeof state.status === 'string' ? state.status : '';
    const statusText = rawStatusText.length > 0 ? rawStatusText : supported ? '' : UNSUPPORTED_HINT;
    const language = state && isLanguageChoice(state.language) ? state.language : 'auto';
    const filePath = state && typeof state.filePath === 'string' ? state.filePath : null;
    const hasFile = typeof filePath === 'string' && filePath.length > 0;
    const rawDisplayPath = state && typeof state.displayPath === 'string' ? state.displayPath : '';
    const displayPath =
      rawDisplayPath.trim().length > 0 ? rawDisplayPath : state ? '未选择文件' : '正在加载…';
    const pathTitle = hasFile && filePath ? filePath : '尚未打开可运行的源文件';

    const disabledAttribute = supported ? '' : ' disabled';
    const options = LANGUAGE_OPTIONS.map((option) => {
      const selected = option.value === language ? ' selected' : '';
      return `<option value="${escapeHtml(option.value)}"${selected}>${escapeHtml(option.label)}</option>`;
    }).join('');

    const stackSizeMB = state ? normalizeStackSize(state.stackSizeMB) : 0;
    // 配置里可能是任意 MB 值（例如手写 settings.json 的 32），不在预设里时补一个临时选项回显。
    const stackChoices: readonly StackOption[] =
      stackSizeMB > 0 && STACK_VALUES.indexOf(stackSizeMB) < 0
        ? [...STACK_OPTIONS, { value: stackSizeMB, label: `${stackSizeMB} MB` }]
        : STACK_OPTIONS;
    const stackOptions = stackChoices
      .map((option) => {
        const selected = option.value === stackSizeMB ? ' selected' : '';
        return `<option value="${escapeHtml(String(option.value))}"${selected}>${escapeHtml(option.label)}</option>`;
      })
      .join('');
    const extraCppArgs = state && typeof state.extraCppArgs === 'string' ? state.extraCppArgs : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>输入</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      padding: 8px 10px 6px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      overflow: hidden;
      font-family: var(--vscode-font-family, "Segoe UI", "Microsoft YaHei", sans-serif);
      font-size: var(--vscode-font-size, 13px);
      line-height: 1.4;
      color: var(--vscode-sideBar-foreground, var(--vscode-foreground, #cccccc));
      background-color: var(--vscode-sideBar-background, var(--vscode-editor-background, #1e1e1e));
    }

    /* ---------- header ---------- */
    .header { flex: 0 0 auto; display: flex; flex-direction: column; gap: 2px; }
    .header-row { display: flex; align-items: center; gap: 6px; }
    .header-title {
      flex: 1 1 auto;
      min-width: 0;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-weight: 600;
      color: var(--vscode-sideBarTitle-foreground, var(--vscode-foreground, #cccccc));
    }
    .header-title svg { flex: 0 0 auto; opacity: 0.75; }
    .header-actions { flex: 0 0 auto; display: inline-flex; gap: 2px; }
    .path {
      font-size: 11.5px;
      padding: 1px 2px;
      border-radius: 3px;
      color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75));
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      user-select: text;
    }
    .path.empty { font-style: italic; }

    .busy-dot {
      display: none;
      flex: 0 0 auto;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background-color: var(--vscode-charts-blue, #3794ff);
    }
    body[data-busy="true"] .busy-dot { display: inline-block; animation: dsh-pulse 1s ease-in-out infinite; }
    @keyframes dsh-pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }

    /* ---------- toolbar ---------- */
    .toolbar { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
    .toolbar-spacer { flex: 1 1 auto; }
    .select-wrap { display: inline-flex; align-items: center; gap: 4px; flex: 1 1 108px; min-width: 96px; }
    .select-label { flex: 0 0 auto; font-size: 11.5px; color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75)); }

    select {
      flex: 1 1 auto;
      min-width: 0;
      height: 24px;
      padding: 0 4px;
      font: inherit;
      font-size: 12px;
      border-radius: 4px;
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground, #cccccc));
      background-color: var(--vscode-dropdown-background, var(--vscode-input-background, #3c3c3c));
      border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, rgba(128, 128, 128, 0.35)));
    }
    select:focus, select:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
    select:disabled { opacity: 0.55; cursor: not-allowed; }

    button {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      font: inherit;
      font-size: 12px;
      line-height: 18px;
      padding: 2px 8px;
      border-radius: 4px;
      white-space: nowrap;
      cursor: pointer;
      color: var(--vscode-button-secondaryForeground, var(--vscode-foreground, #cccccc));
      background-color: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.18));
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
    }
    button:hover:not(:disabled) { background-color: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.28)); }
    button:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: 1px; }
    button:disabled { opacity: 0.45; cursor: default; }
    button svg { flex: 0 0 auto; }

    button.primary {
      color: var(--vscode-button-foreground, #ffffff);
      background-color: var(--vscode-button-background, #0e639c);
      border-color: transparent;
    }
    button.primary:hover:not(:disabled) { background-color: var(--vscode-button-hoverBackground, #1177bb); }

    button.icon-button {
      width: 24px;
      height: 24px;
      padding: 0;
      color: var(--vscode-icon-foreground, var(--vscode-foreground, #cccccc));
      background-color: transparent;
      border-color: transparent;
    }
    button.icon-button:hover:not(:disabled) { background-color: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2)); }

    button.link-button {
      padding: 1px 5px;
      font-size: 11px;
      color: var(--vscode-textLink-foreground, #3794ff);
      background-color: transparent;
      border-color: transparent;
    }
    button.link-button:hover:not(:disabled) { background-color: var(--vscode-toolbar-hoverBackground, rgba(128, 128, 128, 0.2)); }
    button.link-button.armed { color: var(--vscode-inputValidation-warningForeground, #cca700); border-color: currentColor; }

    /* ---------- editor ---------- */
    #input {
      flex: 1 1 auto;
      width: 100%;
      min-height: 96px;
      margin: 0;
      padding: 6px 8px;
      resize: none;
      overflow: auto;
      tab-size: 4;
      font-family: var(--vscode-editor-font-family, "Consolas", "Courier New", monospace);
      font-size: var(--vscode-editor-font-size, 13px);
      line-height: 1.5;
      color: var(--vscode-input-foreground, var(--vscode-editor-foreground, #cccccc));
      background-color: var(--vscode-input-background, var(--vscode-editor-background, #1e1e1e));
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.35)));
      border-radius: 4px;
    }
    #input:focus, #input:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
    #input:disabled { opacity: 0.6; cursor: not-allowed; }
    #input::placeholder { color: var(--vscode-input-placeholderForeground, rgba(204, 204, 204, 0.6)); }

    /* ---------- compile options ---------- */
    .compile {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75));
    }
    .compile-label {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11.5px;
      color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75));
    }
    .compile-label svg { flex: 0 0 auto; opacity: 0.75; }
    .compile .select-wrap { flex: 0 0 auto; min-width: 0; }
    .compile select { flex: 0 0 auto; width: auto; min-width: 74px; height: 22px; }
    .compile input[type="text"] {
      flex: 1 1 96px;
      min-width: 72px;
      height: 22px;
      padding: 0 5px;
      font: inherit;
      font-family: var(--vscode-editor-font-family, "Consolas", "Courier New", monospace);
      font-size: 11.5px;
      border-radius: 4px;
      color: var(--vscode-input-foreground, var(--vscode-editor-foreground, #cccccc));
      background-color: var(--vscode-input-background, var(--vscode-editor-background, #1e1e1e));
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border, rgba(128, 128, 128, 0.35)));
    }
    .compile input[type="text"]:focus,
    .compile input[type="text"]:focus-visible { outline: 1px solid var(--vscode-focusBorder, #007fd4); outline-offset: -1px; }
    .compile input[type="text"]:disabled { opacity: 0.55; cursor: not-allowed; }
    .compile input[type="text"]::placeholder { color: var(--vscode-input-placeholderForeground, rgba(204, 204, 204, 0.6)); }

    /* ---------- footer ---------- */
    .status {
      flex: 0 0 auto;
      min-height: 16px;
      font-size: 11.5px;
      overflow-wrap: anywhere;
      color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75));
    }
    .status[hidden] { display: none; }
    .footer { flex: 0 0 auto; display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75)); }
    .footer .spacer { flex: 1 1 auto; }
    .hint { flex: 0 0 auto; font-size: 11px; color: var(--vscode-descriptionForeground, rgba(204, 204, 204, 0.75)); }
    .hint kbd {
      font-family: inherit;
      font-size: 10.5px;
      padding: 0 3px;
      border: 1px solid currentColor;
      border-radius: 3px;
      opacity: 0.9;
    }
  </style>
</head>
<body data-busy="${running ? 'true' : 'false'}" data-file-path="${escapeHtml(hasFile && filePath ? filePath : '')}">
  <header class="header">
    <div class="header-row">
      <span class="header-title">
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round">
          <path d="M4 1.75h4.6L12.25 5.4v8.85H4z" />
          <path d="M8.6 1.75V5.4h3.65" />
        </svg>
        <span>输入</span>
        <span class="busy-dot" aria-hidden="true"></span>
      </span>
      <span class="header-actions">
        <button id="open" type="button" class="icon-button" title="打开或切换源文件" aria-label="打开源文件">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round">
            <path d="M1.75 3.5h4l1.5 1.75h7v7.25H1.75z" />
          </svg>
        </button>
        <button id="settings" type="button" class="icon-button" title="打开扩展设置" aria-label="打开设置">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round">
            <circle cx="8" cy="8" r="2.1" />
            <path d="M8 1.9v1.5M8 12.6v1.5M1.9 8h1.5M12.6 8h1.5M3.7 3.7l1.1 1.1M11.2 11.2l1.1 1.1M12.3 3.7l-1.1 1.1M4.8 11.2l-1.1 1.1" />
          </svg>
        </button>
      </span>
    </div>
    <div id="path" class="path${hasFile ? '' : ' empty'}" title="${escapeHtml(pathTitle)}">${escapeHtml(displayPath)}</div>
  </header>

  <div class="toolbar">
    <span class="select-wrap">
      <label class="select-label" for="language">语言</label>
      <select id="language" title="选择语言与标准（自动检测跟随当前文件）" aria-label="语言与标准"${disabledAttribute}>${options}</select>
    </span>
    <span class="toolbar-spacer"></span>
    <button id="run" type="button" class="primary" title="运行 (Ctrl+Enter)" aria-label="运行程序"${disabledAttribute}>
      <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true" focusable="false" fill="currentColor">
        <path d="M4.5 2.4 12.6 8l-8.1 5.6z" />
      </svg>
      <span>运行</span>
    </button>
    <button id="debug" type="button" title="断点调试 (Ctrl+Shift+Enter)" aria-label="调试程序"${disabledAttribute}>
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false" fill="currentColor">
        <path d="M8 3.1a2.4 2.4 0 0 1 2.4 2.4v.3l1.7-1 .5.9-2.2 1.3V8.6h2.5v1h-2.5v1l2.2 1.3-.5.9-1.8-1a2.5 2.5 0 0 1-4.6 0l-1.8 1-.5-.9 2.2-1.3v-1H2.1v-1h2.5V7l-2.2-1.3.5-.9 1.7 1V5.5A2.4 2.4 0 0 1 8 3.1z" />
      </svg>
      <span>调试</span>
    </button>
  </div>

  <textarea
    id="input"
    spellcheck="false"
    autocomplete="off"
    autocapitalize="off"
    autocorrect="off"
    wrap="soft"
    aria-label="程序标准输入"
    title="标准输入内容，按 Ctrl+Enter 运行"
    placeholder="在这里粘贴或输入标准输入数据…"${disabledAttribute}></textarea>

  <div class="compile" role="group" aria-label="编译选项">
    <span class="compile-label">
      <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2 4.5h12M2 11.5h12" />
        <circle cx="6" cy="4.5" r="1.6" />
        <circle cx="10.5" cy="11.5" r="1.6" />
      </svg>
      <span>编译</span>
    </span>
    <span class="select-wrap">
      <label class="select-label" for="stack">栈</label>
      <select id="stack" title="Windows 上把程序栈设为指定大小（-Wl,--stack）；深递归建议 64 MB" aria-label="栈大小"${disabledAttribute}>${stackOptions}</select>
    </span>
    <input
      id="extra-args"
      type="text"
      spellcheck="false"
      autocomplete="off"
      autocapitalize="off"
      autocorrect="off"
      aria-label="额外编译参数"
      title="额外编译参数，按空格分词后追加（回车或失焦时保存），例如 -O2 -Wextra"
      placeholder="如 -O2 -Wextra"
      value="${escapeHtml(extraCppArgs)}"${disabledAttribute} />
  </div>

  <div id="status" class="status" role="status" aria-live="polite"${statusText.length > 0 ? '' : ' hidden'}>${escapeHtml(statusText)}</div>

  <div class="footer">
    <span id="counts">${countLines(inputValue)} 行 · ${inputValue.length} 字符</span>
    <span class="spacer"></span>
    <button id="clear" type="button" class="link-button" title="清空输入（需再次点击确认）" aria-label="清空输入"${disabledAttribute}>
      <span id="clear-label">清空</span>
    </button>
  </div>

  <div class="hint"><kbd>Ctrl</kbd>+<kbd>Enter</kbd> 运行 · <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd> 调试</div>

  <script nonce="${nonce}">
    (function () {
      'use strict';

      var vscode = acquireVsCodeApi();
      var body = document.body;
      var textarea = document.getElementById('input');
      var select = document.getElementById('language');
      var stackSelect = document.getElementById('stack');
      var extraArgsInput = document.getElementById('extra-args');
      var runButton = document.getElementById('run');
      var debugButton = document.getElementById('debug');
      var clearButton = document.getElementById('clear');
      var clearLabel = document.getElementById('clear-label');
      var openButton = document.getElementById('open');
      var settingsButton = document.getElementById('settings');
      var pathElement = document.getElementById('path');
      var statusElement = document.getElementById('status');
      var countsElement = document.getElementById('counts');

      // 初始值经脚本注入，避免 textarea 起始标签后的换行被 HTML 解析器吞掉而丢失用户的首个空行
      var INITIAL_INPUT = ${toScriptLiteral(inputValue)};
      var INITIAL_EXTRA_ARGS = ${toScriptLiteral(extraCppArgs)};

      function normalizeNewlines(value) {
        return value.replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');
      }

      textarea.value = normalizeNewlines(INITIAL_INPUT);
      extraArgsInput.value = INITIAL_EXTRA_ARGS;

      var supported = !textarea.disabled;
      var running = body.dataset.busy === 'true';
      var pending = false;
      var dirty = false;
      var suppressExternalInput = false;
      var lastExternalInput = textarea.value;
      var lastFilePath = body.dataset.filePath ? body.dataset.filePath : null;
      var clearTimer = 0;
      var pendingTimer = 0;

      function post(type, payload) {
        var message = { type: type };
        if (payload) {
          Object.keys(payload).forEach(function (key) {
            message[key] = payload[key];
          });
        }
        vscode.postMessage(message);
      }

      function countLines(value) {
        if (!value) {
          return 0;
        }
        var lines = 1;
        for (var index = 0; index < value.length; index += 1) {
          if (value.charCodeAt(index) === 10) {
            lines += 1;
          }
        }
        return lines;
      }

      function updateCounts() {
        var value = textarea.value;
        countsElement.textContent = countLines(value) + ' 行 · ' + value.length + ' 字符';
      }

      function updateControls() {
        var busy = running || pending;
        body.dataset.busy = busy ? 'true' : 'false';
        textarea.disabled = !supported;
        select.disabled = !supported;
        stackSelect.disabled = !supported;
        extraArgsInput.disabled = !supported;
        runButton.disabled = !supported || busy;
        debugButton.disabled = !supported || busy;
        clearButton.disabled = !supported || pending;
        runButton.setAttribute('aria-busy', busy ? 'true' : 'false');
        debugButton.setAttribute('aria-busy', busy ? 'true' : 'false');
      }

      function applyInput(incoming, force) {
        var normalizedIncoming = normalizeNewlines(incoming);
        if (force) {
          suppressExternalInput = false;
          textarea.value = normalizedIncoming;
          lastExternalInput = normalizedIncoming;
          dirty = false;
          updateCounts();
          return;
        }
        if (suppressExternalInput) {
          if (normalizedIncoming === '') {
            suppressExternalInput = false;
            lastExternalInput = '';
            dirty = false;
          }
          return;
        }
        var focused = document.activeElement === textarea;
        if (normalizedIncoming === lastExternalInput) {
          return;
        }
        if (normalizedIncoming === normalizeNewlines(textarea.value)) {
          // 宿主回显了用户刚输入的内容，同步基准但不动光标
          lastExternalInput = normalizedIncoming;
          dirty = false;
          return;
        }
        if (focused || dirty) {
          // 用户正在编辑，不用外部状态覆盖
          return;
        }
        textarea.value = normalizedIncoming;
        lastExternalInput = normalizedIncoming;
        dirty = false;
        updateCounts();
      }

      function applyStack(value) {
        var size = typeof value === 'number' && isFinite(value) && value > 0 ? Math.floor(value) : 0;
        var known = false;
        for (var index = 0; index < stackSelect.options.length; index += 1) {
          if (Number(stackSelect.options[index].value) === size) {
            known = true;
            break;
          }
        }
        if (!known) {
          // 手写 settings.json 里的非预设值（例如 32）：补一个临时选项用于回显
          var option = document.createElement('option');
          option.value = String(size);
          option.textContent = size + ' MB';
          stackSelect.appendChild(option);
        }
        stackSelect.value = String(size);
      }

      function applyExtraArgs(raw) {
        var value = typeof raw === 'string' ? raw : '';
        if (document.activeElement === extraArgsInput) {
          // 用户正在编辑编译参数，不用外部状态覆盖；失焦时 change 会提交并回读
          return;
        }
        if (extraArgsInput.value !== value) {
          extraArgsInput.value = value;
        }
      }

      function applyState(state) {
        if (!state || typeof state !== 'object') {
          return;
        }
        supported = state.supported !== false;
        running = state.running === true;
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          pendingTimer = 0;
        }
        pending = false;

        var filePath = typeof state.filePath === 'string' && state.filePath.length > 0 ? state.filePath : null;
        var fileChanged = filePath !== lastFilePath;
        lastFilePath = filePath;

        var displayPath = typeof state.displayPath === 'string' && state.displayPath.length > 0
          ? state.displayPath
          : '未选择文件';
        pathElement.textContent = displayPath;
        pathElement.title = filePath ? filePath : '尚未打开可运行的源文件';
        if (filePath) {
          pathElement.classList.remove('empty');
        } else {
          pathElement.classList.add('empty');
        }

        if (typeof state.language === 'string' && select.value !== state.language) {
          select.value = state.language;
          if (select.value !== state.language) {
            select.value = 'auto';
          }
        }

        applyInput(typeof state.input === 'string' ? state.input : '', fileChanged);
        applyStack(state.stackSizeMB);
        applyExtraArgs(state.extraCppArgs);

        var statusText = typeof state.status === 'string' ? state.status : '';
        if (statusText.length === 0 && !supported) {
          statusText = ${toScriptLiteral(UNSUPPORTED_HINT)};
        }
        statusElement.textContent = statusText;
        statusElement.hidden = statusText.length === 0;

        updateCounts();
        updateControls();
      }

      function requestAction(type) {
        if (!supported || running || pending) {
          return;
        }
        pending = true;
        updateControls();
        post(type);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
        }
        pendingTimer = window.setTimeout(function () {
          pendingTimer = 0;
          pending = false;
          updateControls();
        }, 4000);
      }

      function disarmClear() {
        if (clearTimer) {
          clearTimeout(clearTimer);
          clearTimer = 0;
        }
        clearButton.classList.remove('armed');
        clearButton.title = '清空输入（需再次点击确认）';
        clearButton.setAttribute('aria-label', '清空输入');
        clearLabel.textContent = '清空';
      }

      function clearInput() {
        textarea.value = '';
        lastExternalInput = '';
        dirty = false;
        suppressExternalInput = true;
        updateCounts();
        post('clear');
      }

      textarea.addEventListener('blur', function () {
        // 失焦后允许宿主状态重新接管（例如清空、切换文件后的规范化内容）
        if (dirty) {
          dirty = false;
          lastExternalInput = normalizeNewlines(textarea.value);
        }
      });

      textarea.addEventListener('input', function () {
        dirty = true;
        // 用户重新输入后不再需要“清空”的抑制，让宿主状态恢复正常同步
        suppressExternalInput = false;
        updateCounts();
        post('input', { text: textarea.value });
      });

      select.addEventListener('change', function () {
        post('language', { language: select.value });
      });

      stackSelect.addEventListener('change', function () {
        var sizeMB = Number(stackSelect.value);
        if (!isFinite(sizeMB) || sizeMB < 0) {
          return;
        }
        post('stackSize', { sizeMB: Math.floor(sizeMB) });
      });

      // change 只在回车或失焦时触发，避免每敲一个字符就写一次配置
      extraArgsInput.addEventListener('change', function () {
        post('extraArgs', { raw: extraArgsInput.value });
      });

      extraArgsInput.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter') {
          return;
        }
        // 回车直接提交，并阻止冒泡到 Ctrl+Enter 的运行快捷键处理
        event.preventDefault();
        event.stopPropagation();
        post('extraArgs', { raw: extraArgsInput.value });
        extraArgsInput.blur();
      });

      runButton.addEventListener('click', function () {
        requestAction('run');
      });

      debugButton.addEventListener('click', function () {
        requestAction('debug');
      });

      clearButton.addEventListener('click', function () {
        if (!supported) {
          return;
        }
        if (!clearTimer) {
          clearTimer = window.setTimeout(disarmClear, 3000);
          clearButton.classList.add('armed');
          clearButton.title = '再次点击以确认清空';
          clearButton.setAttribute('aria-label', '再次点击确认清空输入');
          clearLabel.textContent = '确认清空';
          return;
        }
        disarmClear();
        clearInput();
      });

      openButton.addEventListener('click', function () {
        post('openFile');
      });

      settingsButton.addEventListener('click', function () {
        post('settings');
      });

      window.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.altKey) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        requestAction(event.shiftKey ? 'debug' : 'run');
      });

      window.addEventListener('message', function (event) {
        var message = event.data;
        if (!message || typeof message !== 'object') {
          return;
        }
        if (message.type === 'state') {
          applyState(message.state);
        }
      });

      updateCounts();
      updateControls();
      post('ready');
    })();
  </script>
</body>
</html>`;
  }
}
