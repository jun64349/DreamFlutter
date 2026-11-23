# 插件

梦蝶 Windows V1.1.0 插件管理使用已经随程序交付的本地目录。目录同时绑定插件版本、DSH 版本及实际复用的原包版本。安装把选定的包和版本加入梦蝶的数据目录配置，由后台按该包的 `dsh.bundle` 装配清单加载 Cordis 插件。移除时解除注册并删除安装记录。包文件由软件统一更新，仍可在下次安装时使用。接口只接受这个目录中的固定 ID。

| 插件 ID | 交付包 | 上游代码和梦蝶适配 |
| --- | --- | --- |
| `usage-dashboard` | `@dreamflutter/dsh-usage-dashboard@1.0.0`，梦蝶适配 | 装配 [官方 session-stats@0.2.2-rc.5](https://github.com/deepseek-ai/deepseek-harness/tree/9c2670d3bce5275e0d1610272958121af87787bb/packages/session/session-stats) 原包（MIT），读取它注册的当前会话统计。近七天汇总复用梦蝶逐请求账本。窗口用 Flutter 显示本地数据。 |
| `window-shortcuts` | `@dreamflutter/dsh-window-shortcuts@1.0.0`，梦蝶适配 | 调用 [官方 dsh-client-shortcuts@0.2.2-rc.5 的 `./protocol`](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/client/shortcuts/src/protocol.ts)（MIT）校验和归一化物理键。Flutter 根据该绑定调用已有花费页面。 |
| `memory` | `dfMemory`，梦蝶内置 | 启停在后端重启后生效。使用原数据库并保留已有数据。 |
| `pomodoro` | `@dreamflutter/dsh-pomodoro@1.0.0` | 梦蝶原生番茄钟，Cordis 装配后台，Flutter 显示倒计时与回顾。 |
| `learning-assistant` | `@dreamflutter/dsh-learning-assistant@1.0.0` | 梦蝶原生学习助手，按资料生成讲解、练习和反馈，使用本地 DSH 及已配置的模型渠道。 |
| `research-dossier` | `@dreamflutter/dsh-research-dossier@1.0.0` | 在独立 Cordis 作用域组合检索、报告整理和工作区三个梦蝶子插件。模型模式调用已装配的官方 `@deepseek-ai/dsh-token-meter@0.2.2-rc.5` 估算选段上下文，经官方 `@deepseek-ai/dsh-llm@0.2.2-rc.5` 使用梦蝶分析模型渠道。离线检索和对照由梦蝶实现。 |
| `experiment-compare` | `@dreamflutter/dsh-experiment-compare@1.0.0` | 梦蝶原生实验对照。窗口和逻辑随应用交付，安装时获取版本固定的指标预设。 |

两个可安装包已用 DSH 0.2.2-rc.5 和 Cordis 4.1.0 在 Windows 后端经认证 WebSocket 验证。会话使用本机合成模型。用量报表的跨渠道汇总来自梦蝶账本。社区插件 [@feiyang666/dsh-usage-plugin](https://www.npmjs.com/package/@feiyang666/dsh-usage-plugin) 的账本和网页面板，以及 [dsh-usage-dashboard](https://github.com/nzz0991999-ai/dsh-usage-dashboard) 的 DeepSeek 平台金额和网页面板，对应各自的宿主和数据源。

## plugins.list

<!-- api:method -->

无需参数。返回 `{plugins: Plugin[]}`。

| 字段 | 含义 |
| --- | --- |
| `id`, `title`, `description` | 固定标识、名称和说明 |
| `kind` | `catalog` 为实测目录，`system` 为内置 |
| `packageName`, `source`, `version`, `dshVersion` | 包名、来源、目录中可安装的版本、实际运行的 DSH 版本 |
| `installed`, `installedVersion?` | 是否已有安装记录及目录插件实际安装版本 |
| `enabled`, `active` | 保存的启用状态、当前进程是否已加载 |
| `restartRequired` | 内置记忆的启停状态或按需模块已安装资源与当前进程不一致时为 `true` |
| `module?` | 有独立页面的模块声明，含稳定的 `id`、原生视图 `view` 和设置视图 `settings`。窗口只展示本机支持且已启用的模块。 |
| `curated?` | 按需模块的资源信息。含 `availableVersion`、`installedVersion`（未同步或未安装时分别为 `null`）和 `updateAvailable`。资源版本独立于代码包版本。 |

## plugins.sync

<!-- api:method -->

在支持按需模块的 Windows x64 版本中，同步应用批准的发布附件。参数可省略，也可传 `{directory}` 指向本机发行文件夹，返回 `{availableVersion: string | null}`。默认查找应用旁和应用内的 `DreamFlutter-module-feed`，并检查梦蝶 GitHub 仓库批准的版本标签。显式选择本机文件夹时只检查该文件夹。同步完成后可从 `plugins.list` 读取目录状态。

1.6.0 的实验对照资源为 1.0.0，1.6.1 补丁新增 1.0.1，预览版继续提供 1.0.1。程序内固定发布来源、文件名、字节数和 SHA-256。同步获取目录信息，安装时读取完整资源并校验。下载中断可重试；已安装资源在断网时可继续使用。窗口没有接受插件 URL 或执行下载代码的入口。

Windows 打包会生成与应用并列的 `DreamFlutter-module-feed`。发布时将其中的 JSON 放入对应版本的 GitHub 发布页。随独立离线安装器交付时，可以传 `-BundleCuratedFeed`，将同一校验文件放进安装包。只生成发行附件时，使用 `node scripts/package-curated-modules.mjs <应用版本> <发行目录>`，最后一个参数为要存放附件的文件夹。

## plugins.install

<!-- api:method -->

参数 `{id}`。安装当前目录版本，新安装立即启用。已经安装同一版本时保留启停偏好。返回与列表相同的快照。

按需模块安装前先同步。下载并校验后将资源和插件状态一并保存到 `system-plugins.json`。已启用的实验对照在重启前继续使用原指标，重启后换用已保存的新指标；实验记录仍可查看。完整性校验失败返回 `hash_mismatch`，下载中断返回 `unavailable`。两种情形均可重试。

## plugins.remove

<!-- api:method -->

参数 `{id}`。当前进程卸载目录插件并删除安装记录，重复移除返回当前列表。返回与列表相同的快照。

## plugins.enable

<!-- api:method -->

参数 `{id}`。启用已安装的目录插件，立即加载。内置记忆下次重启时加载。返回与列表相同的快照。

## plugins.disable

<!-- api:method -->

参数 `{id}`。停用已安装的目录插件，立即解除其贡献，保留安装记录。内置记忆下次重启时停止加载，保留数据库。返回与列表相同的快照。

变更串行处理。目录中的未知 ID 和未安装时尝试启停返回 `not_found`，移除或安装内置记忆返回 `forbidden`。启用已安装但与当前目录不一致的版本返回 `conflict`，安装目录中的当前版本后可启用。加载或状态保存失败返回 `unavailable`。

## plugins.usage

<!-- api:method -->

返回 `{since, until, timeZone, days, session?}`。时间范围为后台本地时区从六天前零点至明天零点，起点包含、终点排除，时间戳为毫秒。按日期升序返回七条 `{date, requests, input, output, cacheRead, cacheWrite, missingUsage, amounts}`，其中 `date` 格式为 `YYYY-MM-DD`，`amounts` 按账本货币代码分开，空白日期显示零用量。

可选传 `{slotId}`。如果指定的槽里存在已打开并落盘的 DSH 会话，响应包含上游全会话统计 `session`，带有 `turns`、`steps`、`llmMs`、`toolMs`、`ttftMs`、`ttftSteps`、`decodeMs`、`decodeTokens`。未加载仪表盘时返回 `unavailable`。

## plugins.shortcuts

<!-- api:method -->

无需参数。已加载时返回 `{bindings:[{command:"spending.open", key:"KeyU", control:true, shift:true}]}`。停用和移除后返回 `{bindings:[]}`。

## plugins.changed

<!-- api:event -->

推送 `{event:"plugins.changed", id}`。保存状态或本次加载状态实际变化时发送一次。同步按需目录完成后也发送此事件。窗口收到后重新读取插件和快捷键，重连后重新查询。

## modules.state

<!-- api:method -->

传 `{id:"pomodoro"}`，读取已加载的番茄钟。返回 `phase`（focus / break）、`status`（idle / running / paused / completed）、`durationMs`、`remainingMs`、`endsAt`（运行时为 Unix 毫秒）、`focusMinutes`、`breakMinutes` 和累计完成的专注次数 `completedFocus`。窗口按截止时间显示倒计时，模块状态由后台保存。

科研资料整理返回 `{sources,reports,running}`。当前资料和每份报告所用的历史资料都以 `{id,name,characterCount,lineCount,sha256,addedAt}` 返回摘要。报告包含 `id,question,createdAt,mode,sourceIds,sources,findings,limitations`，最新报告在前。时间戳为 Unix 毫秒。

实验对照返回 `{presets,records}`。指标预设含 `id,label,unit,lowerIsBetter`。对照记录含 `id,title,createdAt,metric,baseline,candidate,before,after,difference,percent,outcome`。`createdAt` 是 ISO 时间字符串，`baseline` 和 `candidate` 是原始测量值，`before` 和 `after` 对应两组均值。

## modules.action

<!-- api:method -->

传 `{id:"pomodoro", action}`。可执行 start、pause、resume、reset；start 可另传 phase。返回更新后的完整计时状态。中断或重置一轮不会计入完成次数。

学习助手使用 `id:"learning-assistant"`。`action:"add"` 接收 `title, content`，上限分别为 120、30000 个 UTF-16 代码单元。`action:"get"` 接收 `recordId`。这两项返回 `{record}`，含原文、讲解、题目、答案、反馈、创建和更新时间。相同标题与原文返回原记录。`action:"cancel"` 接收 `recordId`，返回 `{cancelled}`。

科研资料整理使用 `id:"research-dossier"`。`import` 接收 `files:[{name,text}]` 并原子保存整个批次。一次可导入 1 至 12 份，单份正文最多 60,000 个 UTF-16 代码单元。`source` 接收 `sourceId`，回查历史报告时同时传 `reportId`，返回带 `text` 的导入快照。`removeSource` 撤下当前资料，历史报告保留引用。`deleteReport` 按 `reportId` 删除报告，`cancel` 取消当前整理。除 `source` 外返回更新后的模块状态。

实验对照使用 `id:"experiment-compare"`。`compare` 接收 `title,metric,baseline,candidate`，两组测量值各限 1 至 500 个非负有限数，保存结果并返回含原始数值、均值、差值和百分比的状态。基线均值为零时 `percent` 为 null。两组均值相等时 `outcome` 为 `same`，其余情况下根据 `lowerIsBetter` 返回 `improved` 或 `regressed`。`remove` 按 `recordId` 删除记录。指标预设由本机已校验的发行资源提供。

## modules.extractResearchFile

<!-- api:method -->

传 `{id:"research-dossier",name,base64}`。科研资料整理启用时，本地随包 Python 从 PDF 或 DOCX 文件字节提取正文，返回 `{text}`。每份原文件上限 8 MiB。PDF 页码写入快照。扫描件、锁定或损坏的文件返回可显示的错误。提取成功后由窗口统一提交整批资料。

## modules.research

<!-- api:method -->

传 `{id:"research-dossier",question,sourceIds?,useModel?}`。问题最多 300 个 UTF-16 代码单元，选 2 至 12 份已导入资料。省略 `sourceIds` 时检查当前全部资料是否符合数量要求。默认本地整理，显式选择模型才把问题及选段交给已配置的模型渠道。返回模块状态，`reports[0]` 含发现、引用与局限。引用带 `sourceId,sourceName,sha256,startLine,endLine,startOffset,endOffset,quote`。行号从 1 开始，包含首末行。偏移量从 0 开始按 UTF-16 计数，采用左闭右开区间。`quote` 是这段范围内的原文。模型失败或提交无效引用时回到本地整理，并注明原因。

## modules.settings

<!-- api:method -->

传 `{id:"pomodoro", focusMinutes?, breakMinutes?}`，保存下次使用的时长并返回完整状态。专注接受 1–120 分钟的整数，休息接受 1–60 分钟。

## modules.review

<!-- api:method -->

传 `{id:"pomodoro"}`，使用平台模型生成当前统计的简短回顾，返回 `{text}`。由用户点击触发。计时、查看与切页不发模型请求。用户另点「存为全局记忆」时，窗口才调用现有的 `memory.save`。

## modules.learn

<!-- api:method -->

传 `{id:"learning-assistant", recordId, action:"explain"}` 生成讲解与三道练习题。`action:"feedback"` 须附三项非空字符串数组 `answers`，每项最多 2000 个 UTF-16 代码单元。答案先落盘，生成失败或取消后可重试。返回 `{record}`。重复提交相同的已完成请求时复用记录。个人学习记录在卸载模块后保留。

学习助手的 `modules.state` 返回 `{difficulty, records, activeRequest}`。列表只含摘要，原文从 `modules.action` 的 get 读取。摘要状态依次为 material、questions、answered、reviewed。`modules.settings` 接受 `difficulty` 为 basic、standard 或 advanced，影响以后生成的题目。

## modules.changed

<!-- api:event -->

推送 `{event:"modules.changed", id}`。窗口按模块 ID 刷新状态。安装与启停使用 `plugins.changed`。
