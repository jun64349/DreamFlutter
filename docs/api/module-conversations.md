# 模块对话接口

适用于从 Preview 3 派生的 Windows 纯净版。后台按「模块 ID + 资源 ID」保有一条独立对话，运行时切换和后台重启都沿用同一个会话 ID。[当前接口回归](../../core/test/module-conversations/platform.test.ts) · [宿主契约](../architecture/module-capabilities.md)

## 发现和访问

`plugins.list` 的启用产品模块带可选的 `conversation` 字段。

| 字段 | 含义 |
| --- | --- |
| `version` | 会话接口版本，当前为 `1`。 |
| `runtime` | 当前运行时的 `{id, version}`。 |
| `protocol?` | `custom` 表示产品有专用会话接口，使用 `modules.contracts` 中登记的方法。省略时使用本文的宿主通用接口。 |
| `defaultResourceId?` | 产品对话的固定资源 ID，宿主通用对话默认使用 `module`。 |
| `memory?` | `optional` 或 `required`。声明 required 的助手缺少记忆时暂停发送，已有资料仍可打开。 |
| `memoryAvailable?` | 当前后台可读写记忆。「模块管理」的记忆插件启停在后台重启后生效，`settings.memoryEnabled` 即时生效。收到 `settings.changed` 或 `plugins.changed` 后重读目录和能力。 |
| `rejectedRuntime?` | 最近未通过校验的候选 `{id, version, reason}`。当前运行时见 `runtime`。 |

工作台和蝶君可用固定资源 ID `module` 打开宿主分配的模块对话。工作台原有交谈和蝶君交办仍沿用各自的协议。后续产品如需按书籍、报告或任务保留上下文，应在自己的目录声明并验证资源 ID。

Super Agent Team 使用专用的固定会话、任务和事件接口。参见[团队协议](super-agent-team.md)。

通过已认证的本机 WebSocket 调用。模块 ID 来自已启用的产品目录，资源归属由模块后台核对。后续操作同时传 `moduleId`、`sessionId`，宿主从会话回查资源。ID 越权或已删除的资源返回 `not_found`。已认证的桌面进程可以调用所有活动模块公开的方法，模块或运行时自己的上下文能力由宿主绑定到其资源。[连接与报文](README.md#连接与报文)

## 方法

下列方法的「会话参数」是 `{moduleId: string, sessionId: string}`。

## modules.conversation.open
<!-- api:method -->

参数为 `{moduleId, resourceId}`。创建或恢复资源对话，返回快照。打开无模型请求。

## modules.conversation.send
<!-- api:method -->

参数为 会话参数及 `{turnId, text, images?}`。接受问题并返回快照。一个会话同时运行一轮。重连后重发使用原 UUID v4，后台识别已收到的轮次。

## modules.conversation.cancel
<!-- api:method -->

参数为 会话参数及 `{turnId}`。请求停止指定轮次，等待该轮收尾后返回快照。取消已结束的轮次返回当前快照。

## modules.conversation.toolResult
<!-- api:method -->

参数为 会话参数及 `{turnId, eventId}`。`{version, moduleId, sessionId, turnId, id, kind: "tool", name, historyVersion, event}`。打开原工具结果只读取已保存事件，`event` 为 DSH 记录。

## modules.conversation.attachment
<!-- api:method -->

参数为 会话参数及 `{attachmentId}`。`{version, mimeType, base64}`。只有本会话用户消息关联的图片可读取。

## modules.conversation.memory.list
<!-- api:method -->

参数为 会话参数及可选 `{query}`。`{version, items}`。查询经宿主绑定的当前模块和资源，包含允许共享的个人记忆。

## modules.conversation.memory.snapshot
<!-- api:method -->

参数为 会话参数及可选 `{query}`。`{version, moduleId, sessionId, resourceId, text}`。按聊天注入使用的同一规则选取记忆，全程在本地读取。

## modules.conversation.memory.remember
<!-- api:method -->

参数为 会话参数及 `{content, kind?, scope?, resourceOnly?}`。`{version, item}`。只用于用户明确触发的保存。

`send.text` 去掉首尾空白后最多 4,000 字符。`images` 是可选的 `{mimeType: string, data: string}[]`，`data` 为 Base64，最多四张图，编码合计最多 12,000,000 字符。图片沿用 DSH 的格式、大小和尺寸校验。会话快照携带 `attachmentId` 与 `mimeType`，用 `attachment` 取实际内容。

记忆项包含 `id`、`content`、`kind`、`scope`、`resourceOnly` 和 `updatedAt`。显式个人偏好及个人背景默认设为共享，其余默认保存在本模块。`scope: "module", resourceOnly: true` 把新记忆限于当前资源。对话归档保存真实用户输入和助手回复。长时记忆只在有权限且可用时加入本次模型请求，系统记忆片段不写入消息和工具历史。

| 错误 | 出现情形 |
| --- | --- |
| `bad_request` | 参数缺失或无效，例如非法 UUID、超长问题、非法记忆类别。 |
| `not_found` | 模块资源、会话、旧轮次、工具事件或图片与请求的所属标识无法对应。 |
| `unavailable` | 模块未启用、所需记忆不可用或调用了停用的记忆功能。 |
| `busy` | 同一会话已有另一轮在执行，或宿主正在维护。 |
| `conflict` | 同一 `turnId` 被用于不同问题。 |

`send` 的成功应答表示后台已接收本轮。模型报错、超时、工具循环达到限制和运行中图片校验失败放在终态快照的 `lastTurn.error`。

## 快照、流式事件和重连

快照字段为 `{version, moduleId, resourceId, sessionId, revision, messages, activeTurnId, lastTurn}`。`activeTurnId` 为当前运行轮次或 `null`。`lastTurn` 为 `null` 或最近结束的 `{turnId, status, error?}`，状态包括 `completed`、`cancelled`、`failed`。`messages` 每项含 `{id, turnId, role: "user" | "assistant", text}`，可选的 `attachments` 指向图片，`toolResults` 提供原结果的 `{eventId, name}`。正在回复的文本也会进入快照。

| 事件 | 结构 |
| --- | --- |
| 文本更新 | `{event: "module.conversation", version, moduleId, resourceId, sessionId, turnId, revision, kind: "delta", text}`。每次都是本轮截至当前的完整回复文本。 |
| 轮次结束 | 同上基本字段，`kind: "finished"`，携带 `snapshot` 而省略 `text`。 |

接收 `open`、`send` 或 `cancel` 的连接自动订阅对应会话。前端按会话和轮次过滤推送，查阅组件可使用快照版本忽略迟到消息。流式更新和终态的 `revision` 在同一会话内递增，数值不可跨会话比较。重连后用原 `resourceId` 重新 `open`。进程退出时已经持久化的消息、工具回执和图片仍可找回；未收尾的轮次记作失败，用户可继续提问，后台不自行重新执行旧工具。

## 模块后台直接使用

模块包在 `apply(ctx, host)` 由宿主取得 `ModuleHost.conversations`。在模块启用后调用。`apply` 阶段可以保留句柄，运行时及模块服务尚待挂载。无专用适配的包传固定资源 ID `module`。报告、学习资料或需要独立历史的任务，在包内校验对应的资源 ID。模块停用、卸载或重新挂载时，旧实例的句柄失效，运行中的轮次随停用收尾。启用后的新实例可用原资源 ID 找回历史。

```ts
const { sessionId } = await host.conversations.open("module");
const turnId = randomUUID();
const task = host.conversations.run({ sessionId, turnId, text: userRequestedPrompt });
// 模块现有的停止动作可以调用 await host.conversations.cancel(sessionId, turnId)。
const { turn, snapshot } = await task;
```

从 `node:crypto` 导入 `randomUUID`。同一轮重试沿用原 UUID v4。`run` 等指定轮次的持久化终态，`turn` 带 `status` 与可选 `error`，`snapshot` 是当前完整会话。`send` 接受问题后即返回，可再用 `snapshot(sessionId)` 检查进度。`memory.snapshot(sessionId, query?)`、`memory.list(sessionId, query?)` 和 `memory.remember(sessionId, input)` 沿用相同范围。只有用户明确发起保存时调用 `remember`。

句柄本身绑定模块和当前挂载实例，没有跨模块参数或桌面连接令牌。宿主查验资源与会话的归属，使用与窗口共用的工具、权限、记忆依赖和持久化流程。打开会话或读取快照无需请求模型。`host.llm.complete` 仍可用于一次性生成，它没有这些会话语义。

## 运行时绑定与回退

模块可在发行包 `package.json` 的 `dreamflutter.conversation.runtime` 声明 `{id, version}`。发行装配在 Core 启动前用 `ModuleConversations.registerRuntime` 注册指定实现。默认实现为本机 DSH AgentLoop，沿用渠道模型和用量账本。费用关联稳定的会话 ID、轮次 ID，以及 `module:<模块 ID>`。默认模块对话没有业务工具。需要访问业务资料的工具由模块提供，访问范围限定在本次会话授权的资源。

候选校验会核对接口版本、已存数据版本、图片兼容性和各已有会话的历史投影。候选可以提供只读的 `validateReplay` 来验证自身能接收该投影。校验不请求模型、不执行工具，也不写旧历史。当前模块有运行中追问时先结束该轮，其他模块继续使用各自的运行时。候选校验或设置写入失败时保留当前版本并记录原因。当前版本或拒绝状态实际改变时发出 `plugins.changed`，窗口重新读取 `plugins.list`。此次兼容门针对随包声明的可信实现，模型渠道的在线可用性由实际请求核对。

原始工具记录和图片保存在原会话。新版接受的历史工具只作已完成的原调用与结果复现；它不认识的结果会转成带原会话 ID、事件 ID 和工具名的只读历史文本。已经完成的历史工具不会重跑。新运行时保留旧记录的查询入口。
