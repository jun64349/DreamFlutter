# 产品模块基础能力与联动接口

适用于 Windows 2.0.0-preview.3。工作台、蝶君及目录中有独立页面的模块都遵守本约定。开发者通过宿主获得本地 DSH 的 Agent 循环、运行时和记忆管理。模块可以使用自己的报告、书籍或任务作为会话资源，也可以使用宿主分配的模块级资源。页面可采用阅读助手、任务面板、计时器等形式。仅打开页面或查询契约不会生成模型请求。

## modules.contracts
<!-- api:method -->

认证 WebSocket 请求，参数为 `{}`。返回 `{version:1,lifecyclePhases:string[],turnStates:string[],modules:Product[]}`。目录收录当前发行组合中可发现的产品，同时列出已安装和待安装条目。仪表盘、快捷键等附加插件与系统记忆在 `plugins.list` 中管理。工作台或蝶君由开发者从本次发行中移除后，当前发行的产品目录也会省略它。

| Product 字段 | 开发端读取方式 |
| --- | --- |
| `id, version, contractVersion` | 使用稳定模块 ID 关联状态。产品版本和接口版本分别比较。本版契约为 1。 |
| `lifecycle` | 包含 `installed,enabled,active,restartRequired,phase`。phase 为 `not-installed`、`disabled`、`active` 或 `unavailable`。导航按实际 active 决定，等待重启同时读取 restartRequired。 |
| `foundation.agentLoop` | 含版本、状态、资源类型、打开/发送/取消方法及流式事件名。通用资源使用固定 ID `module`。科研按已保存报告 ID、学习按已保存资料 ID。 |
| `foundation.runtime` | 含版本、状态、`configuredBy:"distribution"` 与生效的 `selection:{id,version}`。未装配时 selection 为 null。模块包可指定实测的实现。拒绝某一候选的详情见 `plugins.list` 的 `conversation.rejectedRuntime`。 |
| `foundation.memory` | 版本、状态、dependency、snapshot、scopes 和可用方法。默认 optional 表示已挂接，记忆关闭时主体功能仍可使用。学习资料的追问明确声明 required。共享个人偏好/资料、模块私有和单份资源私有分别授权。 |
| `interfaces` | 每个产品保留 state、commands、settings、tasks、recovery、events、navigation、data、links、business 字段。读取别人提供的数据应看 data 和 links。业务查询的返回只供归属模块及授权桌面窗口消费。 |
| `interfaces.data` | `{version:1,visibility:"module",exports:string[],imports:string[]}`。空数组表示未开放该方向；一个 schema ID 含命名空间及主版本，例如 `dreamflutter.study-material@1`。 |
| `interfaces.links` | 跨模块预览与写入的公开入口。双方应同时活动且一个导出、另一个接收相同版本的 schema。`plugins.list` 产品行也返回相同的 `dataInterfaces`，供界面显示可用动作。 |

方法组的 `available` 表示已装配并有适配实现，`inactive` 表示产品未运行；`reserved` 表示该类接口预留，当前实现未提供方法。基础能力的 `unavailable` 表示提供方暂不可用。host 的 `plugins.changed` 跨产品有效；模块自身的数据推送和会话推送分别订阅。支持新模块时优先读取契约，识别到能处理的版本和视图后再显示入口。

`foundation.agentLoop.status` 为 `available` 表示运行循环已装配。发问前也要读取 `foundation.memory`。`dependency` 为 `required` 且 `status` 并非 `available` 时，暂停依赖记忆的功能，继续提供原文、位置和业务记录。记忆插件启停需重启，设置 `memoryEnabled` 的变化即时生效。收到 `settings.changed`、`plugins.changed` 或连接恢复时重新读取 `modules.contracts`。

### 业务字段

`interfaces.business` 按产品声明业务状态和数据。新模块只需在 `dreamflutter.interfaces.business` 写本产品的字段，通用对话、运行时、记忆与跨模块协议由宿主提供。

| 字段 | 含义 |
| --- | --- |
| `version`, `status` | 业务元数据目前为版本 1。`status` 取 `available`、`inactive` 或 `reserved`，与产品启停和声明是否存在有关。产品未启用时仍可读取声明。 |
| `states` | 每项给出 `method`、返回中的 `field` 路径、可能的 `values` 和说明 `docs`。例如番茄钟用 `modules.state` 的 `status` 区分 idle、running、paused、completed。 |
| `actions` | 每项给出 `method`、请求中的 `selector`、该接口支持的业务动作或选项 `values` 与说明 `docs`。`selector: null` 和 `values: []` 表示该动作由独立方法名决定。 |
| `records` | 每项给出提供记录的 RPC 或事件 `method`、可读的核心 `fields` 路径及说明 `docs`。一个多用途 RPC 可能按动作返回不同记录，条件字段或字段的空值以对应业务说明为准。 |
| `docs` | 本产品参考说明的锚点列表。所有文档路径均相对 `docs/`。 |

路径中的 `[]` 表示数组中的每项。例如 `records[].status` 指每条记录的状态。某类字段未使用时返回空数组；全部业务字段为空时状态为 `reserved`。业务元数据帮助开发者找到调用和字段说明。调用的权限、数据归属与参数校验仍由对应 RPC 执行。

## 从状态到数据

| 环节 | 接口与数据 | 恢复与错误处理 |
| --- | --- | --- |
| 发现、安装、激活与停用 | `plugins.list`、`modules.contracts`、产品 lifecycle | 在启停成功、`plugins.changed`、连接恢复后重读目录。闲置、已停用、候选被拒绝和本地数据丢失是不同状态。 |
| 打开业务资料 | 读取接口声明中的 state/commands；使用业务资源 ID 打开对话，保留会话和模块归属 | 来源模块检查资源存在且归本模块。删除、停用后可能返回 not_found 或 unavailable。 |
| 输入、流式输出、工具、停止 | 会话 ID、轮次 ID、revision、累计正文、工具事件 ID、当前轮和上轮终态 | 按 revision 合并应答和推送；重连读取快照；停止只取消指定轮。原始工具结果按事件读取。 |
| 记忆检索、记住、快照 | 经同一会话绑定到模块与资料，按范围读写。快照绑定本次问题 | 模块私有信息由后台隔离。依赖 required 的助手暂停时，资料、位置和业务记录仍可读取。 |
| 模块任务与外部动作 | tasks 与 recovery 分别列出业务 RPC；蝶君的恢复项包含操作身份、工具与待核查原因 | 有回执的步骤直接续跑；待核查时只确认相应的一项。没有任务的模块用空列表保留位置。 |
| 更新、兼容检查和回退 | 契约版本、模块版本、数据版本、运行时版本独立。管理页读取上次生效版本和候选失败原因 | 未知的附加字段可跳过。不支持的主版本、非活动目标和未声明的导入导出要拒绝。 |
| 用户选择跨模块传递 | 先预览可传的资料，用户确认后提交票据，目标返回自己的资源 ID | 票据属于本次窗口连接，期限五分钟。重连、版本不匹配、资料变更时重新预览。 |

会话的逐字段定义和示例见[模块对话契约](module-conversations.md)。预装模块、状态与恢复接口见[模块管理契约](module-management-ui.md)。

## modules.links.preview
<!-- api:method -->

参数是 `{sourceId,targetId,resourceId,schema}`，均为字符串。校验两个已启用的模块、源资源和双方登记的同版本数据格式。成功返回 `{version:1,sourceId,targetId,resourceId,schema,ticket,expires,data}`。`expires` 为 Unix 毫秒。调用只读取将要传递的内容。一个连接最多保留 32 个票据。前端应展示返回的 `data`，用户确认后再提交。

本版示例由科研报告导出 `dreamflutter.study-material@1`。字段为 `title`（最多 120 个 UTF-16 代码单元）及 `text`（最多 30,000）。内容包含问题、报告发现、引用文件与行号、报告范围及来源报告 ID。长标题生成适合学习资料的短标题，完整问题保留在正文。超过目标格式容量时返回 incompatible，保留原报告。学习助手会将同一份内容保存为一条资料。

## modules.links.apply
<!-- api:method -->

参数为 `{ticket:string}`。宿主重新检查来源、目标、活动实例和资料内容，成功返回 `{version:1,moduleId,resourceId,schema}`。窗口可据此打开目标模块的对应资料。已有版本的内容完全相同，再次提交返回同一条学习记录。取消预览直接关闭窗口，无须发送 apply。

| 错误码 | 窗口处理 |
| --- | --- |
| `bad_request` | 补齐必要字段。 |
| `not_found` | 原报告已删除或资源 ID 不存在，刷新来源。 |
| `unavailable`、`busy` | 模块停用或进入维护，刷新当前状态。 |
| `incompatible` | 方向、数据版本或字段容量不兼容，不显示无法执行的动作。 |
| `expired` | 换了连接、超时或票据失效，请重新预览。 |
| `conflict` | 模块经历重新挂载或内容已变更，请让用户查看新内容。 |

## 开发者新增模块

1. 在模块目录中声明稳定 ID、视图、资料范围和要用的业务方法。普通 DSH 插件可组合为一个产品。没有专用会话适配时，宿主提供通用会话、可替换运行时及已绑定的模块记忆。模块决定是否显示聊天、使用侧边助手或在任务中调用这些能力。后台任务通过宿主注入的 `ModuleHost.conversations` 调用，句柄绑定本模块身份。见[会话开发指南](module-conversations.md)。
2. 若要使用自己的资料作为上下文，实现 `DesktopModule.conversation.resource(resourceId)`。在模块后端核对真实资料，注册限定在当前资料的工具。在 `dreamflutter.interfaces` 写明 resource、记忆依赖以及该模块的命令、任务、设置、恢复和事件。方法的输入、输出、错误、归属与持久化规则写入相应业务 API 文档。
3. 要和其他模块传数据，由来源声明 `exports`、目标声明 `imports`。两个模块各自在 `DesktopModule.links.formats` 注册相同的版本与字段结构，并实现 `links.export` 或 `links.import`。新增格式随模块或共享契约交付。请测试两个端点和错误返回。来源只导出用户选定的业务数据。其他模块的私有存储、记忆快照、运行时对象及全局设置不随之传递。
4. 即使本版没有专用页面、任务或联动，也要保留统一字段并标注 reserved 或空列表。发布前验证停用、取消、重连、升级失败以及相邻模块仍能工作。受信任的桌面窗口持有本机 Core 令牌；模块日常使用宿主注入的能力。目录及联动协议是装配和数据边界，发行时仍须审查同进程原生插件代码。

### 登记数据格式

`ModuleDataFormat` 包含 `id`、`fields`、`maxBytes` 和 `validate`。ID 采用 `命名空间.格式@主版本`。`fields` 只列出公开字段。用 `true` 接收标量，用对象描述嵌套字段，用单元素数组描述每一项。比如 `{ readings: [{ elapsedMs: true }] }` 会保留 `readings` 中各项的 `elapsedMs`。宿主丢弃未列出的字段，比较两端的字段结构，检查序列化后的 UTF-8 大小，并用两端的 `validate` 核对数据类型、必填项和业务范围。约定变化且不向后兼容时登记一个新主版本。[学习资料格式实现](../../core/src/dsh/contracts/study-material.ts)

`links.export(schema, resourceId)` 读取来源。`links.import(schema, data, transferId)` 接收经过核对的投影，返回 `{resourceId}`。同一票据重复提交使用已登记的回执。新预览或重启后，同一来源、目标、资源、版本与内容会得到相同的 `transferId`。模块应随目标数据保存此键或使用等价的内容去重，保证重试使用同一目标资源。导入成功前不向窗口返回回执。

示例中的报告 ID 和票据来自隔离测试档案。联调时用当前资料的 ID 发起预览，再用同一连接拿到的新票据提交。[真实发现与联动报文](examples/module-interfaces.preview.3.json) · [WebSocket 回归](../../core/test/api-contract/module-interfaces.test.ts)
