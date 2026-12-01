/**
 * 扩展入口：把「按文件持久化状态 → 运行/调试服务 → 侧边栏输入面板 → CodeLens」串起来。
 *
 * 设计要点：
 * - 绑定状态（boundDocument / boundUri）只由活动编辑器与文件重命名驱动：
 *   支持文件（file 协议 + c/cpp/python）更新绑定，不支持的文本编辑器清空绑定，
 *   `undefined`（终端、面板、命令面板获得焦点）保持上一次绑定，避免题目输入被误清空。
 * - 输入面板的输入先落在内存 overrides，再由 250ms 防抖写入 {@link FileStateStore}；
 *   切换文件时先 flush 上一个待写内容，因此 getState 的 override 优先不会回写旧文本。
 * - 运行/调试前必须 flushPending，保证 webview 里刚敲的输入已进入 store 再编译。
 * - 运行与调试共用同一个 operation Promise 互斥，编译期间重复触发只提示不排队。
 * - 所有命令都经过 dispatch 的 try/catch：异常写入 OutputChannel 并弹错误提示，不静默吞掉。
 */

import * as path from 'node:path';
import * as vscode from 'vscode';

import { createCodeLensProvider } from './codeLens';
import type { LanguageChoice } from './core/fileState';
import { canonicalFilePath, FileStateStore } from './core/fileState';
import { displayLanguage, resolveLanguage, supportsLanguageId } from './core/language';
import { DebugService } from './debug/DebugService';
import { RunnerService } from './runner/RunnerService';
import type { InputViewDelegate, InputViewState } from './ui/InputViewProvider';
import { InputViewProvider } from './ui/InputViewProvider';

const OUTPUT_CHANNEL_NAME = 'CP Runner';
const SETTINGS_QUERY = '@ext:lengdongluofeiyu.cp-input-runner';
const SAVE_DEBOUNCE_MS = 250;
const UNSUPPORTED_DISPLAY_PATH = '打开 C、C++ 或 Python 文件开始';
const BUSY_MESSAGE = 'CP Runner：正在编译或启动上一个任务，请稍候再试。';
const NO_DOCUMENT_MESSAGE = 'CP Runner：请先打开一个 C、C++ 或 Python 文件。';
const UNSUPPORTED_MESSAGE = 'CP Runner：当前文件不是可运行的源文件（.c / .cpp / .py）。';
const SAVE_FIRST_MESSAGE = 'CP Runner：请先保存文件再运行（cpRunner.run.saveBeforeRun 已关闭）。';
const SAVE_FAILED_MESSAGE = 'CP Runner：保存文件失败，已取消。';
const CLEAR_CONFIRM = '清空';
/** 与 package.json 中 cpRunner.run.stackSizeMB 的 maximum 保持一致。 */
const MAX_STACK_SIZE_MB = 512;
const STACK_SETTING_KEY = 'run.stackSizeMB';
const CPP_ARGS_SETTING_KEY = 'args.cpp';

/** CodeLens 与命令注册共用的语言范围（与 package.json 的 when 条件保持一致）。 */
const SUPPORTED_LANGUAGE_SELECTORS: vscode.DocumentFilter[] = [
  { language: 'c', scheme: 'file' },
  { language: 'cpp', scheme: 'file' },
  { language: 'python', scheme: 'file' },
];

type CommandId = 'run' | 'debug' | 'clear' | 'settings' | 'showInput' | 'reveal';

/** 一次待落盘的输入写入（防抖队列里最多一个）。 */
interface PendingInput {
  path: string;
  text: string;
}

/** 活动编辑器是否可作为运行目标：只接受 file 协议 + c/cpp/python 语言模式。 */
function isSupportedDocument(document: vscode.TextDocument): boolean {
  if (document.uri.scheme !== 'file') {
    return false;
  }
  const languageId = document.languageId.toLowerCase();
  return supportsLanguageId(languageId) || languageId === 'c++';
}

/** 路径等价比较：走 store 的规范化规则（win32 忽略大小写与斜杠方向）。 */
function sameFile(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  try {
    return canonicalFilePath(left) === canonicalFilePath(right);
  } catch {
    return false;
  }
}

function errorText(value: unknown): string {
  if (value instanceof Error) {
    return value.stack ?? value.message;
  }
  return String(value);
}

class CpRunnerExtension implements InputViewDelegate {
  private readonly store: FileStateStore;
  private readonly output: vscode.OutputChannel;
  private readonly runner: RunnerService;
  private readonly debugService: DebugService;
  private readonly provider: InputViewProvider;

  /** 当前绑定的文档与 URI；两者同时为空表示没有可运行目标。 */
  private boundDocument: vscode.TextDocument | undefined;
  private boundUri: vscode.Uri | undefined;

  /** 最近一次操作的状态文本；为空时 getState 回退到「输入已自动保存」提示。 */
  private status: string | undefined;

  /** webview 尚未落盘的最新输入，按文件路径索引，getState 优先使用。 */
  private readonly overrides = new Map<string, string>();
  private pending: PendingInput | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** 运行/调试互斥用的操作 Promise。 */
  private operation: Promise<void> | undefined;
  private disposed = false;

  public constructor(private readonly context: vscode.ExtensionContext) {
    this.store = new FileStateStore(context.workspaceState);
    this.output = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
    this.runner = new RunnerService(
      context,
      this.output,
      String(context.extension.packageJSON.version ?? '')
    );
    this.debugService = new DebugService(this.output);
    this.provider = new InputViewProvider(this);
    // getState 可能早于首个 onDidChangeActiveTextEditor 到达，构造时先同步一次绑定。
    this.syncFromActiveEditor(vscode.window.activeTextEditor);
  }

  /** 注册所有 VS Code 资源；调用方负责把 activate 的 context 交给它。 */
  public register(): void {
    const disposables: vscode.Disposable[] = [
      this.output,
      this.provider,
      vscode.window.registerWebviewViewProvider(InputViewProvider.viewType, this.provider, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.languages.registerCodeLensProvider(SUPPORTED_LANGUAGE_SELECTORS, createCodeLensProvider()),
      vscode.window.onDidChangeActiveTextEditor((editor) => this.onActiveEditorChanged(editor)),
      vscode.workspace.onDidRenameFiles((event) => this.onFilesRenamed(event)),
      vscode.workspace.onDidSaveTextDocument((document) => this.onDocumentSaved(document)),
      vscode.commands.registerCommand('cpRunner.run', (arg?: unknown) => this.dispatch('run', arg)),
      vscode.commands.registerCommand('cpRunner.debug', (arg?: unknown) => this.dispatch('debug', arg)),
      vscode.commands.registerCommand('cpRunner.clearInput', () => this.dispatch('clear')),
      vscode.commands.registerCommand('cpRunner.openSettings', () => this.dispatch('settings')),
      vscode.commands.registerCommand('cpRunner.showInput', () => this.dispatch('showInput')),
      vscode.commands.registerCommand('cpRunner.revealFile', () => this.dispatch('reveal')),
    ];
    this.context.subscriptions.push(...disposables);
  }

  /** deactivate 时清理防抖定时器与绑定引用；不覆盖 VS Code 自己的 dispose。 */
  public shutdown(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      // 尽力保存最后一次输入：deactivate 不能等待，只发起写入；输出面板可能已释放，故不再上报。
      void this.store.saveInput(pending.path, pending.text).catch(() => undefined);
    }
    this.overrides.clear();
    this.boundDocument = undefined;
    this.boundUri = undefined;
    this.operation = undefined;
    this.status = undefined;
    // 释放运行服务的终端关闭监听器（不会 dispose 用户终端，终端由 VS Code 自行处理）。
    this.runner.dispose();
  }

  // ---------------------------------------------------------------- delegate

  public async getState(): Promise<InputViewState> {
    const uri = this.boundUri;
    const compileSettings = this.readPanelCompileSettings(uri);
    if (!uri) {
      return {
        filePath: null,
        displayPath: UNSUPPORTED_DISPLAY_PATH,
        input: '',
        language: 'auto',
        status: this.status ?? '',
        running: this.isBusy(),
        supported: false,
        stackSizeMB: compileSettings.stackSizeMB,
        extraCppArgs: compileSettings.extraCppArgs,
      };
    }

    const filePath = uri.fsPath;
    const state = this.store.load(filePath);
    const override = this.overrides.get(filePath);
    const language: LanguageChoice = state.language;

    return {
      filePath,
      displayPath: this.displayPathFor(uri),
      input: override !== undefined ? override : state.stdin,
      language,
      status: this.status ?? this.defaultStatus(language, filePath),
      running: this.isBusy(),
      supported: true,
      stackSizeMB: compileSettings.stackSizeMB,
      extraCppArgs: compileSettings.extraCppArgs,
    };
  }

  public async saveInput(text: string): Promise<void> {
    const uri = this.boundUri;
    if (!uri) {
      return;
    }
    const filePath = uri.fsPath;
    this.overrides.set(filePath, text);

    // 快速切换文件：先把上一个文件的输入交给写入队列，避免它的最新内容丢失。
    // 这里不 await：否则 await 期间到达的新输入可能被本次的旧文本覆盖（后写先赢）。
    const previous = this.pending;
    if (previous && !sameFile(previous.path, filePath)) {
      this.pending = undefined;
      void this.writeEntry(previous);
    }

    this.pending = { path: filePath, text };
    this.scheduleFlush();
  }

  public async setLanguage(language: LanguageChoice): Promise<void> {
    const uri = this.boundUri;
    if (!uri) {
      void vscode.window.showInformationMessage(NO_DOCUMENT_MESSAGE);
      return;
    }
    await this.flushPending();

    const filePath = uri.fsPath;
    try {
      await this.store.saveLanguage(filePath, language);
      const label = displayLanguage(
        language,
        resolveLanguage(filePath, language, this.boundDocument?.languageId)
      );
      this.status = `语言已设为 ${label}`;
    } catch (error) {
      this.reportHostError('保存语言选择失败', error);
    } finally {
      this.refresh();
    }
  }

  public async run(): Promise<void> {
    await this.handleRun(undefined);
  }

  public async debug(): Promise<void> {
    await this.handleDebug(undefined);
  }

  public async clearInput(): Promise<void> {
    const uri = this.boundUri;
    if (!uri) {
      return;
    }
    const filePath = uri.fsPath;
    // 只取消当前文件的待写内容；其他文件尚未落盘的输入不受影响。
    const pending = this.pending;
    if (pending && sameFile(pending.path, filePath)) {
      this.cancelPending();
    }
    this.overrides.delete(filePath);
    try {
      await this.store.clearInput(filePath);
      this.status = '输入已清空';
    } catch (error) {
      this.reportHostError('清空输入失败', error);
    } finally {
      this.refresh();
    }
  }

  public async openSettings(): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.openSettings', SETTINGS_QUERY);
  }

  /**
   * 面板内直接改栈大小（不跳转设置页）。
   *
   * 写入 `cpRunner.run.stackSizeMB`；没有工作区时 `ConfigurationTarget.Workspace` 会失败，
   * 这里回退到全局（用户）设置，保证单文件打开也能改。
   */
  public async setStackSize(sizeMB: number): Promise<void> {
    const size = Number.isFinite(sizeMB) ? Math.floor(sizeMB) : 0;
    if (size < 0 || size > MAX_STACK_SIZE_MB) {
      this.reportHostError(`栈大小 ${sizeMB} 超出允许范围（0–${MAX_STACK_SIZE_MB} MB）`, new Error('out of range'));
      return;
    }
    const written = await this.updateSetting(STACK_SETTING_KEY, size, '保存栈大小失败');
    if (!written) {
      return;
    }
    this.status = size > 0 ? `栈大小已设为 ${size} MB` : '栈大小已恢复默认';
    this.refresh();
  }

  /** 面板内直接改额外编译参数：按空格分词后写入 `cpRunner.args.cpp`。 */
  public async setExtraArgs(raw: string): Promise<void> {
    const args = (typeof raw === 'string' ? raw : '')
      .split(/\s+/)
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    const written = await this.updateSetting(CPP_ARGS_SETTING_KEY, args, '保存额外编译参数失败');
    if (!written) {
      return;
    }
    this.status = args.length > 0 ? `额外参数：${args.join(' ')}` : '额外参数已清空';
    this.refresh();
  }

  public async openFile(): Promise<void> {
    await this.revealBoundFile();
  }

  // ------------------------------------------------------------- 输入落盘

  /** 把待写输入立刻写入 store；不会抛错（失败已上报），可在运行前无条件 await。 */
  public async flushPending(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const pending = this.pending;
    if (!pending) {
      return;
    }
    this.pending = undefined;
    await this.writeEntry(pending);
  }

  /**
   * 单次落盘。
   *
   * FileStateStore 内部按文件串行，因此连续写入的顺序与调用顺序一致；
   * 成功后才丢弃 override，失败时保留，保证面板继续显示用户最新输入。
   */
  private async writeEntry(entry: PendingInput): Promise<void> {
    this.overrides.set(entry.path, entry.text);
    try {
      await this.store.saveInput(entry.path, entry.text);
      if (this.overrides.get(entry.path) === entry.text) {
        this.overrides.delete(entry.path);
      }
    } catch (error) {
      this.overrides.set(entry.path, entry.text);
      this.reportHostError(`保存输入失败（${entry.path}）`, error);
    }
  }

  private scheduleFlush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flushPending();
    }, SAVE_DEBOUNCE_MS);
  }

  private cancelPending(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = undefined;
  }

  // --------------------------------------------------------------- 绑定状态

  private onActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
    if (this.disposed) {
      return;
    }
    this.syncFromActiveEditor(editor);
    this.refresh();
  }

  /**
   * 更新绑定：
   * - 支持文件 → 更新绑定；
   * - 不支持的文本编辑器 → 清空绑定；
   * - undefined（终端/面板获得焦点）→ 保持上一次绑定。
   */
  private syncFromActiveEditor(editor: vscode.TextEditor | undefined): void {
    if (!editor) {
      return;
    }
    const document = editor.document;
    if (isSupportedDocument(document)) {
      this.bind(document);
    } else {
      this.boundDocument = undefined;
      this.boundUri = undefined;
    }
  }

  private bind(document: vscode.TextDocument): void {
    this.boundDocument = document;
    this.boundUri = document.uri;
  }

  private onFilesRenamed(event: vscode.FileRenameEvent): void {
    if (this.disposed) {
      return;
    }
    for (const file of event.files) {
      const oldUri = file.oldUri;
      const newUri = file.newUri;
      if (oldUri.scheme !== 'file' || newUri.scheme !== 'file') {
        continue;
      }
      const oldPath = oldUri.fsPath;
      const newPath = newUri.fsPath;

      void this.store
        .rebind(oldPath, newPath)
        .catch((error: unknown) => this.reportHostError('迁移文件输入状态失败', error));

      this.moveOverride(oldPath, newPath);

      const boundUri = this.boundUri;
      if (boundUri && sameFile(boundUri.fsPath, oldPath)) {
        this.boundUri = newUri;
        // 重命名后旧文档对象会被关闭，优先复用已打开的新文档，否则等下一次活动编辑器事件。
        this.boundDocument = vscode.workspace.textDocuments.find((document) =>
          sameFile(document.uri.fsPath, newPath)
        );
        this.refresh();
      }
    }
  }

  private moveOverride(oldPath: string, newPath: string): void {
    const value = this.overrides.get(oldPath);
    if (value !== undefined) {
      this.overrides.delete(oldPath);
      this.overrides.set(newPath, value);
    }
    const pending = this.pending;
    if (pending && sameFile(pending.path, oldPath)) {
      this.pending = { path: newPath, text: pending.text };
    }
  }

  private onDocumentSaved(document: vscode.TextDocument): void {
    if (this.disposed) {
      return;
    }
    const boundUri = this.boundUri;
    if (isSupportedDocument(document) || (boundUri && sameFile(boundUri.fsPath, document.uri.fsPath))) {
      this.refresh();
    }
  }

  // --------------------------------------------------------------- 命令分发

  private async dispatch(kind: CommandId, arg?: unknown): Promise<void> {
    try {
      switch (kind) {
        case 'run':
          await this.handleRun(arg);
          return;
        case 'debug':
          await this.handleDebug(arg);
          return;
        case 'clear':
          await this.confirmClearInput();
          return;
        case 'settings':
          await this.openSettings();
          return;
        case 'showInput':
          await this.showInput();
          return;
        case 'reveal':
          await this.revealBoundFile();
          return;
        default:
          return;
      }
    } catch (error) {
      this.reportHostError(`命令 cpRunner.${kind} 执行失败`, error);
    }
  }

  private async handleRun(uriArg: unknown): Promise<void> {
    await this.runExclusive(() => this.performRun(uriArg));
  }

  private async handleDebug(uriArg: unknown): Promise<void> {
    await this.runExclusive(() => this.performDebug(uriArg));
  }

  /**
   * 运行/调试互斥：已有编译或启动在进行时只提示，不排队；
   * 结束后（无论成败）刷新面板，状态文本由具体流程写入。
   */
  private async runExclusive(action: () => Promise<void>): Promise<void> {
    if (this.operation) {
      void vscode.window.showInformationMessage(BUSY_MESSAGE);
      return;
    }
    this.status = undefined;
    // 先占位再启动 action：action 的第一个 await 之前也可能有代码路径读取 isBusy。
    const task = Promise.resolve().then(action);
    this.operation = task;
    try {
      await task;
    } finally {
      if (this.operation === task) {
        this.operation = undefined;
      }
      this.refresh();
    }
  }

  private async performRun(uriArg: unknown): Promise<void> {
    const document = await this.resolveTarget(uriArg);
    if (!document) {
      void vscode.window.showInformationMessage(NO_DOCUMENT_MESSAGE);
      return;
    }
    if (!isSupportedDocument(document)) {
      void vscode.window.showInformationMessage(UNSUPPORTED_MESSAGE);
      return;
    }

    this.bind(document);
    // 先 flush：webview 里刚输入的内容必须先进入 store，再读取 FileState 交给运行服务。
    await this.flushPending();
    if (!(await this.prepareDocument(document))) {
      return;
    }

    const filePath = document.uri.fsPath;
    const state = this.store.load(filePath);
    this.status = '正在编译并启动…';
    this.refresh();

    const succeeded = await this.runner.execute(document, state, this.runner.getWorkspaceRoot(document));
    this.status = succeeded ? '已启动，输出见集成终端' : '运行失败，详见 CP Runner 输出';
    this.output.appendLine(`[入口] 运行 ${filePath} → ${succeeded ? '成功' : '失败'}`);
  }

  private async performDebug(uriArg: unknown): Promise<void> {
    const document = await this.resolveTarget(uriArg);
    if (!document) {
      void vscode.window.showInformationMessage(NO_DOCUMENT_MESSAGE);
      return;
    }
    if (!isSupportedDocument(document)) {
      void vscode.window.showInformationMessage(UNSUPPORTED_MESSAGE);
      return;
    }

    this.bind(document);
    await this.flushPending();
    if (!(await this.prepareDocument(document))) {
      return;
    }

    const filePath = document.uri.fsPath;
    const state = this.store.load(filePath);
    this.status = '正在编译并启动调试…';
    this.refresh();

    const preparation = await this.runner.prepare(document, state, this.runner.getWorkspaceRoot(document));
    if (!preparation) {
      this.status = '调试准备失败，详见 CP Runner 输出';
      return;
    }
    if (!(await this.runner.compile(preparation.plan))) {
      this.status = '编译失败，详见 CP Runner 输出';
      return;
    }

    const started = await this.debugService.start(preparation, state);
    this.status = started ? '调试会话已启动' : '调试启动失败，详见 CP Runner 输出';
    this.output.appendLine(`[入口] 调试 ${filePath} → ${started ? '成功' : '失败'}`);
  }

  /** 保存策略：saveBeforeRun 为 true 时保存；关闭时拒绝运行脏文件，避免运行磁盘旧内容。 */
  private async prepareDocument(document: vscode.TextDocument): Promise<boolean> {
    const configuration = vscode.workspace.getConfiguration('cpRunner', document.uri);
    const saveBeforeRun = configuration.get<boolean>('run.saveBeforeRun', true) !== false;

    if (saveBeforeRun) {
      const saved = await document.save();
      if (saved || !document.isDirty) {
        return true;
      }
      void vscode.window.showInformationMessage(SAVE_FAILED_MESSAGE);
      return false;
    }

    if (document.isDirty) {
      void vscode.window.showInformationMessage(SAVE_FIRST_MESSAGE);
      return false;
    }
    return true;
  }

  /**
   * 解析运行目标：
   * - 命令/CodeLens 传入 Uri 时打开并显示该文档（保留编辑器可见）；
   * - 否则用 webview 绑定文档，其次退回当前活动编辑器。
   */
  private async resolveTarget(uriArg: unknown): Promise<vscode.TextDocument | undefined> {
    const explicit = uriArg instanceof vscode.Uri ? uriArg : undefined;
    if (explicit) {
      if (explicit.scheme !== 'file') {
        return undefined;
      }
      try {
        const document = await vscode.workspace.openTextDocument(explicit);
        await this.showDocument(document);
        return document;
      } catch (error) {
        this.reportHostError(`打开 ${explicit.fsPath} 失败`, error);
        return undefined;
      }
    }

    const bound = await this.currentBoundDocument();
    if (bound) {
      return bound;
    }

    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.scheme === 'file') {
      this.bind(active.document);
      return active.document;
    }
    return undefined;
  }

  /** 绑定文档（可能已被关闭）对应的可编辑文档；无法恢复时返回 undefined。 */
  private async currentBoundDocument(): Promise<vscode.TextDocument | undefined> {
    const bound = this.boundDocument;
    if (bound && !bound.isClosed) {
      return bound;
    }
    const uri = this.boundUri;
    if (!uri) {
      return undefined;
    }
    try {
      return await vscode.workspace.openTextDocument(uri);
    } catch (error) {
      this.reportHostError(`重新打开绑定文件失败（${uri.fsPath}）`, error);
      return undefined;
    }
  }

  private async showDocument(document: vscode.TextDocument): Promise<void> {
    await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
    this.bind(document);
  }

  private async confirmClearInput(): Promise<void> {
    const answer = await vscode.window.showWarningMessage(
      '确定清空当前文件的题目输入吗？此操作不可撤销。',
      { modal: true },
      CLEAR_CONFIRM
    );
    if (answer !== CLEAR_CONFIRM) {
      return;
    }
    await this.clearInput();
  }

  private async showInput(): Promise<void> {
    // 容器已迁移到独立 activitybar 视图（cp-runner），聚焦它而不是资源管理器。
    await vscode.commands.executeCommand('workbench.view.extension.cp-runner');
    await vscode.commands.executeCommand('cpRunner.inputView.focus');
    this.provider.reveal();
  }

  /** 打开绑定文件；没有绑定或无法恢复时让用户挑选一个源文件并绑定。 */
  private async revealBoundFile(): Promise<void> {
    const bound = await this.currentBoundDocument();
    if (bound) {
      await this.showDocument(bound);
      return;
    }

    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: '打开',
      filters: {
        'C/C++': ['c', 'cc', 'cpp', 'cxx', 'c++'],
        Python: ['py', 'pyw'],
      },
    });
    const selected = picked && picked.length > 0 ? picked[0] : undefined;
    if (!selected) {
      return;
    }

    try {
      const document = await vscode.workspace.openTextDocument(selected);
      await this.showDocument(document);
    } catch (error) {
      this.reportHostError(`打开 ${selected.fsPath} 失败`, error);
    }
  }

  // ------------------------------------------------------------------ 辅助

  /**
   * 写 `cpRunner.*` 配置：优先写工作区，失败或无工作区时回退到全局设置。
   *
   * 单文件打开（没有工作区）时 `ConfigurationTarget.Workspace` 会抛错，
   * 因此必须回退，否则面板上的改动会静默失败。
   */
  private async updateSetting(key: string, value: unknown, failureMessage: string): Promise<boolean> {
    const uri = this.boundUri;
    const configuration = vscode.workspace.getConfiguration('cpRunner', uri);
    try {
      await configuration.update(key, value, vscode.ConfigurationTarget.Workspace);
      return true;
    } catch (error) {
      this.output.appendLine(
        `[配置] 写入工作区设置 cpRunner.${key} 失败，回退到用户设置：${errorText(error)}`
      );
    }
    try {
      await configuration.update(key, value, vscode.ConfigurationTarget.Global);
      return true;
    } catch (error) {
      this.reportHostError(`${failureMessage}（cpRunner.${key}）`, error);
      return false;
    }
  }

  /** 读取面板需要回显的编译配置（栈大小 + 额外 C++ 参数）。 */
  private readPanelCompileSettings(uri: vscode.Uri | undefined): { stackSizeMB: number; extraCppArgs: string } {
    const configuration = vscode.workspace.getConfiguration('cpRunner', uri);
    const rawStack = configuration.get<number>(STACK_SETTING_KEY, 0);
    const stackSizeMB =
      typeof rawStack === 'number' && Number.isFinite(rawStack) && rawStack > 0
        ? Math.min(Math.floor(rawStack), MAX_STACK_SIZE_MB)
        : 0;

    const rawArgs = configuration.get<unknown>(CPP_ARGS_SETTING_KEY, []);
    const parts: string[] = [];
    if (Array.isArray(rawArgs)) {
      for (const item of rawArgs as unknown[]) {
        if (typeof item === 'string' && item.trim().length > 0) {
          parts.push(item.trim());
        }
      }
    }
    return { stackSizeMB, extraCppArgs: parts.join(' ') };
  }

  private refresh(): void {
    if (this.disposed) {
      return;
    }
    void this.provider.refresh().catch((error: unknown) => this.reportHostError('刷新输入面板失败', error));
  }

  private isBusy(): boolean {
    return this.operation !== undefined;
  }

  /** 展示路径：优先工作区相对路径；不在工作区时只用文件名，避免超长绝对路径挤满面板。 */
  private displayPathFor(uri: vscode.Uri): string {
    try {
      if (vscode.workspace.getWorkspaceFolder(uri)) {
        const relative = vscode.workspace.asRelativePath(uri, false);
        if (relative.length > 0) {
          return relative;
        }
      }
    } catch {
      // 相对路径计算失败时回退到文件名
    }
    const base = path.basename(uri.fsPath);
    return base.length > 0 ? base : uri.fsPath;
  }

  private defaultStatus(language: LanguageChoice, filePath: string): string {
    const resolved = resolveLanguage(filePath, language, this.boundDocument?.languageId);
    return `输入已自动保存 · ${displayLanguage(language, resolved)}`;
  }

  /** 宿主侧错误统一出口：写入输出面板（含堆栈）并弹错误提示，避免命令静默失败。 */
  private reportHostError(message: string, error: unknown): void {
    this.output.appendLine(`[错误] ${message}：${errorText(error)}`);
    void vscode.window.showErrorMessage(`CP Runner：${message}，详见“CP Runner”输出面板。`);
  }
}

let activeExtension: CpRunnerExtension | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const extension = new CpRunnerExtension(context);
  extension.register();
  activeExtension = extension;
}

export function deactivate(): void {
  activeExtension?.shutdown();
  activeExtension = undefined;
}
