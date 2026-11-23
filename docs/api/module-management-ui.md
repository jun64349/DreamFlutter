# 模块管理页面后台契约

适用于 Windows 2.0.0-preview.3，并说明连接 preview.2 后台时的兼容行为。当前顶部「模块管理」打开设置里的「插件」页。独立页面可复用同一套接口和状态处理。单项方法与事件清点见[插件 API](plugins.md)。

## 连接与刷新

复用宿主的 `AgentBackend`，接通后先读取 `plugins.list`。独立客户端按 Core 协议从当前数据目录的 `core.json` 取得端口和令牌，用原生 WebSocket 连接 `ws://127.0.0.1:<port>`，握手发送 `Authorization: Bearer <token>`。后台拒绝带 `Origin` 的握手。每请求用唯一的 `id` 匹配成功或错误应答。安装等操作传的插件 ID 放在 `params.id`。请求 `id` 只用于匹配应答，连接断开后用查询核对操作结果。[Core 连接协议](README.md#连接与报文) · [WebSocket 实现](../../core/src/server.ts)

- 已连接客户端自动收到 `{event: "plugins.changed", id: string}`，无需发送订阅请求。事件只是刷新提示，收到后重新读取 `plugins.list`。`id` 是插件条目 ID。成功同步实测目录总会推送 `id: "experiment-compare"`，即使结果为空或版本没变。安装、启停、卸载实际改变保存状态或挂载状态时才推送。
- 推送可先于发起操作的应答到达。可合并多次刷新，采用最新快照，丢弃旧请求和旧连接的迟到返回。变更方法成功也会返回完整快照，前端可直接采用它或统一重新读取。现有界面在操作成功后统一读列表，并用请求代次避免旧查询覆盖新状态。
- 断线时让运行状态变为未知并禁用操作。每次连接恢复后重新读快照。推送不提供补发或游标，断线前在途的变更可能已完成。超时或断线后先查列表，再根据实际状态决定是否重试。`modules.changed` 刷新模块自身业务数据，与管理目录的刷新分开。

[管理器](../../core/src/dsh/plugins/manager.ts) · [窗口目录状态](../../app/lib/state/desktop_plugins.dart) · [连接与事件分发](../../app/lib/state/agent_controller.dart)

## 列表结构与入口权限

`plugins.list` 无需参数，返回 `{builtinLifecycleVersion?: number, plugins: Plugin[]}`。安装、启用、停用、卸载也返回此结构。用 `Plugin.id` 作为行标识和管理操作参数，有 `module` 声明时用 `module.id` 作为模块导航和 `modules.*` 的 ID。

| 字段 | 类型与用法 |
| --- | --- |
| `id`、`title`、`description` | 字符串。条目标识、显示名和说明。 |
| `kind` | `system` 是内置项，`catalog` 是实测目录项。 |
| `packageName`、`source`、`dshVersion`、`version` | 字符串。包名、来源、当前后台的 DSH 版本、目录里的代码包版本。 |
| `installed`、`installedVersion?` | 是否有安装记录。目录项已安装时带已装代码包版本。内置项的 `installed` 固定为 `true`，省略 `installedVersion`。 |
| `enabled`、`active` | 布尔值。前者是保存的启用偏好，后者表示当前进程已加载。入口和运行状态看 `active`，启停按钮看 `enabled`。 |
| `restartRequired` | 布尔值。记忆的偏好和运行状态不同时为 `true`。已活动的实验对照保存了新版资源、当前进程仍用旧版时也为 `true`。 |
| `module?` | 可选 `{id: string, view: string, settings?: string}`。`view` 是本机原生视图标识，`settings` 是设置分组标识。 |
| `conversation?` | 已启用的产品模块提供的对话能力及其版本。`memoryAvailable` 为当前进程中的实际可用性，学习助手依赖记忆的能力使用它判断是否可发起追问。 |
| `curated?` | 可选 `{availableVersion: string \| null, installedVersion: string \| null, updateAvailable: boolean}`。三者均针对按需资源。未同步出可用资源和未安装资源时对应版本为 `null`。`updateAvailable` 在有可用资源且尚未安装资源或可用版更新时为 `true`。 |

`builtinLifecycleVersion: 1` 表明后台管理工作台 `workbench` 和蝶君 `butterfly`。只有发行组合包含的产品才进入该列表。窗口依据这两行的 `active` 显示入口，只有出现的内置行提供启用、停用。缺少 `builtinLifecycleVersion` 时采用 preview.2 的兼容行为，固定显示工作台和蝶君入口。内置记忆沿用重启后生效的约定。两个预装产品都停用或从发行组合省略时，依次查找最近使用、仍活动且窗口认识的模块，有可进入的模块就打开它，否则直接打开模块管理。

目录包含番茄钟、学习助手、科研资料整理，以及受构建限制的实验对照。用量仪表盘和窗口快捷键也属于可管理的目录项，通过已有页面或快捷键提供功能，省略 `module`。识别 `module` 中的视图标识后，才按 `active` 挂独立入口。当前窗口认识 `pomodoro`、`learning-assistant`、`research-dossier`、`experiment-compare` 四种 `view`，认识前两种 `settings`。未知 `view` 保留管理行并省略该独立入口及设置分组。已知 `view` 搭配缺失或未知 `settings` 时，主页面仍可用，设置省略。[目录定义](../../core/src/dsh/plugins/catalog.ts) · [窗口模块解析](../../app/lib/state/desktop_plugins.dart) · [视图注册](../../app/lib/ui/desktop_module_views.dart)

## 操作与状态转换

| 用户动作 | 请求参数 | 成功结果与状态 |
| --- | --- | --- |
| 读取列表 | `plugins.list`，省略或 `{}` | 返回完整列表。 |
| 同步目录 | `plugins.sync`，省略或 `{}`，也可传 `{directory: string}` | 返回 `{availableVersion: string \| null}`。同步后重新读取列表。 |
| 安装、下载并安装、下载更新、重新安装 | `plugins.install`，`{id: string}` | 返回完整列表。首次安装目录项保存当前代码包版本，默认启用并加载。同一版本重装及更新代码包保留已有启用偏好。按需资源先读取或下载、校验后保存。已活动的实验对照本次更新资源后仍使用原资源，提示重启。 |
| 启用 | `plugins.enable`，`{id: string}` | 返回完整列表。预装产品和已安装且代码版本匹配的目录项立即启用。内置记忆保存 `enabled: true`，重启后生效。蝶君恢复时核对中断动作。 |
| 停用 | `plugins.disable`，`{id: string}` | 返回完整列表。预装产品停止其会话、任务入口，已安装的目录项解除挂载。内置记忆保存 `enabled: false`，重启后生效。保留数据。 |
| 卸载 | `plugins.remove`，`{id: string}` | 返回完整列表。目录项立即解除挂载并删除安装记录。随应用分发的包仍在，当前实现保留已保存的模块数据。 |

后台串行处理变更和同步。重复卸载同一已知目录项返回当前列表。状态已达成的启停通常只返回现状；启用偏好为真但目录项实际没加载时，重新启用可能尝试加载。同一版已安装时，安装仍可能修复挂载或下载新版资源。同步每次重新读取来源并刷新可用版本，没有按请求 ID 去重的约定。[安装与启停实现](../../core/src/dsh/plugins/manager.ts)

## 按需资源与重启提示

- 实验对照只在批准的 Windows x64 构建进入列表。页面可用 `curated` 是否存在决定是否显示同步入口。代码版本 `version`、已安装代码版本 `installedVersion` 与 `curated.installedVersion` 分开显示。
- 默认同步查找应用旁和应用内的 `DreamFlutter-module-feed`，并按发行策略检查批准的发布附件。选择本机发行目录时传绝对路径，只查该目录。取消文件夹选择时结束当前操作。同步读取可用发行信息，资源完整校验在安装期间完成。页面不接受任意下载地址。
- 同步成功且 `availableVersion: null` 表示这次未找到可提供下载的资源。已安装且校验通过的资源仍可离线加载。同步失败保留上次成功取得的目录信息。可用资源较旧时，已安装且可读的新版资源继续使用；需要下载修复且只有旧版来源时会拒绝降级。
- 未装的按需模块在 `availableVersion` 非空后才提供「下载并安装」。已装且 `updateAvailable` 时可提供「下载更新」。已装、偏好启用却未加载且有可用资源时可提供「重新安装」。`restartRequired` 为真时，内置记忆按 `enabled` 提示重启后启用或停用，实验对照提示重启后更新资源。离开页面再回来不等于重启。重启后重新读取列表核对 `active` 和 `restartRequired`。[分发实现](../../core/src/dsh/plugins/curated-distribution.ts) · [现有按钮和状态](../../app/lib/ui/desktop_plugins_panel.dart)

## 页面状态与失败处理

首次读取先显示加载状态。成功后以 `plugins` 列表绘制；只在已成功读取且当前展示结果为空时显示空状态。当前正常的全量列表会包含内置记忆，暂无可下载资源可单独显示在同步区。读取失败显示原因与「重新读取」，此前已有快照可留作参考并暂停过时操作。每次点击期间显示该行或同步区的处理状态，挡住重复点击。接口没有逐项任务进度，等待期间可用不定进度指示。错误按 `error.code` 分流，反馈可使用 `error.message`；重新读取是独立的查询动作。

| 错误码 | 依据与页面反馈 |
| --- | --- |
| `bad_request` | 缺失、空的或类型错误的 `id`，或 `directory` 传空字符串、`null` 等无效值。默认同步时省略 `directory`。 |
| `invalid_params` | 同步路径不符合本机绝对目录格式，或后台未能确认该路径为现有目录。提示重新选择。 |
| `not_found` | 未知或当前构建不可见的插件 ID、对未装项启停、显式目录没有批准的资源文件。提示刷新、安装或换目录，按具体请求处理。 |
| `forbidden` | 尝试安装或卸载内置项。内置行只给出启停操作。 |
| `conflict` | 安装记录的代码版与目录版不匹配时直接启用，或按需下载只找到比已装更旧的资源。提示先安装当前目录代码版或同步适用的资源。 |
| `busy`、`update_validation` | 后台维护或应用更新验证可能暂不接受操作。提示等后台恢复后重新读取。 |
| `unavailable` | 管理器未就绪或正在关闭、当前构建不支持按需同步、还未同步、网络中断、挂载或状态保存失败等。按具体消息提示稍后重试、先同步、换本地目录或查安装。 |
| `hash_mismatch` | 下载或本地发行文件大小与摘要校验失败。提示更换发行目录或重新下载。资源更新失败时继续以最新列表显示原有安装状态。 |
| `unknown_method`、`internal` | 后台缺少该方法，或发生未预期的异常。展示功能当前不可用或操作失败，并允许重新读取状态。连接中断或请求超时由客户端捕获，先刷新再决定是否重试变更。 |

## 报文示例

请求直接使用 `method` 与 `params`。下面展示读列表、默认同步及相关推送，以及尝试卸载内置记忆的结果。每行是一条独立的 WebSocket 消息。

```jsonl
{"id":"p1","method":"plugins.list","params":{}}
{"id":"p2","method":"plugins.sync","params":{}}
{"event":"plugins.changed","id":"experiment-compare"}
{"id":"p2","result":{"availableVersion":"1.0.1"}}
{"id":"p3","method":"plugins.remove","params":{"id":"memory"}}
{"id":"p3","error":{"code":"forbidden","message":"内置记忆只支持启用或停用。"}}
```

列表应答的 `result` 包含完整的 `plugins` 数组。下面是实验对照安装后的实际条目，代码包为 1.0.0，资源为 1.0.1。

```json
{
  "id": "experiment-compare",
  "title": "实验对照",
  "description": "输入两组重复测量，比较均值、变化幅度与原始数值。",
  "packageName": "@dreamflutter/dsh-experiment-compare",
  "source": "梦蝶适配",
  "dshVersion": "0.2.2-rc.5",
  "kind": "catalog",
  "version": "1.0.0",
  "installedVersion": "1.0.0",
  "installed": true,
  "enabled": true,
  "active": true,
  "restartRequired": false,
  "module": {"id": "experiment-compare", "view": "experiment-compare"},
  "curated": {"availableVersion": "1.0.1", "installedVersion": "1.0.1", "updateAvailable": false}
}
```

通过隔离数据目录实测的请求参数、完整应答和相关推送可直接用作前端样本。[Windows 预览版 WebSocket 实录](examples/module-management.preview.2.json)

## 可复跑的证据

从 `core` 目录用项目 Node 24.9+ 执行，涵盖认证 WebSocket、安装启停卸载、记忆重启生效、资源损坏和保留旧资源、API 登记。契约测试使用独立数据目录和合成模型。[插件契约](../../core/test/dsh-plugins.test.ts) · [资源分发契约](../../core/test/curated-plugins.test.ts) · [API 清点](../../core/test/api-inventory.test.ts)

```powershell
node scripts/run-tests.mjs test/dsh-plugins.test.ts test/curated-plugins.test.ts test/api-inventory.test.ts
```

前端可从 `app` 目录分别运行下列检查，复用现有插件管理面板和真实桌面入口。Windows 集成测试需要可用的本机 Core 与项目 Flutter。[窗口组件测试](../../app/test/desktop_modules_test.dart) · [Windows 模块导航验收](../../app/integration_test/v20_module_navigation_test.dart)

```powershell
flutter test --no-pub test/desktop_modules_test.dart
flutter test --no-pub -d windows integration_test/v20_module_navigation_test.dart
```
