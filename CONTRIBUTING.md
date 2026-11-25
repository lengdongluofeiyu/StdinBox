# 参与贡献

感谢关注「竞赛输入助手 · CP Input Runner」。本文说明本地开发、验证与提交约定。

## 环境准备

- Node.js 18 及以上（`@types/node` 按 20 系列声明）。
- VS Code 1.85 及以上。
- 如需手动验证运行/调试：本机安装 `g++` / `gcc` 或 Python，调试 C/C++ 装 `ms-vscode.cpptools`，调试 Python 装 `ms-python.debugpy`。

```bash
npm install
npm run compile
```

在 VS Code 中打开本仓库，按 `F5` 启动「扩展开发宿主」窗口做手工验证；也可用 `npm run watch` 持续编译。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run compile` | 用 `tsc -p ./` 编译到 `dist/` |
| `npm run watch` | 增量编译 |
| `npm run check` | 只做类型检查（`tsc --noEmit`），不产出文件 |
| `npm test` | 编译后运行 `node --test dist/test` 下的单元测试 |
| `npm run package` | 用 `vsce package --no-dependencies` 打出 VSIX |

提交前至少跑通：

```bash
npm run check
npm test
```

改动涉及打包内容（`package.json` 的 `contributes`、`.vscodeignore`、入口文件）时，再跑一次 `npm run package`，确认能正常产出 VSIX。

## 代码约定

- 纯 TypeScript，不引入运行时第三方依赖；只用 VS Code API 与 Node 标准库。
- 子进程一律 `shell: false`，可执行文件与参数分开传递，避免引号与注入问题。
- Webview 侧保持严格 CSP，不使用 `innerHTML` 渲染用户数据，图标用内联 SVG。
- 新增设置项要同时更新 `package.json` 的 `configuration`、`README.md` 的配置表格，并在 `CHANGELOG.md` 记录。
- 不执行工作区里随仓库带来的脚本或配置；运行期产物集中在 `.vsc-runner/`。

## 提交约定

- **小步提交**：一个提交只做一件事，便于回滚和审阅。避免「顺手重构 + 功能 + 文档」混在一个提交里。
- **每个修改验证后单独提交**：先跑 `npm run check` / `npm test`，确认通过再提交，不要把未验证的改动攒成一大坨。
- **不要提交生成物**：`node_modules/`、`dist/`、`*.vsix` 都已在 `.gitignore` 中，保持这样。仓库里只保留源码、配置与文档。
- 只 `git add` 你实际改动的文件，不要用 `git add -A` 把别人的在途改动带进来。
- 提交信息简洁说明意图，例如：
  - `feat: 支持 cpRunner.args.python`
  - `fix: Windows 路径含空格时启动失败`
  - `docs: add installation and usage guide`

## 文档同步

**行为变更必须同步文档**：

- 面向使用者的功能、设置项、命令、快捷键变化 → 更新 `README.md`。
- 任何用户可感知的变更 → 在 `CHANGELOG.md` 的 `[Unreleased]` 下补一条；发版时再归档到具体版本号。
- 模块边界、数据流、持久化或安全约定的变化 → 更新 `docs/architecture.md`。

文档里不写尚未实现的能力。计划中的功能（例如更细的缓存目录控制、多测试用例）在真正落地前不要写成既成事实。

## 报告问题

提 issue 时请附上：

- 操作系统与 VS Code 版本、扩展版本。
- 复现用的最小源文件与输入内容。
- 相关设置（`cpRunner.*`）的实际值，注意隐去个人路径。
- 终端或调试控制台的完整输出。

## 许可

贡献即表示同意以本仓库的 MIT 许可发布。
