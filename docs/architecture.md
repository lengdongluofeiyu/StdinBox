# 竞赛输入助手 · CP Input Runner 架构说明

本文描述扩展的模块边界、数据流与关键实现约定。只记录已确定的设计，不承诺尚未实现的行为。

## 1. 总体形态

- 纯 TypeScript 扩展，`main` 指向 `./dist/extension.js`，由 `tsc -p ./` 编译到 `dist/`。
- 不引入运行时第三方依赖；所有能力基于 VS Code API 与 Node 标准库。
- 不做 `activationEvents` 显式声明，依赖 `contributes`（视图、命令、菜单、CodeLens）在现代 VS Code 中自动激活。
- 除扩展宿主内的代码外，还有一个独立的运行期子进程入口 `src/terminalRunner.ts`，编译为 `dist/terminalRunner.js`，由集成终端直接执行。

## 2. 模块职责

实现位于 `src/` 下，按职责分层：

| 文件 | 职责 |
| --- | --- |
| `src/extension.ts` | 激活入口：注册命令、创建并注册 Webview 视图 Provider 与 CodeLens Provider、创建 OutputChannel、在停用时释放资源 |
| `src/ui/` | 视图层：资源管理器中的题目输入 Webview 视图（输入编辑、语言选择、运行/调试/清空按钮、消息通信） |
| `src/codeLens.ts` | 在 C / C++ / Python 源文件首行提供「运行」「调试」两个 CodeLens |
| `src/core/fileState.ts` | 状态层：按文件持久化输入内容与语言选择（`workspaceState` + 路径哈希） |
| `src/core/language.ts` | 语言解析：显式选择 > VS Code `languageId` > 文件扩展名 |
| `src/core/compilePlan.ts` | 编译规划：由源文件与设置生成编译器/解释器命令、产物路径、stdin 文件路径 |
| `src/core/process.ts` | 进程核心：`spawn` 运行编译器等"需要退出码与输出"的子进程 |
| `src/core/terminal.ts` | 终端执行核心：base64url 负载编解码、按 shell 家族构造命令行、Windows 独立控制台 |
| `src/terminalRunner.ts` | 运行期子进程入口：解析负载、打开 stdin 文件并接入程序、汇报退出码 |
| `src/runner/RunnerService.ts` | 运行服务：读取设置 → 写输入文件 → 编译 → 在终端启动 |
| `src/debug/DebugService.ts` | 调试层：生成调试配置并调用 `vscode.debug.startDebugging` |
| `src/test/` | 使用 `node:test` 的单元测试，编译产物位于 `dist/test/`，由 `npm test` 运行 |

## 3. 文件状态与持久化

- 输入内容按"代码文件"绑定，存储介质是 VS Code `workspaceState`（`Memento`），随工作区迁移，不写入用户全局存储。
- 键：`vscRunner.fileState.<sha256(规范化绝对路径)>`，只含 `[A-Za-z0-9._-]`，规避路径长度限制与特殊字符问题。
- 值：`{ stdin: string; language: LanguageChoice; updatedAt: number }`。
  - `language` 取 `auto | cpp11 | cpp17 | cpp20 | cpp23 | c11 | c17 | python`，非法或缺省时回退 `auto`。
  - `updatedAt` 单调递增，保证"最后一次写入"可判定。
- 路径规范化（`canonicalFilePath`，纯字符串处理，不访问文件系统，便于跨平台单测）：
  - Windows：`/` 统一为 `\` 后 `path.win32.resolve`，再转小写（文件系统大小写不敏感）。
  - 其他平台：`path.posix.resolve`，保留大小写，避免把 `A.cpp` 与 `a.cpp` 当成同一个文件。
- 并发：同一文件（以及重命名涉及的旧/新键）的 `update` 经 Promise 链串行执行，快速连续的输入一定按调用顺序落盘，最后一次调用即最终值。
- 文件重命名/移动：`rebind(oldPath, newPath)` 在目标键无数据时迁移并删除原记录；目标已有数据时保留目标、不覆盖。
- 仅存哈希键 → 状态，不额外维护哈希 → 原始路径的反查表；需要路径时由当前编辑器/命令参数提供。
- 尚未绑定输入的文件被运行时，按空字符串写入输入文件，程序读到 EOF 后正常结束。

## 4. 运行流程

1. 取当前目标文档（活动编辑器，或命令/CodeLens 传入的 `Uri`）：仅接受 `c`、`cpp`、`python`；否则在 OutputChannel 与提示中给出原因并退出。
2. 若 `cpRunner.run.saveBeforeRun` 为真，先保存该文档。
3. `RunnerService.prepare`：读取设置 → 生成编译计划 → 把当前绑定的输入写入 stdin 文件。
   - 构建产物根目录：`cpRunner.storage.workspaceOnly` 为真且存在工作区时为 `<workspaceRoot>/.vsc-runner/bin`，否则为 `<源文件目录>/.vsc-runner/bin`。
   - 产物名：`<清洗后的源文件名去扩展名>-<sha256(规范化路径)前 16 位>`，避免不同目录的同名文件互相覆盖。
   - stdin 文件：同一目录下的 `<同名>.stdin.txt`，每次运行前覆盖写入。
4. C/C++ 编译：
   - 编译器取 `cpRunner.compilers.gppPath` / `gccPath`；参数为
     `-std=<cpRunner.standard.cpp|c>`、`-g -O0 -Wall`、`cpRunner.args.cpp` / `args.c` 的额外参数、源文件绝对路径、`-o <产物路径>`。
   - 编译经 `runProcess`（`child_process.spawn`，`shell: false`，stdin 为 `ignore`）执行，编译器 stdout/stderr 实时写入 **OutputChannel「CP Runner」**。
   - 找不到编译器（ENOENT）、启动失败或退出码非零时：错误写入 OutputChannel 并弹出提示，不启动程序。
5. Python 不编译：解释器取 `cpRunner.compilers.pythonPath`（非 Windows 且配置仍为默认 `python` 时改用 `python3`），参数为 `cpRunner.args.python` 追加源文件绝对路径。
6. 启动程序：把 `{ executable, args, cwd, stdinPath, env? }` 编码为 base64url，交给集成终端里的 `dist/terminalRunner.js` 执行。
   - `terminalRunner` 打开 stdin 文件并以 `stdio: ['pipe', 'inherit', 'inherit']` 启动被测程序，把文件流 pipe 到它的标准输入；EPIPE（程序不读输入）视为正常。
7. 输出：被测程序的 **stdout/stderr 直接 `inherit` 终端**，颜色、交互、进度条原样保留，不经过扩展宿主；扩展也**拿不到程序的退出码**。
   - `terminalRunner` 在程序结束时向 stderr 打印一行 `[CP Runner] 程序结束，退出码 N`（或信号终止提示），并设置自身 `process.exitCode`，不调用 `process.exit`，以便终端保留输出。
   - 扩展侧只在 OutputChannel 记录"已启动"，不伪造运行结果。

### 终端与外部控制台

- 默认使用 `vscode.window.createTerminal` 创建集成终端，名称 `CP Runner · <文件名>`，`cwd` 取工作区根目录（无工作区时取源文件目录）。
- 终端 shell 家族由 `terminal.integrated.defaultProfile.<平台>` 的 profile 名启发式判定为 `cmd` / `powershell` / `posix`，三种家族各自使用对应的引号规则；无法识别时按平台取默认值（Windows PowerShell、其他 bash）。
- `cpRunner.run.externalConsole` 为真且平台为 Windows 时，改为在独立控制台窗口运行：生成 `.cmd` 脚本到 `os.tmpdir()` 下的临时目录（`chcp 65001` 保证中文输出、结束后 `pause`），再用 `cmd /c start "<标题>" "<脚本>"` 启动；非 Windows 直接报错并回退集成终端。
- 命令构造与平台判定分离，均为纯函数，便于测试。

### base64url 参数传递

- 需要在终端命令行中携带路径或配置时，统一把 UTF-8 JSON 编码为 **base64url** 后作为唯一参数传给 `terminalRunner`。
- base64url 只含 `[A-Za-z0-9_-]`，因此空格、中文、引号、`$`、`%`、`&` 都不会被 shell 二次解释；编码结果在解码端与命令构造端都会被字符集校验。
- 解码端严格校验（非 base64url、非 JSON、字段类型不符一律报错），避免把半截数据交给子进程。
- 扩展宿主里 `process.execPath` 可能是 `Code.exe`，因此三种 shell 的命令行都在 runner 前设置 `ELECTRON_RUN_AS_NODE=1`，让 Electron 以纯 Node 模式启动。
- 编码/解码、命令构造、profile 判定都是纯函数，由 `npm test` 覆盖。

## 5. 调试

- `cpRunner.debug` 不直接拉起调试器，而是生成调试配置并交给 `vscode.debug.startDebugging`，复用已安装的调试扩展。
- C/C++：**优先 cpptools（`cppdbg`）**，未安装时回退 CodeLLDB（`lldb`）；两者都缺失时提示安装（带「安装扩展」按钮）。
  - cppdbg 的 stdin 通过 `args: ['<', stdinPath]` 注入——`'<'` 是 cpptools 约定的输入重定向标记，后一项是输入文件路径。
  - lldb 的 stdin 通过 `stdio: [stdinPath, null, null]` 注入。
  - `MIMode`：Windows / Linux 为 `gdb`，macOS 为 `lldb`。
- Python：使用 `debugpy` 类型配置，并生成一个极薄的 wrapper 脚本（`stdinBootstrap.py`）：先用 `sys.stdin = open(stdinPath, 'r', encoding='utf-8')` 接管输入，再以 `runpy.run_path(source, run_name='__main__')` 执行用户源文件，因此断点仍落在用户源码上；wrapper 路径与源文件路径经 `args` 传入。
- 控制台类型来自 `cpRunner.debug.console`，映射到各调试器自己的字段：
  - `integratedTerminal` → cppdbg `externalConsole: false`、lldb `terminal: 'integrated'`、debugpy `console: 'integratedTerminal'`
  - `internalConsole` → `externalConsole: false`、`terminal: 'console'`、`console: 'internalConsole'`
  - `newExternalWindow` → `externalConsole: true`、`terminal: 'external'`、`console: 'externalTerminal'`
- 调试复用运行阶段写好的 stdin 文件，保证运行与调试读到同一份输入。

## 6. 设置项

| 设置项 | 类型 | 默认 | 作用 |
| --- | --- | --- | --- |
| `cpRunner.compilers.gppPath` | string | `g++` | C++ 编译器路径或命令名 |
| `cpRunner.compilers.gccPath` | string | `gcc` | C 编译器路径或命令名 |
| `cpRunner.compilers.pythonPath` | string | `python` | Python 解释器；非 Windows 且保持默认时使用 `python3` |
| `cpRunner.standard.cpp` | enum | `cpp17` | C++ 标准（`cpp11`/`cpp17`/`cpp20`/`cpp23`） |
| `cpRunner.standard.c` | enum | `c11` | C 标准（`c11`/`c17`） |
| `cpRunner.args.cpp` / `args.c` / `args.python` | string[] | `[]` | 追加的编译/解释器参数 |
| `cpRunner.run.externalConsole` | boolean | `false` | Windows 上用独立控制台窗口运行程序 |
| `cpRunner.run.saveBeforeRun` | boolean | `true` | 运行或调试前自动保存当前文件 |
| `cpRunner.debug.console` | enum | `integratedTerminal` | 调试控制台类型 |
| `cpRunner.storage.workspaceOnly` | boolean | `true` | 运行缓存是否放工作区根目录；为 `false` 时落在源文件目录 |

## 7. 安全说明

- `capabilities.untrustedWorkspaces.supported = false`：编译并执行工作区代码属于高风险操作，受限模式下不自动运行。
- `capabilities.virtualWorkspaces.supported = false`：依赖本地文件系统路径与外部编译器。
- `extensionKind` 为 `["workspace", "ui"]`：工具链在本机，远程场景下应在工作区侧（远端）执行。
- 所有子进程启动都不使用 shell；程序本身在终端里由 `terminalRunner` 启动，路径与参数经 base64url 传递，不参与 shell 拼接。
- 用户可配置的可执行路径与参数来自设置项，属于显式信任的配置面。
- 不执行工作区中随仓库带来的脚本或配置文件，仅读取 VS Code 设置与当前编辑器内容。
- 运行期产物（构建产物、stdin 文件、调试 wrapper）集中在 `.vsc-runner/bin/`，不写入用户主目录；独立控制台的 `.cmd` 脚本写入系统临时目录。
