# Super Agent Team 后端接口 v1

Windows 本地团队模块。插件和模块 ID 均为 `super-agent-team`。模块的会话资源为 `module`，团队固定会话 ID 为 `team-router`。这个会话使用团队专属动作。接口发现走 `modules.contracts`，连接与认证沿用[桌面 WebSocket 协议](README.md#连接与报文)。[给前端 Agent 的接入说明](../design/super-agent-team-frontend.md) · [报文样例](examples/super-agent-team.json)

## 安装和可用性

从 `plugins.list` 取得随包目录，调用 `plugins.install {id}`，用返回目录或重读结果的 `active` 决定能否访问。已安装模块使用 `plugins.disable / plugins.enable`，可选模块可 `plugins.remove` 并重新安装。停用和移除保留模块资料，停止活动执行。普通后台重开或重新启用会恢复有回执、可续跑的工作。用户主动暂停的任务等用户点继续。记忆停用时保留对任务、会话和成果的读取，派活与恢复执行返回 `unavailable`。本版通用 `modules.conversation.*` 不提供另一个入口。模块选用本地 DSH，实际推理由用户已配置的模型提供。

## modules.state

参数为 `{id:"super-agent-team"}`。`modules.action` 的 `open` 返回同样的对象。所有时间为 Unix 毫秒。首次打开与重新连接均可读取。

| 字段 | 用途 |
| --- | --- |
| `version, sessionId, cursor` | 当前协议为 1。固定对话 ID 和这份快照包含的最后一个事件序号。 |
| `availability` | `{available,reason?}`。关注记忆可用性，模块安装和激活状态另见插件目录。 |
| `tasks` | `id,title,instructions,status,priority,generation,dependencies,inputArtifactIds,sourceIds,sourceMessageId?,parentTaskId?,parentAttemptId?,limits,usage,createdAt,updatedAt`，以及可选的 `summary,error,failedDependencyId,pauseReason,autoResume`。任务编号跨暂停、重试和换执行者保持稳定。较大的 priority 先领到空闲席位。 |
| `attempts` | 每次实际执行各有 `id,attemptId,taskId,generation,role,model,workspace,status,phase,phaseSince,lastActivityAt,lastProgressAt,startedAt,endedAt?,usage`。可有 `scope,parentAttemptId,tool,operationKey,repeatedOperations,summary,error`。workspace 是模块内部相对位置，用于关联工作区。模型在实际选中后更新。 |
| `messages` | 最近 80 条。每条含 `id,role,text,state,sourceMessageIds,sourceIds,createdSeq,createdAt,updatedAt` 及适用的 `taskId,attemptId,turnId,commandId,error?,usage?,progress?`。role 为 user、router、worker、watchdog；当 `state` 为 `failed` 且保留部分正文时，具体失败原因写入 `error`。消息按稳定 ID 替换累计正文。原文用 history 翻页或 message 按 ID 读取。 |
| `routerUsage` | 可选。最近一轮总协调回复的 `{inputTokens,outputTokens,totalTokens,contextWindow,model}`，供对话输入区上下文圆环显示。 |
| `sources, artifacts` | 原始资料元数据 `id,name,digest,bytes,createdAt,kind?,mimeType?`（图片资料为 `kind:"image"`）；成果元数据 `id,taskId,attemptId,name,path,digest,version,consumes,createdAt`。正文另取。digest 为 SHA-256，文件名相同而版本不同可分别回查。 |
| `operations` | 有副作用的执行意图与回执。记录 `id,key,taskId,attemptId,generation,kind,target?,details?,status,evidence?,actor?,createdAt,updatedAt`。pending 等待实际结果，applied 已完成，not_applied 已核实未完成，unknown 待查。 |
| `edges,alerts` | 连线 `{id,kind,from,to}`。巡检提醒 `{id,kind,taskId,attemptId?,evidence,at}`。类型含 repeated_operation、no_progress、budget 和 state_conflict。按节点与实际事件绘图。 |

任务状态按以下顺序理解。queued 已登记并等待执行条件，running 表示已开始某次执行。pausing 已收到暂停、正在收尾，paused 已停止。needs_recovery 表示有一项结果待核实。completed、failed、cancelled 分别表示本次任务完成、失败、取消。失败原因与依赖记录可查看，符合恢复条件可对 failed 任务发 resume。任务完成看任务终态与成果回执。attempt 状态包含 running、completed、failed、paused、cancelled、interrupted。phase 为 starting、model、tool、approval 或 idle，表示当前阶段。消息状态是 streaming、completed、failed、interrupted。

## modules.action

外层请求示例。RPC 的 id 只用于匹配当前连接的回复。涉及用户意图的 commandId 由调用方生成并在断线重发时沿用。建议使用 UUID。

```json
{"id":"rpc-1","method":"modules.action","params":{"id":"super-agent-team","action":"send","commandId":"user-command-1","text":"请派人核对我附上的两份资料。","sourceIds":[]}}
```

表中已省略每次都要带的 `id` 和 `action`。结果含 `version:1`。

| action | 额外参数 | 返回与行为 |
| --- | --- | --- |
| open | 无 | 完整状态，字段同 modules.state。 |
| source.add | commandId、name、content、kind?、mimeType? | `{source}`。默认上传单个 UTF-8 文本（最多 512 KiB）；传入 `kind:"image"` 与合法 `mimeType`（`image/png`、`image/jpeg`、`image/gif`、`image/webp`）时上传 Base64 图片（解码后最多 8 MiB）。名称最多 100 个字符，需合法 Windows 文件名。相同请求与内容返回同一资料，不同内容返回 conflict。 |
| source | sourceId | `{source,content}`。读取已登记的原始文本或图片 Base64 内容。 |
| send | commandId、text、sourceIds? | `{sessionId,turnId,messageId}`。文本最多 48,000 个字符，一次最多 24 个资料编号。收到这份回复表示问题已保存。总协调的回答、Worker 开工与完成另有事件。重发相同请求会取回原回执。 |
| router.cancel | turnId? | `{cancelled}`。请求中断当前正在进行的总协调回答。提供 turnId 时，只中断该轮仍在进行的回答。其他轮次保留。实际停止以该回复的 `interrupted` 终态为准。 |
| history | taskId?、before?、limit? | `{messages}`。返回全角色原文。传入真实 taskId 时，只取直属该工单的消息，子工单须按各自编号查询，未知工单返回 not_found。按 createdSeq 降序，下一页传本页最后一条的 createdSeq 作为 before，排除该序号。默认 50，上限 500。 |
| message | messageId | `{message}`。读取带来源的单条原文。 |
| task | taskId | `{task,attempts,messages,artifacts,operations}`。消息为该工单最近 30 条，按 createdSeq 降序。其余用相同 taskId 和本页最后一条的 createdSeq 调用 history。 |
| artifact | artifactId | `{artifact,content}`。按登记版本校验后读取成果正文。 |
| events | after?、limit? | `{cursor,events}`。查询 seq 严格大于 after 的事件，升序。默认从 0 开始，默认每页 100，上限 500。cursor 为服务器最新位置，下一页传实际收到的最后一条 seq。超前游标返回 conflict。 |
| task.priority | taskId、commandId、priority | `{task}`。整数范围 −100 到 100。优先级影响排队顺序。 |
| task.pause / task.resume / task.cancel | taskId、commandId | `{task}`。动作针对给定任务。如果有待核实的回执，先处理相应的 recovery 项。 |
| recovery.resolve | operationId、outcome、evidence | `{operation}`。outcome 为 applied 或 not_applied。evidence 是用户确认这项操作的依据，最多 1,200 个字符。后台先按本机成果编号和哈希自动核查，仅对仍不明确的一项提供确认按钮。重复提交同一结论和依据返回同一回执。 |

## modules.settings

以 `{id:"super-agent-team"}` 读取设置。模块需要安装并启用。读取可用模型目录不会产生推理请求。

| 返回字段 | 用法 |
| --- | --- |
| `version, items` | 协议版本 1。每组选项有 `key,label`。 |
| `profiles` | `router,worker,research,coding` 各存一组显式选择。每组可含 `model,reasoningEffort,contextTokens`。空对象表示三项均继承。 |
| `limits` | `{workerMaxRounds,maxParallel}`。单个执行工单默认最大模型轮次（4–60，默认 24）与最大并发根工位数（1–4，默认 2）。总协调单轮上限默认 12 步。 |
| `defaults` | 宿主当前可用的 `router`、`worker` 默认模型 ID，均可能缺省。总协调沿用小任务用途，执行者沿用深度分析用途。 |
| `models` | 当前可用模型和模型组，每项含 `id,label,reasoningEfforts,contextWindow,supportsImages`。保存时使用完整 ID，界面用 label 显示。 |

设置窗口通过同一方法保存改动。只提交用户改过的字段（可单独或同时提交 `profile`/`patch` 与 `limits`）。省略字段保留原值，传 `null` 清除本级选择。成功后返回完整设置；模块同时发出 `settings.changed` 事件。无效模型、档位、上限或窗口返回错误并保留原有配置。目录发生变化后仍可清除失效的选项。

```json
{"method":"modules.settings","params":{"id":"super-agent-team","profile":"research","patch":{"model":"provider/model-id","reasoningEffort":"high","contextTokens":32768}}}
```

示例中的模型 ID 和思考档要换成这台机器目录里支持的值。上下文预算是输入与预留回复的合计，单位为 token。显式输入至少需要 2 个 token，实际任务还需要能容纳系统指令、工具和任务内容。未设置窗口时沿用模型能力；未设置思考档时由团队运行时和模型处理。未配置的巡检角色沿用宿主小任务模型。

### 按聊天指示派工

总协调用 `team_models({query?})` 查看真实目录和当前设置，用 `team_configure({profile,patch})` 保存用户指定的默认偏好。更改总协调自身的配置从固定对话的下一轮开始生效。当前回复和已经派出的任务沿用开工时的选择。

收到重试请求时，总协调先用 `team_status({})` 查最近工单。列表的 `sourceMessageId` 可与对话原消息编号对应。确认原工单处于 `failed` 后，调用 `team_control({taskId,action:"retry"})`。重试保留原工单编号与已获准使用的资料，沿用恢复时的预算、依赖和待核实回执检查。同一轮对同一工单的重复调用返回原回执。若原先没有成功创建工单，新派工需要用户重新提供相关附件。

每张新工单的 `team_dispatch` 可带 `taskKind`（`general`、`research` 或 `coding`）和单次 `profile`。按字段先取这张工单的要求，再取对应的研究或编程设置，最后取执行者默认。聊天工具只能使用本轮用户明确指定的上下文预算。沿用设置时省略 `contextTokens`。聊天里的 32k、64k、128k 与设置中的预设相同，分别对应 32,768、65,536、131,072。使用确切数字可以指定其他预算。子任务、暂停恢复和同一派工的重放沿用工单里保存的配置。旧版保存的 1 token 预算无法运行，重试该工单时按当前任务类型重新继承预算，保留已选模型、思考档及原尝试记录。若选择了模型组，`task.profile.model` 是所选组，实际响应的成员模型看 `attempt.model`。

指定上下文预算时，每次请求都会按实际模型检查能力，并为输出预留空间。输入使用含工具定义的保守估算，和服务商的计费 token 数可能不同。总协调按预算缩短历史摘录，保留原文编号。较旧的工具调用和结果成组移出本次输入，原始记录仍可查。任务目标、系统指令和最近一组工具结果放不下时，执行返回明确原因，用户可以提高预算。

## modules.team.event

推送形状为 `{event:"modules.team.event",id:"super-agent-team",record:{version:1,seq,type,at,taskId?,attemptId?,data}}`。写入本地记录后才发送。一次状态变化可能涉及多条连续事件。具体字段允许增加。

| type | data | 前端处理 |
| --- | --- | --- |
| task.created、task.status、task.control | task，control 额外含 action、commandId（若有） | 按 task.id 替换。 |
| attempt.started、attempt.activity、attempt.finished | attempt，部分含 task | 按执行 ID 分组；活动和最终回执分别展示。 |
| message.updated | message | 覆盖这一条消息的累计 text、state 和适用的 progress。 |
| edge.added、artifact.published、watchdog.alert | 分别为 edge、artifact、alert | 按各自 ID 收录。 |
| operation.intent、operation.receipt | operation | 同一项从已登记转为有结果或待核实。 |
| source.changed | sourceId | 重读资料列表或单份资料。 |
| settings.changed | profile | 重读团队设置，保留窗口尚未保存的字段。 |
| team.availability | availability | 更新助手可用性，仍能阅读已有资料。 |

桌面先监听，再取快照，忽略 seq 不大于快照 cursor 的缓存推送。之后按 seq 连续应用。断线或发现缺口时用 events 补读；发现游标超前、未知主版本或还原了其他档案时重新取全貌。多个窗口或重复发送同一意图均以后台已登记的状态为准。

## 执行和交付

用户在固定对话里问某位 Worker 的进展时，窗口照常发 `send`。总协调可以用 `team_status({taskId})` 查询该工单最近 5 次执行、最近 5 条公开消息和已登记成果。每条消息带任务与执行编号，正文保留末尾最多 1,400 个代码单元。两人同时工作时，总协调可在同一轮分别查询两个任务，引用各自仍在输出的原话。当总协调明确逐字引用了这轮查到、能够唯一定位的执行者公开文字，完成回复的 sourceMessageIds 会保留用户原提问并追加原话的消息编号。前端按完整列表更新引用入口。仅搜索命中、相同摘录对应多人、泛述进展，都不会自动成为引用。要看完整原文，用消息编号查询。窗口上持续更新的反馈来自 `modules.team.event`，每次 `message.updated` 按消息编号覆盖累计正文。

总协调仍在回复时，`progress.phase` 可为 `queued`（已排队）、`starting`（准备本轮或工具结束后准备继续）、`model`（等待模型回应）、`reasoning`（收到模型思考数据）、`replying`（收到公开正文）、`tool`（正在执行一项已登记的团队操作）或 `stopping`（已请求停止）。只有 `tool` 阶段附带 `progress.tool`，值为 `team_dispatch`、`team_status`、`team_control`、`team_models` 或 `team_configure`。进度只传阶段和已登记的工具名。连续 180 秒未收到模型内容或工具活动时终止本轮，原有轮次和花费限制继续生效。终态去掉 `progress`。

指定交付文件时，工单可带 `outputName`。后台完成前核对该文件的登记回执。文件名和 SHA-256 可在 `task` 查询返回的 `artifacts` 列表中找到。Worker 提供受限的文本读取、JSON 解析、指定文本检查、插件依赖精确版本核对和 UTF-8 文件交付。联网检索依赖平台搜索服务，公开网页读取受平台联网开关控制。版本核对提供已知宿主依赖的对照结果。任意第三方程序的动态安装和执行属于另外的能力。

根任务可委托一层子任务。后台为子任务预留执行位置。父 Worker 收到完成摘要、成果编号与有限长度的正文，若只拿到一部分，会标记截断。相同父任务和相同子工单在重试后可取回原交付。任务记录中的 tokens 与 rounds 来自模型上报，costMicros 表示有美元价格回执的部分，单位为百万分之一美元。缺少同币种报价时计入 unpricedRounds，完整账单以平台用量账本及其币种为准。

## 失败处理

失败应答形式为 `{id,error:{code,message}}`。bad_request 提示字段或范围；not_found 提示条目不存在；unavailable 提示检查模块与记忆；busy 提示消息队列暂满，稍后带原编号重试；conflict 通常需要刷新任务或游标，若请求内容改变应生成新编号；dependency 提示查看先行任务；scope 表示请求越过任务已授权的资料范围；budget 表示运行限制已到。工具或模型在收件之后失败，通过消息和任务终态展示。模块关闭或正在恢复时，重试前先读目录和快照。

跨模块导入导出留作平台已声明的通用能力，本版上传使用 source.add。文件读写由模块后台完成。前端引用稳定 ID，避免拼接后台磁盘路径。字段的 TypeScript 定义在[数据类型](../../core/src/dsh/plugins/packages/super-agent-team/store-types.ts)，公开动作见[模块清单](../../core/src/dsh/plugins/packages/super-agent-team/manifest.ts)。

## 总协调收到哪些记忆

每次总协调开始一轮时，由宿主按本轮问题和记忆预算查询共享偏好、个人信息和本团队可见的笔记。全平台共享需要用户确认的有效内容；其他模块的私有笔记保持在原模块。Worker 和巡检各自启动运行时，只接收自己的工单或巡检资料。派工工具还会检查是否直接复制了总协调的私人记忆。固定聊天记录与长期记忆分别保存。

此处接入的是读取快照。团队版本未提供通过总协调聊天新增长期记忆的工具。用户可在工作台的「记忆」页面管理明确共享的个人条目。关闭记忆后，团队的已有资料仍可浏览，新的派工需等记忆恢复。[通过真实模块入口验证各角色模型输入](../../core/test/super-agent-team/router-memory.test.ts)

