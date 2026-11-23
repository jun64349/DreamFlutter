# DSH 插件接入梦蝶 Flutter 窗口

这份指南供梦蝶开发者和开发 Agent 制作、验收和上架模块时使用。实现样例覆盖 Windows 1.4.0 至 2.0.0-preview.3，使用 DSH `0.2.2-rc.5` 和 Cordis `4.1.0`。

**所有产品模块默认接入 Agent 循环、运行时与记忆管理及快照。** 界面形态由模块决定。先读取 `modules.contracts`，按实际能力和版本绑定页面、任务、侧栏或阅读助手。每个产品都保留状态、业务动作、设置、任务、恢复、事件、导航、数据和联动的声明。暂未使用的接口标注 reserved 或空集合。跨模块传资料时，让来源和目标声明同一版本格式，展示将要传递的字段。接入流程、报文及异常处理见[基础能力与联动接口](../api/module-interfaces.md)、[模块会话协议](../api/module-conversations.md)和[模块与 Agent 能力的接口约定](../architecture/module-capabilities.md)。

## 从官方插件到梦蝶模块

1. **按用户任务选插件。** 从 DSH 官方市场挑选能共同完成一项工作的插件。例如，做「科研资料整理」时，可以围绕导入资料、检索原文和整理引用来选包。一个模块可以组合几个或几十个插件，规模随功能而定。记录每个包的版本、职责、依赖的服务和提供方。
2. **把组合做成一个可安装项。** 为整个模块设一个稳定的目录 ID，在模块入口装配它需要的后台插件。用户安装一次就能使用这套功能。独立工作流程在左侧栏有一个入口，设置集中在全局设置的同名分组。给已有页面增加能力的模块也可以只在原位置出现。现有[用量卡片的后台入口](../../core/src/dsh/plugins/packages/usage-dashboard/index.ts)展示了怎样从梦蝶包挂载上游插件。
3. **在梦蝶中实测整套组合。** 开发者从目标 Windows 版本的「设置 → 插件」安装模块，跑完用户任务，再验证停用、重启和重新启用。如果多个模块共用一个后台服务，停用其中一个后还要验证另一个能继续工作。记录实测的梦蝶、DSH 和上游包版本。更换组合中的包或升级 DSH 时，按受影响的工作流程复验。
4. **跟随梦蝶版本上架。** 已在目标宿主实测且随梦蝶应用、小版本或补丁交付的模块版本，才能进入用户可安装目录。上游更新后重新验证。预览版中 Flutter 原生页面和后台执行代码随应用交付。需要按需交付数据资源时，将版本、字节数和 SHA-256 登记到准入清单。用户在「设置 → 插件」同步后安装。可从[实验对照的打包脚本](../../scripts/package-curated-modules.mjs)和[分发接口](../api/plugins.md)复用这套流程。

**选样例。** 科研资料整理把检索、整理与工作区三个 Cordis 子插件放在私有作用域，复用宿主装配的官方模型与 Token 计量服务。实验对照通过相同的模块接口挂接，预设来自已校验的发行资源。两者的后台与窗口均可独立装卸。[科研资料整理入口](../../core/src/dsh/plugins/packages/research-dossier/index.ts) · [实验对照入口](../../core/src/dsh/plugins/packages/experiment-compare/index.ts) · [两个模块在同一窗口启停](../../app/integration_test/v20_curated_modules_test.dart)

按模块需要的能力选择窗口入口。同一模块可以用到表中多行。

| 插件带来的能力 | 在梦蝶放在哪里 | 先看哪个例子 |
| --- | --- | --- |
| 给模型增加上下文、工具或后台服务 | 可以只接后台；需要由用户管理时，复用「设置 → 插件」 | 官方 `time-context` 的挂载与释放已有[契约测试](../../core/test/dsh-plugins.test.ts)，目前只作验证样例 |
| 给已有页面增加一项信息 | 在对应页面挂一块内容，随插件启停显隐 | 「花费」中的[用量卡片](../../app/lib/ui/plugin_usage_card.dart) |
| 触发已有操作 | 把已识别的命令绑定到窗口动作，沿用当前页面和焦点规则 | 快捷键的[后台协议适配](../../core/src/dsh/plugins/packages/window-shortcuts/index.ts)和[窗口按键处理](../../app/lib/ui/home_page.dart) |
| 有自己的工作流程、记录和设置 | 独立侧栏入口；需要用户配置的项目放在全局设置底部的同名分组 | [番茄钟](../../app/lib/ui/pomodoro_page.dart)适合计时与状态展示，[学习助手](../../app/lib/ui/learning_assistant_page.dart)适合输入、长请求与历史回看 |

## 1. 核对原包，写下这次要接的能力

记录确切包名、版本、入口、所需的 Cordis 服务及其提供方。一个插件若同时有后台入口和客户端入口，要分别核对。用一项真实操作追踪它读什么数据、发什么命令、依赖哪个窗口或系统能力。

- **后台**　对照本地 DSH 版本和 `inject` 服务。服务齐备时，优先原样装配上游包。若依赖梦蝶账本、另一项服务、文件选择或桌面窗口，把缺的能力和提供方列出来。即便界面一样，这部分也会影响接入工作量。
- **上架**　1.4.0 的安装入口接受随包目录中的固定 ID。开发端把已验证的原包和适配送入生产依赖、随包目录及装配清单，新版窗口随应用分发。用户端随后可在运行中启停目录项。当前加载器检查 DSH 和已声明的对等依赖版本、单项插入清单、所需服务及输出服务。[目录与加载规则](../../core/src/dsh/plugins/catalog.ts) · [安装和卸载](../../core/src/dsh/plugins/manager.ts)
- **界面**　把上游 React 页面里的操作逐项映射到 Flutter。两个入口看起来相似，支持的动作也可能不同。例如，梦蝶已经支持按 `Ctrl+Shift+U` 打开「花费」。上游的快捷键参考弹窗、修改键位和保存偏好，是三项需要分别适配和验收的能力。带独立桌面窗口的桌宠还要核对宿主是否提供相应窗口能力。[官方插件实测范围](../testing/v1.3-plugin-compatibility.md)

## 2. 定好后台与窗口之间的接口

给每个用户动作写一行「入口 → 调用与参数 → 成功结果 → 出错时用户能做什么」。再补上后台主动变化时的通知。可从用量仪表盘抄这一行：

| 入口 | 调用 | 成功 | 停用或失败 |
| --- | --- | --- | --- |
| 打开「花费」 | `plugins.usage`，需要当前会话统计时传 `slotId` | 按 `days` 显示七天汇总；有 `session` 时才展示会话统计 | 停用则撤下卡片；读取失败按错误状态处理，别把未知用量显示为零 |

优先用已有的本地 RPC。独立模块共用 `modules.state`、`modules.action`、`modules.settings`，都带稳定的 `id`。`modules.changed` 按同一 ID 通知窗口刷新。学习助手的 `modules.learn` 与番茄钟的 `modules.review` 是各自的可选能力。新增接口时一并更新[插件 API](../api/plugins.md)。[模块服务接口](../../core/src/dsh/plugins/desktop-module.ts) · [学习助手的 Dart 调用层](../../app/lib/state/learning_assistant.dart)

后台保存已提交的记录、设置与运行状态，也负责模型渠道和用量。窗口负责输入草稿、焦点、滚动及状态展示。例如番茄钟在窗口按后台给出的截止时间更新数字；学习助手只在用户要求讲解或反馈时调用模型，重开历史直接读记录。

## 3. 接入 Flutter，统一设计和生命周期

1. **接入口。** 安装管理用插件 ID；导航、模块设置和 `modules.*` 用 `module.id`。两个现有模块正好两者同名。后台声明 `view` 和需要的 `settings` 后，在 Dart 标识和视图表中成套登记页面、图标及相关设置控件。侧栏和全局设置会按启用清单生成入口。旧窗口遇到未知 `view` 会略过该入口，遇到未知 `settings` 会略过设置分组。新增原生页面需要随 Flutter 构建交付。[模块标识](../../app/lib/state/desktop_plugins.dart) · [视图注册表](../../app/lib/ui/desktop_module_views.dart)
2. **接样式与操作。** 沿用梦蝶的页面位置、主题色、字体、按钮、设置行与弹层。主要动作使用与工作台一致的文字和按钮样式；加载、空数据、失败重试和停用分别呈现。检查深浅主题、小窗口及 150% 缩放、键盘焦点和弹窗内快捷键。对请求进度使用状态提示，对快速更新的数字只刷新局部控件。[界面规格](v1-redesign-spec.md) · [已定型交互](settled-behaviors.md) · [按钮](../../app/lib/ui/shell_widgets.dart) · [设置控件](../../app/lib/ui/settings_controls.dart)
3. **接启停。** `installed` 表示已安装，`enabled` 表示保存的偏好，`active` 才表示这次运行已加载。窗口按 `active` 挂入口、按键与视图。收到 `plugins.changed` 或重连后重读清单。对内置记忆按 `restartRequired` 显示重启提示，它使用自己的启停规则。[插件管理页](../../app/lib/ui/desktop_plugins_panel.dart)
4. **收尾。** 切页时释放页面监听；为需要后台继续的工作保留后台状态。停用或卸载时撤下该插件的页面、设置和快捷键，正在看的模块退回原工作区。逐项定义运行中任务的结局，例如番茄钟冻结计时，学习助手取消生成。对取消、重复点击、迟到回复和重连分别处理，避免重复计费或用旧结果覆盖新状态。写清个人数据如何保留，以及重新启用后能从哪里找回。[后台生命周期](../../core/src/dsh/plugins/manager.ts) · [模块窗口回归](../../app/test/desktop_modules_test.dart)

### 独立模块拥有主页面和左侧栏中段

窗口在最上方提供「模块管理」入口，当前打开「设置 → 插件」。其下逐行列出工作台、蝶君，再按目录顺序列出本次运行已启用的独立模块。底部的用户、花费和设置由窗口提供。开发者负责设计选中模块后的中段以及对应的主页面。工作台和蝶君在这里放自己的操作和会话。科研模块可以放资料、报告和历史记录，任务型模块也可以放执行队列、筛选器或管理操作。[模块管理页的后端契约和实测报文](../api/module-management-ui.md)

- 在 `desktopModuleViews` 的同一项中登记图标、`page` 和 `sidebarBuilder`。构建器接收 `BuildContext`，可返回任意 Flutter 组件；无需侧栏内容时可返回 `SizedBox.shrink()`。模块拿到有限宽高，长列表自行滚动。侧栏显示真实记录时沿用模块的数据和事件订阅，记录标题只用于展示，点击时传稳定的记录 ID。
- 用 `agent.openDesktopModule(moduleId, destination: ...)` 把侧栏操作送到主区，`destination` 由模块定义。主区通过 `desktopModuleDestination` 读取位置，借助 `desktopModuleNavigationRevision` 响应用户再次点击同一项。主区原有输入框、进行中的操作和弹窗继续使用原来的状态。打开花费或设置后，关闭时回到先前模块。
- 同时启用两个模块并来回切换，核对两边只显示各自的项目。分别试短窗口、窄窗抽屉及较多模块，检查底部入口始终可达。停用当前模块应同时撤下顶部入口和它的中段；其他模块仍能使用。[视图注册表](../../app/lib/ui/desktop_module_views.dart) · [窗口侧栏](../../app/lib/ui/sidebar.dart)

## 4. 按实际入口验收

| 场景 | 可以据此交付的证据 |
| --- | --- |
| 后台兼容 | 指定版本的原包在梦蝶 Core 中提供了预期数据或行为。用量例子要分别核对官方会话统计和梦蝶账本的七天汇总。只在官方 Web 应用中运行过的项目，单独注明。 |
| 多插件组合 | 从一个模块入口完成一次跨插件任务，核对上一步的结果能被下一步使用。卸载再安装后重复该任务。若用到共享服务，同时启用另一个使用方，验证分别停用后的行为。 |
| 窗口兼容 | 从「设置 → 插件」安装，进入实际页面或触发快捷键，完成一件用户任务。停用后再试相同动作，重新启用后再做一次。 |
| 长任务和持久化（适用时） | 在运行中停用、重启、重装后核对入口、费用、原记录和未完成任务。带文件选择器或独立窗口的功能，另验一次真实 Windows 入口。 |
| 上游升级（变更依赖时） | 用原有会话和插件偏好验证新版本。核对不匹配包的状态和诊断，再验证回退。记录具体版本和保留的功能。[相邻版本演练](../testing/v1.3-plugin-compatibility.md) |

已有样例可用下面的 PowerShell 命令复跑。工作目录从项目根开始，PATH 中使用 Node 24.9+ 和本项目的 Flutter。按改动选对应行，给新能力补上自己的断言。

```powershell
Push-Location core
node scripts/run-tests.mjs test/dsh-plugins.test.ts
Pop-Location
Push-Location app
flutter test --no-pub test/desktop_modules_test.dart
flutter test --no-pub -d windows integration_test/v11_plugins_test.dart
flutter test --no-pub -d windows integration_test/v14_modules_test.dart
flutter test --no-pub -d windows integration_test/v14_learning_file_test.dart
Pop-Location
```

## 给开发 Agent 的任务单

```text
请按 docs/design/plugin-frontend-adaptation.md 完成下面这个梦蝶模块的接入，并从 Windows 窗口验收。
模块名称、目录 ID／目标梦蝶与 DSH 版本：
选用的上游包、各自版本与职责／它们之间怎样传递数据或共用服务：
用户装完后，从哪里进去，要做成什么：
模块侧栏要展示哪些操作、记录或事件；每项指向哪个页面位置或动作；收起、切换、停用时如何处理：
后台原样复用的入口／需要补的宿主服务：
上游用户操作 → 梦蝶入口 → RPC 或事件：
本次支持的操作／暂未覆盖的上游操作：
启停何时生效／运行中如何收尾／重启及重装后保留什么：
最近的仓库样例／涉及的文件：
交付时填写：整套组合的 Windows 操作结果、测试或截图位置、真实与模拟部分、随哪个应用版本或补丁上架。
```
