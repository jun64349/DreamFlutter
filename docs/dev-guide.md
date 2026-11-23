# 开发规范与踩坑

开发前先读这份。每一条都是真实出过的问题，后面写了是哪次发现的。新踩的坑加在对应的节里。
测试清单见 [testing/scenarios.md](testing/scenarios.md)，交接和历史见 [HANDOFF.md](HANDOFF.md)。

开发前同时读 [v1.0.0 收敛说明](history/v1.0-convergence.md)：用户已确认现有计划基本满足需求；完成既定范围、必要修复与验收，新增增强项留到 1.x，不擅自扩大或削减 v1.0.0 范围。

## 一、窗口（Flutter）

制作梦蝶模块时，按[DSH 插件接入梦蝶 Flutter 窗口](design/plugin-frontend-adaptation.md)选取插件、接入窗口、验收整套组合并随版本上架。

### 后台按模块归档

**产品模块准入。** 每个产品默认挂接宿主提供的 Agent 循环、运行时、记忆管理及快照。开发者在模块目录声明资源范围、依赖、动作、数据版本及可供其他模块调用的联动接口。界面可以按需采用这些能力。发布前逐项核对 `modules.contracts` 的可用、已停用、暂不可用和预留状态，测试模块数据隔离、声明相同版本的两端能协作。见[完整开发与前端契约](api/module-interfaces.md)。

独立产品模块按稳定的模块 ID 建一个目录 `core/src/dsh/plugins/packages/<module-id>/`。模块入口、清单、私有业务逻辑、格式转换和独占的脚本或资源都放在里面。确实被多个模块使用的会话、记忆、权限、存储等能力由各自的平台目录维护，通过公开接口供模块调用。宿主在目录中登记模块，在管理器里按能力分派；其他模块不得跨目录导入它的私有文件。一个模块组合多个插件时，由模块入口装配它们，目录按实际需要划分，简单模块无需创建空的子目录。

以 `research-dossier` 为例，从[模块入口](../core/src/dsh/plugins/packages/research-dossier/index.ts)可以找到资料、证据和汇总流程；[文件提取器](../core/src/dsh/plugins/packages/research-dossier/research-file.ts)及其[Python 脚本](../core/src/dsh/plugins/packages/research-dossier/assets/research-extract.py)也归它管理。共享的 Python 运行环境仍由平台工具链提供。排查导入问题时，可以从 `modules.extractResearchFile`、模块 ID、提取器一路查到脚本，然后复跑[文件格式测试](../core/test/research-file.test.ts)和[科研流程测试](../core/test/research-dossier.test.ts)。

测试、样例输入和验收输出分别放在测试目录与对应版本的验收目录。新增同模块的多份测试可统一放在 `core/test/<module-id>/`；沿用已有测试入口时在开发文档中列出。用户档案和运行日志写在平台管理的数据目录。新模块的诊断应能按模块 ID 检索，涉及会话或任务时一并记录相应标识。[模块接口、权限与更新规则](architecture/module-capabilities.md)

### 1. 被 IndexedStack 留着的页面还活着

导航（工作台 / 蝶君 / 任务 / 记忆 / 技能）和蝶君的「交流 / 工作」都用 IndexedStack：没显示的页面不画、不接收点击，但**仍在树里、仍在布局、仍在收全局事件**。

- 拖放：`DropTarget` 收整个窗口的拖放，不管自己在不在屏幕上 → 工作台拖进的图片也进了蝶君的输入框（v0.3.2 实测）。拖放区一律 `enable: ... && showsOnScreen(context)`（`ui/common.dart`）。
- 同理要小心：`HardwareKeyboard` 处理器、控制器的广播流（`fileDrops`、`mentionRequests`）、定时器。加之前问一句：这个页面藏在后面时还会响应吗？
- 两个 `AgentController`（工作台和蝶君）共用一个后台连接，事件要按控制器分开处理。
- 测试：`find.byType(...)` 默认跳过不在屏幕上的组件，要测隐藏页面时用 `skipOffstage: false`。

### 2. 界面缩放用的是 Transform，Flutter 的部分坐标换算不认

`AppZoom` 按「尺寸 ÷ 缩放」布局、再整体放大绘制。Flutter 自己的**滚动列表选区**（`_ScrollableSelectionContainerDelegate`）把没缩放的滚动偏移加到缩放后的坐标上：缩放 110%、往下滚 2000 像素就错 200 像素，拖第一段选中第三段，偏得多了干脆选不上（v0.3.2 实测）。

- 对话列表的做法：`SelectionContainer.disabled` 包住 `ListView`，每一行用 `SelectionRegistrarScope` 直接登记到外面的 `SelectionArea`（`chat_view.dart`）。**以后在滚动列表里放可选文字都照这样做**。
- 任何拿 `globalPosition` 和滚动偏移做加减的代码，都要在缩放 ≠ 100% 时测。
- 测试默认缩放 100%、对话很短，这类问题全都测不出来：选字、点击位置、弹出菜单位置的测试要加「缩放 125% + 长对话」的组合（`chat_reading_test.dart`）。
- 0.12.1 补充：选区菜单由 Flutter 的 selection toolbar follower 挂在根 Overlay，再继承区域缩放；只对根 Overlay 调一次 `globalToLocal` 不够。`chat_view.dart` 同时换算菜单锚点和可用视口，保持 1.0/1.25/1.5/1.65 物理缩放的定位用例。新标准 100% 的原始 zoom 是 1.1，新 150% 是 1.65；既有偏好不再乘一次。
- 测试拖选需取 `RenderParagraph.getBoxesForSelection` 的实际字形矩形，段落外框中心可能落在换行空隙，产生“菜单定位正常但没有引用”的假失败。页内表单点击保存先确保按钮在视口内；保存中按钮文字可能变成进度图，不能继续按“保存”文字找按钮。应同时断言请求已开始、按钮已禁用。

### 2a. 新包启动检查不能只等端口就绪便关闭

0.12.1 隔离包检查中，后台 TCP 端口已就绪，但脚本尚未确认实际界面完成加载；此时发关闭请求触发了“还有任务，是否退出”的确认框；无人处理弹窗的脚本报退出超时。应先确认实际界面加载状态，再正常退出并记录窗口退出码及所属后台进程；遇到超时先查看弹窗，不强杀、不把故障直接算作崩溃。该次初测失败记录保留，界面就绪后通过可见关闭按钮复验为退出码 0、无残留。窗口可见/端口就绪都不能当作完整初始化或真实 API 验收，屏幕截图也要排除前台其他窗口遮挡。

### 3. 修饰键会卡住

截图工具（QQ / 微信的 Ctrl+Alt+A、Win+Shift+S）在按键按下时抢走键盘，Flutter 收不到「松开」，`HardwareKeyboard` 就一直以为 Ctrl 还按着：滚轮变成缩放、列表不滚（v0.3.2 实测，点一下才恢复）。

- 判断 Ctrl / Shift 一律用 `HeldKeys.control` / `HeldKeys.shift`（`ui/keys.dart`，会问 Windows 实际按键状态）。不要再直接用 `HardwareKeyboard.instance.isControlPressed`。
- 集成测试里要把 `HeldKeys.askWindows = false`（测试按的键 Windows 不知道）。

### 4. 流式输出时每个字都重建整个对话

- `build` 里不做重活：不解码图片、不解析大文本、不新建 `ImageProvider` / 控制器。
- 图片用 `memoryImageOf(base64)`（`ui/common.dart`）拿同一个 `MemoryImage`，并加 `gaplessPlayback: true`。每次 `Image.memory(base64Decode(...))` 是新图片，会重新解码、空白一帧 → 生成时图片明暗闪（v0.3.2 实测）。

### 5. 跟随到底部：用户的操作永远优先

- 任何一次用户滚动（滚轮、拖动、滚动条、键盘）离开底部就立刻放开；只有真正回到底部（2 像素内）或点「回到底部」才重新跟随。
- 不要用「离底部 80 像素内就重新吸附」这种大阈值：一格滚轮约 50 像素，生成时下一帧就被拉回去，滚轮完全不能用（v0.3.2 实测）。
- 贴底在布局时做（`correctPixels`），不要在下一帧 `jumpTo`（会抖，额外测试 7）。

- 用户读的位置要稳（v0.3.3 实测「时不时往上弹」）：`ListView.builder` 会回收滚出去的行，回来时重新搭建。重新搭建时高度会变的东西（卡片先显示「正在打开…」再撑开、图片解码后才有高度、折叠状态丢了）会把下面的内容整体推走。
  - 对话列表每行包 `_AnchoredRow`：整行在视口上方时它变高变矮，列表偏移跟着补上（像浏览器的 scroll anchoring）。别的长列表有同样问题时照做。
  - 能同步拿到的就同步拿：卡片的信息和高度记在 `CardStage`（`info` / `height`），重新搭建时直接用。
  - 入场动画只给真正新出现的行（`_seen`），不要按「正在运行」一刀切：滚回来的旧行会重播动画，看起来像整个对话在刷新。
- 发消息（包括排队插话）时回到底部跟随：内容没变时列表不会重新布局，`stick = true` 不会生效，要在下一帧 `toEnd()`。

### 6. 文字和选区

- `TextStyle.backgroundColor` 会盖住选区：段落先画选区、后画文字（含背景）。可选文字里不要用文字背景色（v0.3.1 实测 3，行内代码）。
- **flutter_markdown_plus 会把它自带的默认样式和我们给的 `MarkdownStyleSheet` 合并**，我们没写的字段沿用默认值。默认的 `code` 带卡片色底色，所以「去掉 backgroundColor」等于没改：v0.3.3 以为修好了行内代码的选区，用户实测还是选不中（v0.3.3 实测第 1 条）。要明说 `backgroundColor: Colors.transparent`。测试要查**实际画出来的** span 样式（`markdown_view_test` 的「no ground」），不要只查自己写的样式表。
- Markdown 里行内元素的自定义组件（`MarkdownElementBuilder` 返回的 widget）如果不是 `Text`，会被当成段落外的单独一块：在它后面断行，也不在段落的选区里（v0.3.3 实测，文件名链接）。要嵌在句子里，就返回 `Text.rich(WidgetSpan(...))`：占位符在合并时原样保留，里面的文字照样登记到选区、复制顺序正确。不要指望 `TextSpan` 的 `onEnter` / `mouseCursor`：flutter_markdown_plus 合并相邻文字时会重建 `TextSpan`，只留下 text、style、recognizer。
- 可点的东西靠悬停效果（底色、手形光标）表明，不要再加说明气泡（用户 v0.3.3 的意见）。
- 给模型看的文字不要原样给人看：Pi 在带图消息里加的 `[Image: original …, displayed at …]` 在 `splitMentions` 里去掉了（v0.3.2 实测）。

### 7. 布局

- 每个新页面都要在「小窗口 + 150% 缩放」下不溢出：`scenarios_test.dart` 会打开所有页面、设置分类和主题，有溢出就失败（v0.3.3 由它发现左侧导航在 150% 时溢出）。
- 侧栏、导航这种「上面一组、`Spacer`、下面一组」的竖排，放不下时要能滚（`_FitOrScroll`）。
- 可拖宽的栏要按**最窄**的宽度排：0.4 的侧栏底部 5 个图标在最窄 200 时溢出，所以最窄改成 232（`Preferences.sidebarWidths`），按钮用紧凑密度。

### 8. 顶栏在导航器外面（0.4）

`AppTitleBar` 放在 `MaterialApp.builder` 里（每个页面都有、不跟界面缩放），所以它**上面没有 Navigator**：

- 它的菜单用 `MenuAnchor`（靠 Overlay），不能用 `PopupMenuButton` / `showMenu` / `showDialog`（都要 Navigator）。Overlay 由 builder 里的 `Overlay.wrap` 提供，Tooltip 也靠它。
- 要弹对话框的操作不放在顶栏：原来顶栏「⋯」里的存成技能、模板、定时、记忆快照搬到了右栏的「常用操作」（`SessionActions`）。
- `DragToMoveArea` 只包空白处和标志，不包按钮（它带双击识别，会拖慢里面按钮的单击）。
- 菜单是键盘（Ctrl O）打开的时候焦点不在菜单里，Esc 不会自动关：顶栏的键盘处理里自己关。
- 详情（右栏）现在默认关着、可以盖在对话上：窄窗口里它会挡住输入框右边，测试里要发消息先关掉它。

### 9. Flexible 和 Expanded 放在同一行，Flexible 用不完的空间会变成行末空白

一行里同时有 `Flexible`（按内容收缩）和 `Expanded`，剩余空间按 flex 先平分；`Flexible` 用不完的那部分**不会**再分给 `Expanded`，而是留在整行最后。0.4.0 的顶栏就是这样：路径是 `Flexible`、拖动区是 `Expanded`，结果详情按钮和窗口按钮离右边缘空出一大截（用户实测；组件测试不画窗口按钮，视觉检查的截图里详情按钮也没贴边，但当时没看出来）。

- 要「内容在左、空白撑满、按钮在右」：把内容和空白合成一个 `Expanded`，里面用 `Stack`（空白铺底、内容 `Align` 在左），或者只留一个 flex 子项。
- 看截图时检查一下：靠右的按钮是不是真的贴着右边缘。

### 10. 侧边对话这类「附属会话」要自己收尾（0.4）

窗口里关掉一个对话只是不显示它，后台的会话留着，等空闲一阵才回收（`_close`）；窗口重新连上后台时，还活着的会话会被接回列表（`_attachLiveSlots`）。普通对话这样做是对的，**但侧边对话不会再被打开**：0.4 第一次在真实模型上跑侧边对话，点「结束」后它在后台还开着，窗口重开时被接成了一个没名字的对话（端到端测试 1b 撞出来）。

- 附属于某个窗口、用完就扔的会话（侧边对话）：结束时 `slot.close`（`_endSideChat`），后台的会话信息标明来历（`forkOf`），重连时跳过。
- 以后再加这类会话（比如子 Agent 的临时会话），照这样做，并在测试里查「结束后后台收到关闭」「重连时不接回」。

## 二、后台（core）

- 加表要在模块里 `core.declareBackup(...)`，有路径的列写进 `paths`，否则 `backup.test.ts` 失败。数据库迁移只能往后追加（`schema.ts`）。
- 记忆：
  - 写之前查有没有意思相近的（`nearDuplicate`）：说得更完整的变成「修改」建议，重复的不写（v0.3.2 实测：「回复要简练，少说话」和「回复要简练，别长篇大论……」同时进了记忆库）。
  - 记忆以「用户」为主语。Agent 的名字、身份不是用户的信息（v0.3.2 实测：蝶君会话里提取出「用户叫蝶君」）。
  - 提取时把全部记忆和待确认的候选给模型看，不要只给和这次对话字面相近的几条。
  - 记忆系统的整体重做在 v0.5，见 [memory-design.md](architecture/memory-design.md) 末尾「v0.3.2 实测问题」。
- 测试里要关掉自动标题和自动提取记忆（harness 已关），否则会抢走假模型预设的回复。
- 假模型错误信息里带 "rate limited" 会触发 Pi 的自动重试。
- 平台默认记忆只在 `buildCore({ platformMemory: true })`（main.ts）时写入；测试默认关，需要时 `startTestCore(dir, { platformMemory: true })`。（v0.13）
- 定时运行里被策略拦下的工具会让这次运行记为失败、不重试；新增「按设计改道」的拦截（像显式写记忆变候选）要在 `toolPolicy` 里排除，否则会误判没做成。（v0.13）
- 已开会话的技能列表按 `LibraryRegistry.revision` 刷新；改技能信任/启用一律走 `library.write`，别直接改表。（v0.13）
- 窗口集成测试里 `tester.runAsync` 会吞掉异常、返回 null：调后台要在里面 try/catch 再在外面抛出，否则失败的调用看起来像成功（v0.13 真实验证踩过）。
- Pi 模板没有裸写的 `${1}`，要写 `${1:-}`。

## 三、开发环境和工具

- **PowerShell 5.1 读写文件默认用系统编码（GBK）**：`Get-Content` / `Set-Content` 会把 UTF-8 的中文弄乱，`-Encoding utf8` 写出的又带 BOM（v0.3.3 开发时把 `common.dart` 弄坏过一次）。改源文件只用 Edit / Write 工具；必须用 PowerShell 时读写都显式 `-Encoding utf8`，写完检查没有 BOM。
- Bash 里用 heredoc / `node -e` / `sed` 写含反斜杠或 `${...}` 的代码会被吃掉（连 `<<'EOF'` 也一样：0.5 第 5 步写正则时 `\b`、`\s` 全没了，编译能过、规则却是错的）；写脚本用 Write 工具存文件再运行（放 scratchpad）。
- **Write / Edit 工具会把 `​` 这类转义直接变成真正的字符**：0.5 第 5 步的不可见字符检查写进源码后，正则里全是看不见的字符（能用，但没人看得出来）。源码里要写这类转义时，写完用脚本把看不见的字符换回 `\uXXXX`（或用 `String.fromCharCode(92)` 拼反斜杠），并用 `od -c` 看一眼。
- Bash 里没有 `python`；本机唯一的 node 是 Hermes 自带的 v22。要用 Python（比如 `scripts/brand/`）就用 `core\bin\uv.exe` 和 `core\python\` 建个临时 venv（命令在脚本开头）。
- **升级后后台第一次启动很慢**：刚复制的几千个文件第一次被 Node 读取时 Windows 会扫描，实测 11–22 秒（第二次 1–2 秒）。窗口等后台启动不能用短超时：现在是「进程活着就等，最长 2 分钟；进程退出马上报错」（`CoreLocator.waitForStart`；0.4.0 用户实测 22 秒，原来只等 20 秒）。
- **不要用 `dart format`**（这个项目不是它的格式，会大面积改旧代码）。照着旁边的代码手写。
- Bash 工具的沙箱启动不了 PowerShell：后台测试、`scripts/live-*.ts` 用 PowerShell 工具跑。
- 跑测试时不要改源文件（测试会读到半改的文件）；真窗口测试一个一个跑。
- Git Bash 调 `wsl.exe … --cd /workspace` 会被改写路径，要 `export MSYS_NO_PATHCONV=1`。
- `git push` 会卡在凭据选择窗口：用 `$env:GCM_INTERACTIVE="never"; git -c credential.helper= -c credential.helper=manager push …`（PowerShell）。
- 跑过真窗口测试（`flutter test integration_test/... -d windows`）后，`app\build\windows\x64\runner\Debug\dreamflutter.exe` 是测试程序，不能拿给用户试；给用户试的一律是安装包。
- 不要直接删改用户的安装文件夹（`E:\DreamFlutter测试版`），会被权限拦下；给用户复制命令（HANDOFF 开头有）。
- **改了界面文字或按钮位置，端到端脚本要一起改**：它按文字和悬停提示找按钮，组件测试不会提醒（0.4 改名「新建对话」、工作区按钮挪到顶栏后，脚本跑到一半找不到）。改完把 `e2e_test.dart` 里用到的所有界面文字在 `lib/` 里搜一遍。
- 真窗口测试里点刚滑出来的面板（详情）之前，先等动画走完（`pump` 几百毫秒）：动画中算出的按钮位置是错的，点了没反应，测试一直等到超时（0.4 侧边对话）。
- 测试失败第一步先确认是测试的问题还是代码的问题：例如 finder 默认跳过隐藏组件，看起来像代码没生效。改完的修复要确认「去掉修复测试会失败」。
- T-142 的原型预览按用户 2026-11-14 的要求用本机 Edge 扩展，不再使用此前异常等待的预览工具。扩展不能直接读本地文件时，用临时只读页面服务，核对完关闭。
- Edge 后台标签页可能暂停 `requestAnimationFrame`：读取布局用同步 `evaluate` 或 `wait selector`，不要在后台标签页 await 动画帧，否则会白等。

## 四、和用户协作

- 用户不是开发者：说平实的中文，给完整、可直接复制的 PowerShell 命令（先 `cd`）。
- 不要从 Claude 的终端替用户启动应用做试用（Claude 桌面版是打包应用，会重定向数据目录）；让用户自己双击。
- 提交、打 tag、推送都等用户说。
- 用户的真实测试很贵：发布前按 [testing/scenarios.md](testing/scenarios.md) 自己先走一遍，尤其是「缩放 + 长对话 + 生成中」「两个页面同时存在」这些组合。

## 五、界面、派工和收尾的规矩（2026-11-09，v0.7 实测后定）

- **1.0 前端视觉与页面已定**（2026-11-14 整体 UI 重做定稿）：以 [design/v1-redesign-spec.md](design/v1-redesign-spec.md) 和主原型 [design/prototype/v1-redesign.html](design/prototype/v1-redesign.html) 为准（朋友内测版见 [design/beta-pool.md](design/beta-pool.md)；早期 `interaction-v1.html` / `interaction-v2.html` 已作废，仅留历史）。新功能一律放进 1.0 现有页面和位置，不另起页面结构、不换交互方式，放不进去的先问用户。
- **概念、用词与交互流程**：看 [design/interaction-design.md](design/interaction-design.md)、[design/glossary.md](design/glossary.md) 和 [design/settled-behaviors.md](design/settled-behaviors.md)。概念表里没有的按钮、设置项、页面不能自己加，要加先问用户。原来「每样功能只配最少界面」的做法作废：v0.7 实测里「下一条作为新任务」这类按钮让用户看不懂，就是把后台概念直接做成了按钮。
- **让布局来说明**（用户 2026-11-09 加）：Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining. 避免不必要的次要标签和描述，让布局本身来传达信息。做界面时不加设计里没有的副标题、说明行、提示文字；验收时把多出来的当问题。见 [design/interaction-design.md](design/interaction-design.md) 第二节第 7 条。
- **派工单写明对应设计**：每张任务卡写出对应设计稿的哪一节、概念表哪几项；验收时对照检查。只做后端的任务写明「不露界面」。
- **测试和验收必须收尾清理**：建过的临时目录、测试用 WSL 发行版、候选包、隔离数据目录都要登记，任务结束时删掉（只删本任务建的，不碰用户的测试版和个人数据）；确实要留的写明位置、大小和原因。v0.7 时这些遗留在用户 C 盘积了 90–100 GB。
- **每次发版测启动和退出耗时**：冷启动、再次启动、退出各记一次，写进发布说明；比上一版明显变慢要说明原因。

## 六、发布前检查

1. 后台、窗口、协议层测试全过，`npx tsc --noEmit`、`flutter analyze` 没问题。
2. 场景巡检、视觉检查（看截图）、卡片、真实模型端到端都跑过。
3. 本版改到的地方，在 [testing/scenarios.md](testing/scenarios.md) 里有对应的行；新修的 bug 有回归测试，且确认去掉修复后测试会失败。
4. 打安装包，按「手动清单」走一遍。
5. 发布说明写清楚：修了什么、没修什么、要用户试什么。

### macOS Apple Silicon（arm64）内测版打包

- 在 Windows 改共享代码后，推送分支并在 GitHub Actions 手动触发 `.github/workflows/build-macos-beta.yml`（`macos-latest`，自动跑 core 测试、`flutter analyze`、调用 `scripts/package-macos.sh --beta` 与 `scripts/prepare-bundled-runtime-macos.mjs` 并上传 `.dmg` 和 `SHA256SUMS`）。
- 打包不内置 228 MB 本地语音模型 `model.int8.onnx`，首次使用本地语音时按需下载；内测版带 `Resources/beta-edition.json` 与 ad-hoc 签名（朋友首次打开按 [releases/macos-beta-guide.md](releases/macos-beta-guide.md) 放行）。
