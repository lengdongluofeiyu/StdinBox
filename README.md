# StdinBox · 竞赛输入盒子

[![CI](https://github.com/lengdongluofeiyu/StdinBox/actions/workflows/ci.yml/badge.svg)](https://github.com/lengdongluofeiyu/StdinBox/actions/workflows/ci.yml)

给算法竞赛选手和机试学生用的 VS Code 扩展：在独立的「竞赛助手」视图里固定一块**标准输入面板**，输入按代码文件独立保存，运行或调试当前文件时自动把这段输入喂给程序的 stdin。不用再手写 `freopen`、不用反复开终端粘贴样例、不用为每道题准备一个 `input.txt`。

发布名 `lengdongluofeiyu.stdinbox`，当前版本 `0.6.0`。

## 功能

- **按文件绑定的标准输入**：每个源文件一份独立输入，切换编辑器文件时面板自动跟着切换，不会串题；文件重命名或移动后绑定关系随之迁移。
- **输入自动保存**：在面板里输入的内容自动保存到当前源文件，不需要点保存，切换文件后再回来内容还在。
- **一键运行**：编译（C/C++）或直接启动（Python），自动把面板内容注入 stdin，默认输出到 VS Code 集成终端。
- **终端复用**：反复点「运行」始终使用同一个终端标签，每次先清屏再执行，不会堆出一排终端；手动关掉终端后下次运行会自动新建。
- **编译错误直接可见**：编译失败时把编译器输出原样显示在集成终端，并同步到「问题」面板，点击即可跳到对应源码行；输出面板仍保留完整历史。
- **语言与标准可选**：自动检测，或手动指定 C++11/17/20/23、C11/17、Python。
- **断点调试**：复用同一份输入，在源文件行号旁打断点后直接调试。C/C++ 优先用 cpptools，未安装时回退 CodeLLDB；Python 用 debugpy。
- **工具链路径可配**：`g++`、`gcc`、`python` 都可以填完整路径，适合 Windows 上装了多个 MinGW / 多个 Python 的情况。
- **额外编译参数**：`stdinBox.args.*` 以数组形式追加，每个参数是独立元素，例如 `-Wall`、`-Wextra` 写成两项。
- **面板内直接改编译选项**：输入框下方的「编译」一行可以直接选栈大小（默认 / 16 / 64 / 256 MB，Windows 上对应 `-Wl,--stack`），并在输入框里写额外编译参数（如 `-O2 -Wextra`，回车或失焦即保存），不用跳转到 VS Code 设置页。
- **Windows 独立黑窗**：`stdinBox.run.externalConsole` 打开后改用独立控制台窗口运行，方便交互式程序。
- **无网络**：不会把输入内容或代码发送到任何网络服务。

## 安装前置

| 依赖 | 说明 |
| --- | --- |
| VS Code | `>= 1.85` |
| C/C++ | `g++`（C++）、`gcc`（C）可执行文件，需在 `PATH` 中或通过 `stdinBox.compilers.*Path` 指定 |
| Python | `python` 可执行文件（非 Windows 平台默认 `python3`），同上 |
| C/C++ 调试 | 调试扩展 `ms-vscode.cpptools`，未安装时回退 `vadimcn.vscode-lldb`（CodeLLDB） |
| Python 调试 | 调试扩展 `ms-python.debugpy` |

只写 C++ 就不需要 Python，反之亦然；调试能力对应的扩展只在真正用调试功能时才需要。

调试还需要**本机的调试工具链**和相应配置：C/C++ 要装好 `gdb`（Linux / Windows）或 `lldb`（macOS），Python 要能被 debugpy 启动的解释器。本扩展只负责生成调试配置，**不会自动安装编译器或调试器**。

## 安装

### 直接下载安装（推荐）

不需要编译，直接下载打包好的扩展：

**[⬇ 下载 stdinbox-0.6.0.vsix](https://github.com/lengdongluofeiyu/StdinBox/releases/download/v0.6.0/stdinbox-0.6.0.vsix)**

或访问 [Releases 页面](https://github.com/lengdongluofeiyu/StdinBox/releases) 查看所有版本。

安装方式二选一：

**方式一：命令行**

```bash
code --install-extension stdinbox-0.6.0.vsix
```

**方式二：VS Code 界面**

1. 打开 VS Code，按 `Ctrl+Shift+X` 打开扩展面板
2. 点右上角 `···` → **从 VSIX 安装...**（Install from VSIX...）
3. 选择刚下载的 `stdinbox-0.6.0.vsix`
4. 按提示重载窗口

> **从旧版升级**：本项目在 0.6.0 改名为 StdinBox，扩展 ID 从 `cp-input-runner` 变为 `stdinbox`，设置键前缀从 `cpRunner.*` 变为 `stdinBox.*`。安装新版前建议先卸载旧版：
>
> ```bash
> code --uninstall-extension lengdongluofeiyu.cp-input-runner
> code --uninstall-extension local-dev.cp-input-runner
> ```
>
> 旧设置不会自动迁移，装好后在输入面板里重新选一次栈大小即可。

### 从源码开发安装

```bash
npm install
npm run compile
```

然后在 VS Code 中打开本仓库，按 `F5` 启动「扩展开发宿主」（Run Extension）窗口，在新窗口里打开你的代码文件即可看到面板。

### 打包成 VSIX

```bash
npm run package
code --install-extension stdinbox-0.6.0.vsix
```

> 以上两个小节面向开发者。普通用户请用上面的「直接下载安装」。

## 使用步骤

1. 打开**单个源文件**或一个**工作区**（目录）。支持 `.c`、`.cpp`、`.py`。
2. 在**活动栏**（窗口左侧的图标条）找到「**竞赛助手**」图标，点开后就是「**题目输入**」面板。如果想让它像 Claude Code 那样常驻右侧：把这个图标**拖到窗口右侧的辅助侧边栏**即可，VS Code 会记住这个布局。找不到时见下方「故障排除」。
3. 把题目样例粘贴进输入框。
4. 语言选择框保持「自动检测」即可；需要固定标准（例如必须用 C++20）时手动选。
5. 点「运行」，或在输入面板内按 `Ctrl+Enter`。
6. 需要单步调试时，先在源文件行号左侧打上断点，再点「调试」，或在输入面板内按 `Ctrl+Shift+Enter`。

其他入口：

- **编辑器顶部 CodeLens**：C/C++/Python 源文件顶部会显示运行 / 调试入口，点一下即可。
- **编辑器标题栏**：C/C++/Python 文件的标题栏右侧有运行与调试图标按钮。
- **命令面板**（`Ctrl+Shift+P`）：`StdinBox: 运行当前文件`、`StdinBox: 调试当前文件`、`StdinBox: 清空当前题目输入`、`StdinBox: 打开题目输入`、`StdinBox: 打开绑定代码`、`StdinBox: 打开设置`。
- **视图标题栏**：打开题目输入面板、清空输入。

> 快捷键在输入面板获得焦点时生效，避免和编辑器自身的按键冲突。

## 输入如何保存

- 切换编辑器文件时，面板自动切换到该文件绑定的输入，各文件互不影响。
- 在面板里打字即自动保存，无需手动保存；文件重命名或移动后，原输入会跟到新路径上（新路径已有输入时保留新路径的内容，不覆盖）。
- 输入存放在 VS Code 的**工作区状态**（`workspaceState`）里。有工作区时它属于该工作区；用空窗口打开的单个文件依赖 VS Code 自身的空窗口存储，**不保证跨会话永久保留**。重要输入请另外留存一份。
- 运行缓存与注入用的输入文件默认写在 `<workspace>/.vsc-runner/`；把 `stdinBox.storage.workspaceOnly` 设为 `false`，或当前没有工作区时，写在源文件所在目录旁。这是运行期产物，可以随时删除。
- 建议把 `.vsc-runner/` 加入竞赛项目的忽略列表（`.gitignore`），避免把编译产物提交进仓库。
- 输入只在本机流转，不会发送到网络。

## 配置

所有设置都在 `stdinBox.*` 下，可在「设置」里搜索 `stdinBox`，或直接编辑 `settings.json`。

| 设置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `stdinBox.compilers.gppPath` | string | `g++` | C++ 编译器完整路径或命令名 |
| `stdinBox.compilers.gccPath` | string | `gcc` | C 编译器完整路径或命令名 |
| `stdinBox.compilers.pythonPath` | string | `python` | Python 解释器完整路径或命令名 |
| `stdinBox.standard.cpp` | enum | `cpp17` | `cpp11` / `cpp17` / `cpp20` / `cpp23`，对应 `-std=c++NN` |
| `stdinBox.standard.c` | enum | `c11` | `c11` / `c17`，对应 `-std=cNN` |
| `stdinBox.args.cpp` | string[] | `[]` | 编译 C++ 时追加的额外参数 |
| `stdinBox.args.c` | string[] | `[]` | 编译 C 时追加的额外参数 |
| `stdinBox.args.python` | string[] | `[]` | 运行 Python 时追加给解释器的参数 |
| `stdinBox.run.externalConsole` | boolean | `false` | 仅 Windows 生效，用独立控制台窗口运行 |
| `stdinBox.run.utf8Console` | boolean | `true` | 仅 Windows 生效，集成终端先 `chcp 65001` 再输出，避免中文乱码；GBK 源码乱码时可关闭 |
| `stdinBox.storage.workspaceOnly` | boolean | `true` | `true` = 运行缓存放当前工作区根目录的 `.vsc-runner/`；`false` = 放源文件所在目录旁 |
| `stdinBox.run.saveBeforeRun` | boolean | `true` | 运行或调试前自动保存当前文件 |
| `stdinBox.run.stackSizeMB` | number | `0` | 仅 Windows + C/C++ 生效：编译时用 `-Wl,--stack` 把栈设为指定 MB（0 = 编译器默认，通常 1MB；上限 512）。深递归建议 `64`。可直接在输入面板的「编译」一行里修改 |
| `stdinBox.debug.console` | enum | `integratedTerminal` | `integratedTerminal` / `internalConsole` / `newExternalWindow` |

### 示例 settings.json

Windows 路径含空格时，JSON 里用双反斜杠或正斜杠都可以：

```json
{
  "stdinBox.compilers.gppPath": "C:\\Program Files\\mingw64\\bin\\g++.exe",
  "stdinBox.compilers.gccPath": "C:/Program Files/mingw64/bin/gcc.exe",
  "stdinBox.compilers.pythonPath": "C:\\Users\\me\\AppData\\Local\\Programs\\Python\\311\\python.exe",
  "stdinBox.standard.cpp": "cpp17",
  "stdinBox.args.cpp": ["-Wall", "-Wextra"],
  "stdinBox.storage.workspaceOnly": true,
  "stdinBox.run.saveBeforeRun": true,
  "stdinBox.run.externalConsole": false,
  "stdinBox.run.utf8Console": true,
  "stdinBox.debug.console": "integratedTerminal"
}
```

额外参数是**数组**，每个参数是数组里的一个独立元素：`-Wall` 和 `-Wextra` 要写成两项 `["-Wall", "-Wextra"]`，不要合成一个字符串 `"-Wall -Wextra"`（那样会被当成单个参数传给编译器而报错）。

### 关于 `python` 命令

Windows 上 `python` 有时会被 Microsoft Store 的应用执行别名截获，运行后没有任何输出或直接弹出商店页面。遇到这种情况，把 `stdinBox.compilers.pythonPath` 填成解释器的完整路径（`python.exe` 的实际位置）即可绕开。

非 Windows 平台（Linux / macOS）把 `pythonPath` 留为默认值时，实际使用的是 `python3`；要指定别的解释器（例如虚拟环境里的），填完整路径即可。

## 调试

调试需要本机具备对应的调试器：C/C++ 要 `gdb` 或 `lldb`，Python 要能被 debugpy 启动的解释器。本扩展只生成调试配置并交给已安装的调试扩展，**不会自动安装编译器或调试器**。

### C / C++

- 编译时带 `-g -O0`，保证可断点、变量可查看。
- 在源文件行号左侧点一下打断点，再点「调试」或 `Ctrl+Shift+Enter`。
- 调试器按扩展可用性选择：装了 `ms-vscode.cpptools` 就用 cpptools（`cppdbg`），否则回退 CodeLLDB（`vadimcn.vscode-lldb`，`lldb`）；两者都没装会提示安装。
- 两种调试器注入 stdin 的方式不同，扩展已按各自约定生成：
  - cpptools：调试参数里用 `['<', stdinPath]` 把面板输入重定向到 stdin。
  - CodeLLDB：用 `stdio` 输入路径（`stdio: [stdinPath, null, null]`）接入同一份输入。
- `stdinBox.debug.console` 设为 `internalConsole` 时，cpptools 的自动 stdin 重定向能力可能受限（调试控制台不是真正的终端）；需要交互式输入时建议用 `integratedTerminal`。

### Python

- 调试通过一个 wrapper 先设置 `sys.stdin`，再用 `runpy` 执行源文件，因此断点能命中原源文件的对应行。
- 若 `stdinBox.debug.console` 设为 `internalConsole` 时无法交互输入，改回 `integratedTerminal`。

### 外部控制台

`stdinBox.run.externalConsole` 仅 Windows 生效，用来打开独立的控制台窗口；其他平台忽略此设置。

## 故障排除

| 现象 | 可能原因与处理 |
| --- | --- |
| 报 `ENOENT` 或 `g++: not recognized` / `不是内部或外部命令` | 编译器不在 `PATH`。把 `stdinBox.compilers.gppPath`（以及 `gccPath`）设为完整路径 |
| Python 运行后毫无反应 | `python` 被 Windows 商店别名截获，把 `stdinBox.compilers.pythonPath` 指向真实 `python.exe` |
| 路径含空格时启动失败 | 设置里保留完整路径、用 JSON 双反斜杠或正斜杠；不要在路径前后加引号 |
| 改了输入但程序读到的还是旧内容 | 确认面板顶部显示的路径就是当前文件；同名文件（如两个 `main.cpp`）分别绑定，注意看路径 |
| 找不到侧边栏面板 | 点活动栏的「竞赛助手」图标，或命令面板执行 `StdinBox: 打开题目输入` |
| 点调试提示找不到调试器 | C/C++ 装 `ms-vscode.cpptools`（或 `vadimcn.vscode-lldb`），Python 装 `ms-python.debugpy`；本机还要有 `gdb` / `lldb` / 可用的 Python 解释器 |
| 中文输出乱码 | Windows 上默认先 `chcp 65001`（UTF-8）；若源码是 GBK 编码且输出中文乱码，把 `stdinBox.run.utf8Console` 设为 `false`；其他平台编码取决于本机工具链与终端 |
| 程序没有任何输出就结束（退出码非零或直接崩溃） | 很可能是**栈溢出**：Windows 默认栈只有 1MB，深递归（线段树、DFS、快速排序等）会直接崩掉且不打印任何信息。把 `stdinBox.run.stackSizeMB` 设为 `64`（对齐常见 OJ 的 64MB 内存限制）后重新运行。注意 OJ 的 64MB 是进程总内存限制，与本地栈大小不是一回事，所以会出现「本地崩溃、OJ 通过」 |

## 已知范围

这是第一个版本，明确**不做**以下事情：

- 不是在线评测系统，也不检查答案对错。
- 不抓取网页上的题目样例。
- 不提供多测试用例的批量运行与预期输出 diff。

这些是后续可能的方向，当前版本不承诺。

运行缓存的存放位置由 `stdinBox.storage.workspaceOnly` 决定：默认 `true` 写在当前工作区根目录的 `.vsc-runner/`，设为 `false` 时写在源文件所在目录旁。

## 安全

扩展会编译并执行你打开的代码，请**只对本地可信文件使用**。不要用它运行来源不明的代码或脚本。受限模式（Workspace Trust）下不会自动运行。

## 许可

MIT，见 [LICENSE](LICENSE)。
