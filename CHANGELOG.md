# 更新日志

本文件的格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.6.0] - 2026-12-01

项目更名为 **StdinBox**。这是一次**破坏性变更**：扩展标识、命令 ID 与全部设置键都变了，旧配置不会自动迁移。

> 说明：本版本之前的历史条目中出现的 `cpRunner.*` / `CP Runner` / `cp-input-runner` 是当时的真实名称，为保留历史记录未做改写。

### 变更

- 项目更名为 **StdinBox**（`displayName` 为 `StdinBox · 竞赛输入盒子`），扩展标识从 `cp-input-runner` 改为 `stdinbox`，发布名为 `lengdongluofeiyu.stdinbox`。
- 命令与设置前缀从 `cpRunner.*` 改为 `stdinBox.*`：`stdinBox.run`、`stdinBox.debug`、`stdinBox.clearInput`、`stdinBox.showInput`、`stdinBox.openSettings`、`stdinBox.revealFile`，以及 `stdinBox.compilers.*`、`stdinBox.standard.*`、`stdinBox.args.*`、`stdinBox.run.*`、`stdinBox.storage.*`、`stdinBox.debug.console`。
- 视图容器 id 从 `cp-runner` 改为 `stdinbox`，视图 id 从 `cpRunner.inputView` 改为 `stdinBox.inputView`。
- 输出频道名、终端标题、调试配置名、终端退出码提示统一改为 `StdinBox`（终端标题形如 `StdinBox v0.6.0 · <文件名>`，调试配置名为 `StdinBox 调试`）。
- DiagnosticCollection 名改为 `stdinbox`；独立控制台临时目录前缀改为 `stdinbox-`。
- 终端与外部控制台脚本里的退出码变量从 `CP_EXIT` / `CP_RUNNER_EXIT` 统一改为 `STDINBOX_EXIT`。
- 仓库地址改为 `https://github.com/lengdongluofeiyu/StdinBox.git`。

### 新增

- GitHub Actions CI：Ubuntu / Windows × Node 20 / 22 矩阵跑类型检查与单元测试，并在每次推送时产出可安装的 vsix 工件。

### 升级提示

- **旧设置不会自动迁移**：请手动把 `settings.json` 里的 `cpRunner.*` 逐项改名为 `stdinBox.*`，否则新版本读不到这些配置（会回退到默认值）。
- **旧版扩展需先卸载**：扩展标识已从 `cp-input-runner` 变为 `stdinbox`，两者会被 VS Code 视为两个不同的扩展。请先卸载旧版（或在扩展视图里禁用），再安装 `stdinbox-0.6.0.vsix`，避免命令面板里出现两套重名命令。

## [0.5.1] - 2026-12-01

栈大小与额外编译参数现在可以直接在侧边栏输入面板上改，不用再跳转到 VS Code 设置页。

### 新增

- 输入框下方新增「编译」一行：栈大小下拉框（默认 / 16 MB / 64 MB / 256 MB）与额外编译参数输入框（placeholder `如 -O2 -Wextra`）。栈大小改动立即写入 `cpRunner.run.stackSizeMB`；参数按空格分词后写入 `cpRunner.args.cpp`，回车或失焦时提交，避免每敲一个字符就写一次配置。
- `InputViewState` 新增 `stackSizeMB` 与 `extraCppArgs` 字段；`InputViewDelegate` 新增 `setStackSize(sizeMB)` 与 `setExtraArgs(raw)`。
- 写入配置时优先用工作区作用域；没有工作区（单文件打开）时自动回退到用户设置，失败会写进「CP Runner」输出面板并弹提示，不会静默。
- 面板回显做了安全处理：参数值走 `escapeHtml` 属性转义与 `toScriptLiteral` 脚本注入；若 `settings.json` 里手写了非预设的栈大小（例如 `32`），下拉框会补一个临时选项用于回显。

### 说明

- 栈大小仍只在 Windows + C/C++ 上生效（通过 `-Wl,--stack`），面板只是这个设置的另一个入口。

## [0.5.0] - 2026-12-01

修复「程序没有任何输出就结束」这一常见误判：Windows 的默认栈只有 1MB，深递归会在运行时直接崩溃且不打印任何信息；现在可以直接在设置里指定栈大小。

### 新增

- 新设置 `cpRunner.run.stackSizeMB`（number，默认 `0`，范围 0–512，scope `resource`）：Windows 上编译 C/C++ 时用链接参数 `-Wl,--stack,<字节数>` 把程序栈设为指定 MB。`0` 表示沿用编译器默认值（通常 1MB），深递归建议设为 `64`（与常见 OJ 的内存限制相当）。
- 导出纯函数 `stackSizeArg(platform, stackSizeMB)`：只在 `win32` 且取值合法（有限数、>0、≤512）时返回 `-Wl,--stack,<字节数>`，否则返回 `null`。Linux / macOS 的栈由 `ulimit -s` 在运行时控制，编译参数不适用，因此不追加任何参数。
- 新增 `src/test/stackSize.test.ts`（10 项）：覆盖 win32 64MB、0、undefined、linux、darwin、负数、NaN、Infinity、超过上限、小数向下取整。

### 说明

- 栈参数插在 `cpRunner.args.cpp` / `cpRunner.args.c` 之后、源文件之前。若之前在 `cpRunner.args.cpp` 里手写过 `-Wl,--stack,...`，建议删掉其中一处，避免重复传参导致实际生效值不明确。
- 仅对 C/C++ 生效，Python 计划不受影响。

### 升级提示

`code --install-extension` 在版本号相同时**不会覆盖**已安装版本。请先安装 `cp-input-runner-0.5.0.vsix`（版本号已提升），再重载窗口。

## [0.4.2] - 2026-12-01

程序结束后终端会直接显示**退出码**，非零时给出中文提示，用户不用再猜"是崩溃了还是本来就没输出"。

### 修复

- 运行结束后看不到退出码：集成终端里程序结束后依次执行 `set "CP_EXIT=%ERRORLEVEL%"` → `echo [CP Runner] 程序结束，退出码 %CP_EXIT%` → 非零时提示 → 清理变量，退出码直接显示在终端里。
- 规避 cmd 的 `%ERRORLEVEL%` 解析时展开陷阱：命令必须**分多条** `sendText` 发送。写成一行 `a.exe & echo %ERRORLEVEL%` 会在整行解析阶段就替换成上一条命令的退出码；交互式 cmd 逐行解析执行，因此"程序一条、读退出码一条"才读得对。
- 规避 `%ERRORLEVEL%` 被 `echo` 重置为 0：读到退出码后立刻存入 `CP_EXIT`，后续 `echo` / `if` 全部读变量，不再读 `%ERRORLEVEL%`。
- 非零退出码时追加提示「非零退出码说明程序异常结束（崩溃/数组越界/栈溢出/除零等），请检查逻辑。」，只在非零时出现，不啰嗦。

### 新增

- 导出纯函数 `buildRunSequence(command, shell)`：返回按顺序逐条 `sendText` 的命令数组。cmd 5 条、posix 3 条（`CP_EXIT=$?; echo ...` + `test ... || echo ...`）、PowerShell 3 条（用 `$LASTEXITCODE`，因为 `$?` 只是布尔值）。同时导出 `EXIT_CODE_LABEL` / `NONZERO_EXIT_HINT` 常量供测试断言。
- 新增 `src/test/runSequence.test.ts`（14 项）：覆盖三种 shell 的条数、退出码落盘早于 echo 的顺序约束、`%ERRORLEVEL%` 只在保存那一行出现、未知 shell 抛错、含 `&` 的命令原样保留在第 1 条。
- `launch()` 改为遍历 `buildRunSequence` 逐条发送；输出面板新增一行说明「程序结束后终端会显示退出码；非零表示异常结束」。

### 升级提示

`code --install-extension` 在版本号相同时**不会覆盖**已安装版本。请先安装 `cp-input-runner-0.4.2.vsix`（版本号已提升），再重载窗口。

## [0.4.1] - 2026-11-30

修复 Windows 集成终端里的中文乱码：编译错误与程序输出不再变成 `锟斤拷`。

### 修复

- `showCompileErrorInTerminal`：在 Windows（cmd）上先用 `chcp 65001 >nul` 把终端切到 UTF-8 代码页，再 `type` 输出 UTF-8 编码的 `compile-error.txt`，中文路径与诊断信息不再乱码；`>nul` 吞掉代码页提示行，保持界面干净。posix 分支不变。错误文件仍以 UTF-8 写入。
- `launch`：Windows 上首次创建终端时先发送一次 `chcp 65001 >nul`，让程序自身输出（如 `cout << "中文"`）按 UTF-8 显示；复用终端时不重复发送。
- 新增纯函数 `shouldUseUtf8Console(platform, settingEnabled)` 及单元测试，覆盖 win32/linux/darwin 与设置开关的组合。

### 新增

- 新设置 `cpRunner.run.utf8Console`（boolean，默认 `true`，scope `window`）：在 Windows 集成终端中先切换到 UTF-8 代码页；若源码是 GBK 编码导致乱码，可关闭此项。`chcp` 只在当前终端会话生效，不改系统设置。

### 升级提示

`code --install-extension` 在版本号相同时**不会覆盖**已安装版本。请先安装 `cp-input-runner-0.4.1.vsix`（版本号已提升），再重载窗口。

## [0.4.0] - 2026-11-30

编译错误不再藏在输出面板里：失败时直接显示在集成终端，并同时写入「问题」面板，点击即可跳到对应源码行。

### 新增

- 编译失败时把编译器 stdout/stderr 写入临时文件 `compile-error.txt`，再让复用中的运行终端用 `type`（cmd）/ `cat`（posix）原样显示，先清屏再显示错误与提示。文件路径用引号包裹、内容由系统命令读取，不经过 shell 转义，因此 `& | < > ^ %` 等特殊字符不会丢失或被解释。
- 新增 `cp-runner` 诊断集合：用 gcc 的 `file:line:col: error|warning|note: message` 正则解析编译输出，写入 VS Code「问题」面板（error → Error，warning → Warning，note → Information）；每次编译前清空，无匹配行时静默跳过。
- 新增纯函数 `parseCompilerDiagnostics(output, cwd)` 及单元测试，覆盖标准错误行、warning、多行混合、无匹配、相对路径按 cwd 解析与 Windows 盘符路径。
- 编译失败弹窗改为「CP Runner 编译失败，错误已显示在终端。」；OutputChannel 保留全部编译器输出历史。

### 升级提示

`code --install-extension` 在版本号相同时**不会覆盖**已安装版本。请先安装 `cp-input-runner-0.4.0.vsix`（版本号已提升），再重载窗口。

## [0.3.0] - 2026-11-29

集成终端跨运行复用：反复点「运行」不再堆出一排终端标签，始终在同一个终端里刷新输出。

### 新增

- 终端复用：`RunnerService` 保存运行终端引用，第二次及之后的运行复用同一个终端对象，先清屏（cmd / PowerShell 用 `cls`，posix 用 `clear`）再发送新命令，输出从干净界面开始。终端标题（含版本号）保持不变。
- 复用判定只依赖持有的终端引用：**绝不对已有终端调用 `dispose()`**，因此不会重现 0.2.0 修复掉的那个竞态（`dispose()` 异步、同名重建时 `sendText` 被吞）。
- `onDidCloseTerminal` 监听：用户关掉运行终端后清空引用，下次运行自动新建终端，不会把命令发进已销毁的终端。
- 新增 `RunnerService.dispose()`，在 `extension.ts` 的 `shutdown()` 中调用，释放终端关闭监听器（不 dispose 用户终端）。
- 诊断日志补充：`[运行] 是否复用：是/否`、`[运行] 清屏命令：cls|clear`；原「终端已创建」一行改为复用场景下同样成立的「终端就绪，name=…，当前终端总数=…」。

### 升级提示

`code --install-extension` 在版本号相同时**不会覆盖**已安装版本。请先安装 `cp-input-runner-0.3.0.vsix`（版本号已提升），再重载窗口。

## [0.2.0] - 2026-11-29

修复"运行后只看到一个空白终端"的问题，并让终端标题直接暴露版本号，便于确认实际装的是哪一版。

### 修复

- 终端复用竞态：`Terminal.dispose()` 是异步的，旧实现"先销毁同名终端再新建"会让新建终端的 `sendText` 被丢弃，表现为终端一片空白（连命令回显都没有）。现在**每次运行都新建独立终端，不复用、不 dispose 任何旧终端**。
- Windows 上强制用 `cmd.exe`（`ComSpec`）创建终端并发送 cmd 语法的命令：PowerShell 不支持 `<` 输入重定向，沿用用户默认 profile 会导致命令无法执行。终端里直接执行被测程序并用 shell 原生 `<` 重定向喂 stdin，不再经过 node / Electron / 临时脚本中间层。
- 终端标题带版本号：`CP Runner v0.2.0 · <文件名>`，一眼就能确认安装的是新版；取不到版本时退化为 `CP Runner · <文件名>`。
- 诊断日志：`launch()` 在 `sendText` 之后输出终端实际标签名与当前终端总数，用于定位"命令是否真的发到终端"。

### 升级提示

`code --install-extension` 在版本号相同时**不会覆盖**已安装版本。请先安装 `cp-input-runner-0.2.0.vsix`（版本号已提升），再重载窗口。

## [0.1.0]

首个版本（`0.1.0`）的内容，尚未正式发布，发布日期待定。

### 新增

- 输入面板改为独立的「竞赛助手」活动栏视图容器，可拖到右侧辅助侧边栏常驻。
- 「竞赛助手」活动栏视图中的「题目输入」面板（Webview 视图），用于粘贴和编辑标准输入。
- 输入按源文件绑定：切换编辑器文件时面板自动切换对应输入，各文件互不影响；在面板中编辑即自动保存，无需手动保存。
- 文件重命名/移动后绑定关系迁移：目标路径没有输入时把原输入迁到新路径并清理旧记录，目标路径已有输入时保留目标内容、不覆盖。
- 运行：编译 C/C++ 或启动 Python，并把面板内容注入 stdin，默认输出到 VS Code 集成终端。
- 语言与标准选择：自动检测，或指定 C++11/17/20/23、C11/17、Python。
- 调试：C/C++ 优先使用 cpptools（`cppdbg`，`-g -O0` 编译，`args: ['<', stdinPath]` 重定向输入），未安装时回退 CodeLLDB（`lldb`，用 `stdio` 输入路径接入同一份输入）；两者都缺失时给出带「安装扩展」按钮的提示。Python 使用 debugpy，并生成 wrapper 先设置 `sys.stdin` 再用 `runpy` 执行源文件，断点仍命中用户源码。
- 工具链配置：`cpRunner.compilers.gppPath` / `gccPath` / `pythonPath` 支持完整路径；非 Windows 平台在 `pythonPath` 保持默认时使用 `python3`。
- 额外参数：`cpRunner.args.cpp` / `args.c` / `args.python` 以数组形式追加，每项是一个独立参数，不会被 shell 重新拆分。
- 编译参数安全传递：编译器以 `spawn`（`shell: false`）直接启动，参数以数组传入，不拼接命令行。
- 运行缓存位置可选：`cpRunner.storage.workspaceOnly`（默认 `true`）为真时写入当前工作区根目录的 `.vsc-runner/`，为 `false` 时写入源文件所在目录旁。
- Windows 独立控制台窗口：`cpRunner.run.externalConsole`。
- 运行前自动保存：`cpRunner.run.saveBeforeRun`。
- 调试控制台选择：`cpRunner.debug.console`（`integratedTerminal` / `internalConsole` / `newExternalWindow`），映射到各调试器自己的控制台字段。
- 终端运行脚本：集成终端里通过独立的 `terminalRunner.js` 启动被测程序，由它打开输入文件并 pipe 到程序 stdin，程序的 stdout/stderr 直接继承终端（保留颜色与交互），结束时汇报退出码；运行请求整体编码为 base64url 作为唯一参数传递，路径含空格、中文、引号或 `%`、`$`、`&` 时不会被 shell 二次解释。
- 命令：`cpRunner.run`、`cpRunner.debug`、`cpRunner.clearInput`、`cpRunner.showInput`、`cpRunner.openSettings`、`cpRunner.revealFile`。
- 入口：代码顶部 CodeLens（`CpRunnerCodeLensProvider`）、编辑器标题栏按钮、命令面板，以及输入面板内的 `Ctrl+Enter`（运行）与 `Ctrl+Shift+Enter`（调试）。
- 输入持久化到 VS Code 工作区状态（`workspaceState`）；无工作区时依赖 VS Code 自身的空窗口存储，不保证跨会话永久保留。
- 受限模式（Workspace Trust）下不自动运行。

### 说明

- 本版本不是在线评测或答案检查器，不抓取网页样例，也不提供多测试用例的批量运行与预期输出 diff。
- 调试依赖本机工具链（`gdb` / `lldb` / 可用的 Python 解释器）与已安装的调试扩展，扩展不会自动安装编译器或调试器。
- `cpRunner.debug.console` 为 `internalConsole` 时，cpptools 的自动 stdin 重定向能力可能受限，需要交互式输入时建议使用 `integratedTerminal`。
- 中文输出编码取决于本机工具链与终端代码页，不做转码保证。
