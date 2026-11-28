<p align="center">
  <img src="docs/design/assets/butterfly.svg" width="112" alt="DreamFlutter 蝴蝶标志">
</p>

<h1 align="center">DreamFlutter · 梦蝶</h1>

<p align="center">
  一个住在你电脑里的个人 AI Agent 平台：<br>
  <b>工作台</b>陪你在本机文件夹里干活，<b>蝶君</b>在自己的工作空间里独立推进任务，<b>模块管理</b>按需装卸独立能力套件。
</p>

<p align="center">
  <img alt="platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11-4a6fa5">
  <img alt="ui" src="https://img.shields.io/badge/UI-Flutter%20Desktop-02569B">
  <img alt="core" src="https://img.shields.io/badge/core-Node.js%2024%20%2B%20DeepSeek%20Harness-3c873a">
  <img alt="sandbox" src="https://img.shields.io/badge/sandbox-Windows%20AppContainer-6e4a9e">
  <img alt="status" src="https://img.shields.io/badge/version-2.0.0--preview.5-ca704d">
</p>

> DreamFlutter is a local-first AI workspace and modular agent platform for Windows. Its Flutter desktop app runs DeepSeek Harness and Cordis on Node.js 24+. It ships with Workbench (local folders), Diejun (isolated Windows AppContainer workspace), shared memory/ledger services, module management, and an installable **Super Agent Team** suite (`2.0.0-preview.5`). Model-assisted tasks use the providers you configure locally.

<p align="center">
  <img src="docs/design/assets/readme-workbench.jpg" width="49%" alt="工作台：在本机文件夹里整理周报">
  <img src="docs/design/assets/readme-butterfly.jpg" width="49%" alt="蝶君：按目标推进一件事">
</p>

## 当前进展：Windows 2.0.0-preview.5

当前分支 `codex/clean-platform` 已完成从 1.0 到 **2.0 模块化平台**的迁移（版本号 `2.0.0-preview.5+37`），重点包括：

- **统一后台基座**：内置 **DeepSeek Harness（DSH）** 与 **Cordis** 插件系统，工作台、蝶君与独立产品模块默认共用 Agent 循环、运行时替换、记忆快照、账本与安全审批；1.0 旧会话仍保留只读查看与另开续聊。
- **蝶君原生工作空间**：Windows 版蝶君不再依赖 WSL2/Linux，改为直接运行在随包提供的 **Windows AppContainer** 原生工作空间中，支持读写边界、离线/联网切换与退出清理。
- **模块化管理与「超级 Agent 团队」**：从左栏「模块管理」可按需安装、启停内置套件。目前随包提供首个完整套件 **超级 Agent 团队（`super-agent-team`）**：
  - **总协调对话**：固定对话条（支持右侧/底部停靠切换与拖拽调尺寸），支持剪贴板截图粘贴（含 BMP 自动转 PNG）、图片内嵌与放大预览、以及 PDF/Word/Excel/PPTX 全文导入。
  - **团队现场**：俯视办公沙盘与关系图，实时呈现总协调、并行执行者、子工单依赖与巡检告警；支持单任务暂停/继续/取消、故障核查（`needs_recovery`）与带原资料重试失败工单，并可从成果直接回查原文与执行者原话。
  - **分角色设置**：在「设置 › 模块 › 超级 Agent 团队」中为总协调、执行者、研究任务与编程任务分别设定模型、思考深度与上下文预算，以及最大并发工位与轮次上限。
- **干净卸载与安装修复**：完善 Windows 交互卸载入口与后台清理逻辑，卸载时可选保留数据，支持中途取消并安全收尾。

相关说明：[Preview 5 修正说明](docs/releases/v2.0.0-preview.5.md) · [Preview 4 试用说明](docs/releases/v2.0.0-preview.4.md) · [超级 Agent 团队接口](docs/api/super-agent-team.md) · [模块开发与接入指南](docs/design/plugin-frontend-adaptation.md)

## 已发布的 1.0 预览版（Releases）

如果你只是想直接下载此前公开发布的安装包体验基础功能，可前往 [Releases](https://github.com/jun64349/DreamFlutter/releases) 获取 **1.0 预览版**（`v1.0.0-preview.2`）的 `DreamFlutter-Installer.exe`（2.0.0 系列目前仍在本地打预览包与内测验证中，尚未推至 Releases）：

1. 双击安装器，选一个安装位置（默认在你的用户目录下，不需要管理员权限），装好约 660 MB。
2. 第一次打开是设置向导：起个称呼、选数据放哪儿、接上一个模型（支持 DeepSeek、GLM、Kimi、MiniMax、OpenAI/Anthropic 兼容中转等；需要你自己在模型服务商处准备密钥）。
3. 左下角的「入门 5 课」会手把手带你走一遍，十课图文课本在 设置 › 关于与更新 › 使用说明，也可以在仓库里读：[docs/guide](docs/guide/README.md)。
4. 1.0 预览版中的蝶君使用 WSL2 沙箱（点「建立沙箱」由程序自动配置）；**2.0 分支起 Windows 版已全面切换为免 WSL 的 Windows AppContainer 原生工作空间**。

## 为什么做它

现在的 AI 助手大多住在网页里：聊完就散，记不住你，碰不到你的文件，也说不清钱花在哪儿。DreamFlutter 想做的是一个**装在自己电脑上、数据归自己、能长期合作**的 Agent 平台：

- **本机优先**：会话原文、记忆、设置、账本都放在你选的数据目录里，可备份、可搬迁、可恢复；模型密钥由你自己提供，本机加密保存。
- **多形态协作关系**：工作台在你的文件夹里动手，改文件、运行程序前按安全策略确认；蝶君在隔离沙箱（2.0 Windows 为 AppContainer，1.0 为 WSL2）里自主干活；超级 Agent 团队由总协调按需拆解并派出多个执行者协同交付。
- **说得清楚**：每次模型请求都记账（金额标明是实际、估算还是缺失）；记忆的每次写入、修改、遗忘都有日志，能撤销；团队任务的每一份资料、每一次执行与成果都有可追溯编号与校验值。
- **零基础也能上手**：入门 5 课在真界面里跟着做，练习用的文件程序准备好；首页给出「帮我写一张请假条」这类一点就填的示例。

## 主要能力

| 方向 | 能做什么 |
|---|---|
| **Agent 运行时** | 内嵌 **DeepSeek Harness（DSH）** 与 **Cordis** 插件体系，多会话并行、关窗后台续跑；流式思考与工具卡片；运行中插话、停止；Agent 主动提问；派子 Agent 并行，花费计入对应运行 |
| **工作台 / 蝶君** | 工作台在本机文件夹执行，自带 rg、fd、uv 与便携 Python；2.0 Windows 蝶君运行在原生 **Windows AppContainer** 工作空间（读写隔离、联网可开关、退出清理），无需安装 WSL2 |
| **模块管理与团队套件** | 统一模块接口与独立侧栏架构，各模块共用运行时、记忆与恢复机制；随包可装「超级 Agent 团队」，支持总协调固定对话、俯视办公沙盘、并行工位、资料溯源与分角色模型配置 |
| **长任务与自主** | 目标按计划一步步推进，有预算和用时，卡住了、要你决定、做完待验收都汇到「等你处理」；日程与巡检；蝶君有性格预设和主动程度，能自己起草规则交你批准 |
| **记忆与上下文** | 三级记忆（短期观察 → 稳定事实 → 长期原则），支持按模块隔离与平台共享区分；到期、反例推翻、矛盾预筛、周期复查；用到 85% 时提前在后台准备压缩 |
| **会话关系** | 分支、复制、回收站；对选中文字开「问一下」侧边对话，不污染主对话，可保存、可带回；无痕对话不落盘；1.0 历史会话保留只读并支持另开续聊 |
| **技能与 MCP** | 技能、任务模板、MCP 服务统一管理，带来源、启用状态、使用次数；Agent 能自己建技能、接 MCP，试过再交你确认；社区导入的默认不信任 |
| **办公与数据** | 随包带好 docx、openpyxl、pptx、pypdf、pandas、matplotlib，并配内置技能与全文导入转换（`files.convert`）；Word/Excel/PPT/PDF 读写、表格批量处理、中文图表 |
| **Git** | 后台 Git 服务和 Agent 工具：状态、差异、提交、分支、历史、撤销，撤销前自动留恢复点；随包带 MinGit |
| **模型与渠道** | 预置 DeepSeek、智谱 GLM 编程套餐、Kimi Code、MiniMax 编程套餐、Kimi 开放平台、OpenCode Go，以及 OpenAI / Anthropic 兼容中转和自定义；模型组按顺序自动换下一个；思考档位和上下文窗口跟着模型走 |
| **语音输入** | 本机识别（SenseVoice，第一次用时下载模型，之后离线），或阿里云在线识别 |
| **费用与用量** | 逐请求账本，按用途分开记（对话、子 Agent、团队、记忆、压缩、标题、看图、搜索）；账户余额、套餐用量、本机估算分开显示；日预算和月预算 |
| **安全与卸载** | 工具调用三档审批；敏感路径分「拒绝 / 需确认 / 允许」三类；PowerShell 命令保守判断；日志脱敏与本地审计日志；干净卸载支持暂停后台、安全清路径与保留用户数据 |
| **外观** | 文学、极简的界面语言；名作主题集（十二幅名画配色，白天和夜里可分别选）；橙色蝴蝶标志随主题变色 |

## 架构

```mermaid
flowchart LR
    UI["Flutter 桌面窗口<br/>工作台 / 蝶君 / 超级 Agent 团队 / 等你处理 / 设置"]
    subgraph Core["Node.js 24+ 后台 Core（单实例）"]
        direction TB
        DSH["DeepSeek Harness + Cordis<br/>模块宿主 · 会话运行时 · 插件装配"]
        Mods["内置服务与套件：工作台 · 蝶君 · 超级 Agent 团队<br/>记忆 · 上下文 · 账本 · 安全 · 备份 · 更新 · 卸载 · 语音"]
        DB[("SQLite + 会话 JSONL<br/>数据目录")]
    end
    Win["Windows 原生工具<br/>rg · fd · Python · Git"]
    AC["Windows AppContainer<br/>蝶君隔离工作空间"]
    LLM["模型渠道<br/>DeepSeek / GLM / Kimi / 中转 ..."]
    MCP["MCP 服务"]

    UI <-- "本地带令牌的 WebSocket" --> Core
    DSH --> Win
    DSH --> AC
    DSH --> LLM
    Mods --> MCP
    DSH --- Mods
    Mods --- DB
```

| 目录 | 内容 |
|---|---|
| [`core/`](core) | 后台服务（TypeScript，Node.js ≥ 24.9 直接运行）。入口 `src/main.ts`，模块装配 `src/app.ts`；DSH 宿主与模块包在 [`core/src/dsh/`](core/src/dsh)（含 [`super-agent-team`](core/src/dsh/plugins/packages/super-agent-team)） |
| [`app/`](app) | Flutter Windows 桌面窗口；课本和练习材料在 `app/assets/guide`、`app/assets/practice` |
| [`packages/pi_rpc/`](packages/pi_rpc) | 窗口和后台之间的 Core 通道、消息折叠与兼容层（纯 Dart，可单独测试） |
| [`core/assets/skills/`](core/assets/skills) | 内置技能：总路由、建技能、建 MCP、办公四件套、数据分析、showcard-pro |
| [`tools/installer/`](tools/installer) | 选安装位置的小安装器（原生 Win32），包在 Velopack 安装包外面 |
| [`scripts/`](scripts) | 打包（`package-windows.ps1`）、包体裁剪、许可生成、团队与纯净基线安装验证脚本 |
| [`docs/`](docs) | 设计、路线图、接口说明（[`docs/api`](docs/api/README.md)）、发布说明、入门课本 |

## 当前进度

| 版本 | 主题 | 状态 |
|---|---|---|
| v0.1 – v0.13 | Pi 运行时、多会话、沙箱、记忆、模型与安全、技能/MCP、办公/Git、整体 UI 重做与名作主题集、安装包瘦身到 259 MB 与入门 5 课 | ✅ [v0.8.3](docs/releases/v0.8.3.md) · [v0.12.1](docs/releases/v0.12.1.md) · [安装升级回执](docs/releases/v0.13.1-安装升级验证回执.md) · [性能与包体回执](docs/releases/v0.13.2-性能与包体回执.md) |
| **1.0 preview** | `v1.0.0-preview.1` / `preview.2` 预览版发布与朋友内测 | ✅ [v1.0.0-preview.2](docs/releases/v1.0.0-preview.2.md) |
| V1.1.0 – V1.4.0 | 后台迁至 DeepSeek Harness + Cordis、蝶君迁至 Windows AppContainer、独立模块与官方插件兼容 | ✅ [V1.1.0](docs/releases/v1.1.0.md) · [V1.4.0](docs/releases/v1.4.0.md) |
| 2.0.0-preview.1 – preview.3 | 科研/实验模块、统一模块接口与会话契约、收敛为 Windows 纯净平台基线 | ✅ [preview.1](docs/releases/v2.0.0-preview.1.md) · [preview.2](docs/releases/v2.0.0-preview.2.md) · [preview.3](docs/releases/v2.0.0-preview.3.md) |
| **2.0.0-preview.4 – preview.5** | 接入**超级 Agent 团队**套件（总协调对话、办公沙盘、分角色模型设置、图文导入与溯源）及 Windows 卸载修复 | 🦋 进行中 · [preview.4](docs/releases/v2.0.0-preview.4.md) · [preview.5](docs/releases/v2.0.0-preview.5.md) |

完整计划见 [roadmap](docs/roadmap.md)，开发与交接最新状态见 [HANDOFF](docs/HANDOFF.md)。

## 怎么开发出来的：多个 Agent 协作

这个项目本身就是一次人和多个 AI Agent 的长期协作：

- **用户**：提需求、定产品决策、亲自做每个版本的安装实测。
- **Claude**：设计、写大部分代码、复核和验收，把版本拆成编号任务派给执行窗口。
- **Codex**：多个并行的执行窗口，按任务卡实现、跑门禁、留证据。
- **Antigravity**：做调研（官方规范、社区方案、体积实测）与协作同步。

每个版本都走同一套流程：调研 → 决定备忘 → 分波派工 → 施工 → 单元测试与契约回放 → 本机/真实模型验证 → 打候选包 → 在独立目录实装走安装/对话/卸载验证 → 交用户实测。

相关文档：[开发规范](docs/dev-guide.md) · [全场景测试清单](docs/testing/scenarios.md) · [v1.0 收敛说明](docs/history/v1.0-convergence.md) · [交接文档](docs/HANDOFF.md)

## 从源码运行

需要：Windows 10/11、Node.js ≥ 24.9、Flutter 3.47+、Visual Studio 2022 生成工具（C++ 桌面工作负载），并开启 Windows「开发人员模式」。蝶君直接使用随包集成的 Windows AppContainer 原生工作区，无需额外安装 WSL2。

```powershell
# 后台
cd core
npm ci
npm test
npm run typecheck

# 窗口
cd ../app
flutter pub get
flutter test
flutter analyze
flutter run -d windows
```

协议层：进入 `packages/pi_rpc`，先 `dart pub get`，再 `dart test -x integration`。打 Windows 安装包用 `scripts/package-windows.ps1 -UpdatePackage`（输出到 `dist/`，需要 Velopack）。程序随附 Node、DeepSeek Harness、搜索工具、便携 Python 和 MinGit，本机语音模型可在设置中下载。

## 文档导航

- 总目录：[文档总目录](docs/README.md) · [开发交接](docs/HANDOFF.md)
- 上手：[入门课本](docs/guide/README.md)（十课，必修前五课在程序里跟着做）
- 设计与模块开发：[交互设计](docs/design/interaction-design.md) · [架构](docs/architecture/architecture.md) · [模块能力约定](docs/architecture/module-capabilities.md) · [DSH 插件接入 Flutter 指南](docs/design/plugin-frontend-adaptation.md) · [超级 Agent 团队接入](docs/design/super-agent-team-frontend.md) · [记忆设计](docs/architecture/memory-design.md) · [长任务设计](docs/architecture/long-task-design.md) · [安全](docs/architecture/security.md) · [设计语言](docs/design/design-language.md) · [品牌](docs/design/brand.md)
- 接口：[接口总览](docs/api/README.md) · [统一模块接口](docs/api/module-interfaces.md) · [超级 Agent 团队接口](docs/api/super-agent-team.md)
- 调研与发布：[`docs/research/`](docs/research) · [`docs/releases/`](docs/releases)

## 致谢

- DeepSeek Harness（`@deepseek-ai/dsh-*`）与 `@deepseek-ai/cordis`；以及用于兼容历史会话的 [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)（`@earendil-works/pi-coding-agent` / `pi-ai` / `pi-mcp`）
- [Flutter](https://flutter.dev)、[Velopack](https://velopack.io)、[MinGit](https://github.com/git-for-windows/git)、[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)（SenseVoice），以及随包分发的第三方组件（应用「关于」页列出全部许可）
- 管理页参考了 RikkaHub 的技能 / MCP 设计；展示技能基于 Showcard

---

<p align="center"><sub>庄周梦蝶，不知周之梦为蝴蝶与，蝴蝶之梦为周与。</sub></p>
