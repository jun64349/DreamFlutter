# Windows 卸载

Velopack 安装版使用安装根目录下的 `data`。预演和钩子读取该安装的存储配置。Windows V1.1 停止后台后，按运行器在本安装目录留下的标记核对并注销 AppContainer profile，再清理沙箱目录。升级用户若仍有已登记的旧沙箱，卸载时继续执行磁盘归属检查。系统 WSL、其他发行版和用户的外部项目文件保留。

Windows「已安装的应用」中的卸载命令由本安装专属的小程序处理。点取消会回到原状态。点确认后，程序先核对后台和窗口并让它们退出，完成数据清理后才交给 Velopack 删除程序、快捷方式和卸载登记。同一安装重复点击只处理一次。成功后进度窗口自动关闭。

应用内的数据保留功能核对本安装的 `<安装根>/data`。如果首次设置把整个资料根选在其他位置，系统卸载可能提示先退出梦蝶。此时先在托盘结束窗口和后台，再从 Windows 设置卸载。

## uninstall.prepareExit
<!-- api:method -->

- **用途** 由系统卸载器通过本机已认证连接调用，准备关闭这次安装的窗口和后台。
- **参数** 无。
- **返回** `{ ok: true }` 表示已接受请求。卸载器另行等待进程退出并核对归属。
- **错误** `forbidden` 表示没有已认证窗口连接，`unavailable` 表示当前后台不属于 Windows 安装版，`busy` 表示还有工作或维护操作进行中。
- **事件** 通过已有的 `updates.closeWindow` 通知对应窗口退出。

## uninstall.preview

- **用途**：预演当前 Windows 安装的卸载目标，供 0.12 的确认界面使用。
- **调用方**：窗口，工作台和蝶君共用。
- **参数**：无。预演读取当前的保留数据标记。
- **返回**：`dataDir: string` 为安装数据根目录，`sandboxDir: string` 为沙箱目录，`distro?: string` 为记录中的发行版名，`preserveTo?: string` 为保留位置。`remove: {path: string, tree: boolean, kind: string}[]` 为当前存在的清理目标，`tree` 为真表示整个目录。`review: {path: string, reason: string}[]` 为需要核对的遗留项目。
- **错误**：`forbidden` 无已连接窗口，`unavailable` 当前后台不属于支持预演的 Windows 安装，`bad_config` 存储配置、标记或路径无法核实。
- **事件**：无。读取清单时不停止进程、不访问 WSL、不删除数据。执行时重新读取计划，并核对 WSL 注册磁盘。
- **开放范围**：仅内部。

## 保留数据标记

0.12 在需要保留数据时，以 UTF-8 写入 `<安装根>/data/uninstall-keep-data`，内容是 `1`，末尾允许换行。选择全部清除时移除标记。写完标记后可以再次调用 `uninstall.preview`。其他内容会报配置错误。

保留模式仍会注销沙箱并删除磁盘和干净副本。因为 Velopack 会删除整个安装根，卸载器在移除软件前把数据移到与安装根同级的 `<安装根名>.preserved-data`，遇到现有同名目录加数字后缀。卸载器消费标记，重写存储配置中原先位于 `data` 内的路径。搬到安装根之外的数据仍在原处。 [Velopack 保留文件说明](https://docs.velopack.io/integrating/preserved-files)

## uninstall.start
<!-- api:method -->

- **用途** 在 Windows 安装版交给与系统设置共用的卸载器。它先取得本安装的独占锁，再接收数据选择，等待窗口与后台退出后核对清理结果。
- **调用方** 已连接窗口。
- **参数** `keepData: boolean`、`windowPid: number`。
- **返回** `{ started: true }`。后台约 300 毫秒后关闭；窗口收到结果后自行退出。
- **错误** `forbidden`（非窗口）、`unavailable`（非 Windows 安装版或无法启动）、`busy`（有工作运行）、`bad_request`（参数无效）、`bad_config`（保留数据标记不是普通文件）。
- **事件** `updates.closeWindow` 通知本安装的窗口退出。
- **开放范围** 仅内部。

## uninstall.preservedData
<!-- api:method -->

- **用途**：查询当前安装旁可供恢复的保留数据。
- **调用方**：窗口，工作台和蝶君共用。
- **参数**：无。
- **返回**：`{ candidates: { path: string, bytes: number, savedAt: number }[] }`。大小是保留目录内文件字节总数，保存时间是 Unix 毫秒时间戳，最新优先。没有候选、不是安装版、当前已有数据或正在恢复时返回空数组。
- **错误**：`forbidden` 无已连接窗口，`unavailable` 无法读取候选目录。
- **事件**：无。
- **开放范围**：仅内部。

## uninstall.restorePreservedData
<!-- api:method -->

- **用途**：准备恢复指定候选并请求后台重启。
- **调用方**：窗口，工作台和蝶君共用。
- **参数**：`path: string`，必填，使用查询返回的候选路径。
- **返回**：`{ restarting: true }`，表示已提交重启切换，最终结果通过 `backup.restoreResult` 查询。
- **错误**：`forbidden` 无已连接窗口，`bad_request` 缺路径，`unavailable` 当前不是支持恢复的安装或准备失败，`busy` 后台有工作或恢复已在进行，`conflict` 当前已有数据，`not_found` 候选不可用，`bad_config` 布局不兼容、候选含外移目录或含未核对的更新或切换记录。
- **事件**：无专属推送。后台关闭，窗口按正常流程重新连接。
- **开放范围**：仅内部。

恢复只接受新安装的空白数据状态，允许后台启动生成的数据库和初始设置。先校验数据库，再在重启前准备副本，原保留目录留在原位。用户放弃恢复时无需调用任何接口。

## 清理范围和日志

- 搬迁后的目录由 `storage-locations.json` 决定。数据库、日志的外部目录只清理产品自己的文件。工作台打开的外部项目和其他文件不作为清理目标。
- Git 兼容工作区通过本地 `windows-workspace-placement.json` 和盘根私有目录中的归属标记共同确认。确认后注销本安装的对应 profile。删除全部数据时一并清理这些私有目录。选择保留数据时，盘根工作文件留在原处，实际路径写入保留回执。归属无法确认时保留该目录及核对记录。
- v0.3.1 数据仅在本安装的迁移记录成功、记录中的来源与旧路径一致，且旧目录的迁移标记反向指向本安装时清理。旧沙箱磁盘仍在时保留旧目录并记入核对项。共享 Pi 目录仅清除旧 DreamFlutter 数据库明确引用、位于其 `sessions` 树中的 JSONL 文件。
- 沙箱名只取 `distro.txt`，注销前比对 WSL 记录指向的磁盘与计划中的 `disk/ext4.vhdx`。注销失败会记录残留。磁盘删除会有限次重试，仍被占用时日志记录具体路径，不登记重启删除。
- 日志为 `%TEMP%/dreamflutter-uninstall-*/uninstall.jsonl`，记录操作、状态、路径及失败原因。大目录先移出安装目录，再由系统 PowerShell 清理。按日志中的 `bulk.queue` 和 `bulk.remove` 核对计划与结果。
- 系统和应用内入口在启动 Velopack 之前完成清理。选择保留数据时，先验证安装根之外的保留目录和回执。预检失败会中止卸载。Velopack 随后触发 `--veloapp-uninstall`，再次核对现场。 [Velopack 钩子](https://docs.velopack.io/integrating/hooks) · [Velopack 卸载顺序](https://docs.velopack.io/integrating/uninstalling)

