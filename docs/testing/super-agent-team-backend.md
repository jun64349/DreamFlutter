# Super Agent Team 后端开发自测

Windows 内部联调记录。Flutter 原生窗口现已提供固定对话与实时团队图。正式验收的场景和标准由用户另行确定。[后端接口](../api/super-agent-team.md) · [前端接入](../design/super-agent-team-frontend.md)

### Windows 里的整条操作

[窗口用例](../../app/integration_test/super_agent_team_window_test.dart)进入「模块管理」安装团队，通过输入框提交一份含随机编号的磁盘文件。两个执行者同时开工后，从关系图选中其中一人，再到对话修改追问并查看其公开反馈。两份成果交齐后，按文件与来源 ID 回查报告和原文。该用例通过本机测试服务控制模型回话时机，使用实际的后台、资料与工单。文件选择器由用例指定文件路径。

### 团队模型设置

本轮使用本机模拟模型，通过已认证的设置和对话接口派发真实工单。第一轮使用 quick 的低思考，并通过工具将总协调改为 expert 的中思考；下一轮收到请求的是 expert。并发的研究单得到 expert 高思考，临时指定的编程单得到 quick 低思考，下一张编程单恢复 expert 中思考。各单保存的上下文预算分别为 24,576、16,384 和 32,768 tokens。传输层另检验工具执行后的再次请求和预算不够时的处理。[派工实测](../../core/test/super-agent-team/model-settings-rpc.test.ts) · [传输层实测](../../core/test/super-agent-team/execution.test.ts)

Windows 原生窗口在独立资料目录中安装并启用团队，保存模型和 24,576 tokens 上下文，关闭后台后重开，窗口和后台都读回原值。该测试只读取模拟模型目录。[窗口测试](../../app/integration_test/super_agent_team_settings_test.dart) · [重开截图](../../app/build/super_agent_team_settings_shots/02-reopened.png)

### 前一份后端内部安装版

免安装 ZIP 和 Velopack 完整包分别核对了 20,826 个载荷文件与 CRC，再核对外层安装器嵌入的 Setup。校验使用已冻结的本地源码和后台，Flutter 沿用纯净版二进制。[归档核对](../../dist/super-agent-team-internal/verification/payload-check.json) · [成品校验值](../../dist/super-agent-team-internal/Velopack/SHA256SUMS)

在独立目录实际运行 Windows 安装程序，再用安装目录内的 Node 和 Core 启动全新数据档案。登记、安装并启用团队模块后，本地 Qwen3-4B 在 9.518 秒时派出工单，81.994 秒时已完成并交付 `report.md`。其正文包含 `measurement.txt` 的本轮随机编号，成果也记录了实际读取的原始资料 ID。收到 36 次 Worker 公开输出更新。这是单次安装版实测，计时从发送工单起算。[安装回执](../../dist/super-agent-team-internal/verification/installed-setup.json) · [真实模型简明回执](../../dist/super-agent-team-internal/verification/installed-live-frontend.json)

同一份安装中的后台另用可控模型跑通两名 Worker 并行、进行中追问原话、断线补齐、重启后去重和重新启用。30 项团队、模块管理和内置模块回归通过，另有 2 项 DSH 回归通过，Core TypeScript 类型检查通过。安装版沿用内部版本 `2.0.0-internal.clean.1+33`，独立产物保存在 `dist/super-agent-team-internal/`。[双任务实测](../../dist/super-agent-team-internal/verification/installed-team.json) · [定向回归](../../dist/super-agent-team-internal/verification/backend-regression.log)

隔离安装已按 Velopack 卸载，原有用户安装的指纹复核一致。真实模型服务退出，下载的 2.50 GB 临时权重已清除。一次早期失败的模拟测试在最后只读检查时仍有 runner、测试进程和子进程，PID 分别为 29660、35696、26296。它使用 `%TEMP%/dreamflutter-test-wO4Ei0/df-core-sSAY0H`。另有独立诊断目录 `%TEMP%/df-core-gzy9hO`，两个源码模型试跑档案和模型日志合计约 3.1 MB，仓库 dist 中隔离安装的剩余文件约 12 KiB。自动审查拒绝了涉及旧测试进程和临时目录的清理命令，原因为 `blocked by policy`。修正测试关闭顺序后，后续定向套件正常退出。

| 环节 | 本轮验证内容 |
| --- | --- |
| 总协调权限 | 通过实际 DSH 检查可见工具。对搜索、通用文件工具和传出私人记忆标记的尝试均未执行。Worker 在自己的执行实例内收到分配的任务资料。 |
| 工作中查进度 | 两名 Worker 的实际运行记录时间重叠。两者尚未结束时，总协调取到执行者最近的公开原话。前端按消息 ID 替换累计正文，断线使用事件序号补齐。 |
| 多层分工 | 两名父 Worker 等待子任务时，预留的子任务席位仍可工作。父 Worker 能取得成果片段并记录来源。父任务暂停后停止在途子任务。重启重试可复用已完成的子工单。 |
| 文件与恢复 | 校验有读回执的输入与最终成果。对已经写文件但回执中断的情况，执行实际数据库重开和文件哈希核对。无法判定的一项进入待核实。备份导出后在新数据目录恢复数据库与资料，再次读取。 |
| 真实模型 | 源码进程通过与桌面相同的认证接口安装模块，本机 Qwen3-4B 读取含随机编号的附件并交付带该编号的 report.md。用的是实际模型权重；另有可控模型复现断线和并发时序。 |

开发者可使用内置 Node 24 从 core 运行以下定向检查。验证数据在独立临时档案，选择模型时分别记录模拟或真实模型结果。

```powershell
node node_modules/typescript/bin/tsc --noEmit
$teamTests = (Get-ChildItem -File test/super-agent-team/*.test.ts).FullName
node scripts/run-tests.mjs @teamTests test/api-contract/super-agent-team-lifecycle.test.ts test/api-contract/module-interfaces.test.ts test/api-contract/module-management-fixture.test.ts test/builtin-lifecycle.test.ts
```

从仓库根目录运行安装版脚本时，传 Velopack 安装目录内同时含有 runtime、core 和 app 的 current 路径。脚本启动该安装中的生产 Core，给它分配独立测试档案。前者用可控本机服务复现并发、追问、断线和重启，后者连接本机已有的真实模型服务，让模型自行选择工具、读取资料并交付文件。

```powershell
& "$payload/runtime/node.exe" scripts/verify-team-install.mjs $payload $receipt
& "$payload/runtime/node.exe" scripts/verify-team-local-model.mjs $payload $liveReceipt $localModelEndpoint $modelName
```
