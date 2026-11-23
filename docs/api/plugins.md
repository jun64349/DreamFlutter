# 模块与插件管理接口

适用于 Windows 内部纯净构建。在本机已认证的 WebSocket 上调用。工作台与蝶君是产品模块，记忆是可管理的系统能力。本构建可安装目录为空。完整字段和前端读法见[模块管理页面契约](module-management-ui.md)。

## plugins.list
<!-- api:method -->

无参数。返回 `{builtinLifecycleVersion:1,plugins:Plugin[]}`，默认配置列出 `workbench`、`butterfly`、`memory`，三者均为 `kind:"system"`。工作台和蝶君带 `module`，记忆只在能力管理中出现。窗口用 `active` 决定可用入口，用 `enabled` 表示启用偏好，用 `restartRequired` 提示等待重启。顺序由窗口按产品导航规则排列。

## plugins.install
<!-- api:method -->

参数 `{id}`。只接受本次发行明确登记的可安装项。纯净构建的可安装 ID 集合为空。内置项返回 `forbidden`，旧演示 ID 和其他未知 ID 返回 `not_found`。

## plugins.remove
<!-- api:method -->

参数 `{id}`。用于移除登记的可安装项。三个系统项目只可启停，移除返回 `forbidden`。不在目录中的 ID 返回 `not_found`。

## plugins.enable
<!-- api:method -->

参数 `{id}`。成功返回最新列表。工作台与蝶君本次运行生效，蝶君会检查中断任务的回执。记忆保存启用偏好，后台重启后装配。

## plugins.disable
<!-- api:method -->

参数 `{id}`。成功返回最新列表。工作台和蝶君停止各自的活动，保留数据。停用记忆保存偏好，重启后停止装配。维护期间被拒绝的操作返回 `busy`。旧版个人档案中未装配的扩展记录由后台保留，不能用旧 ID 重新启用。

## plugins.sync
<!-- api:method -->

接受可选的 `directory`，供发行包已经批准的模块资源同步。同步成功时返回 `{availableVersion:string|null}`，各模块的候选版本见最新 `plugins.list` 的 `curated` 字段。纯净版的受信资源清单为空，使用默认来源或传入旧发行目录均返回 `unavailable`，不会枚举该目录或访问网络。窗口只有在列表返回可同步条目时才显示同步入口。

## plugins.changed
<!-- api:event -->

`{event:"plugins.changed",id}` 通知已连接的客户端有状态变更。收到事件或重新连接时重读列表。需要会话能力的页面也应在 `settings.changed` 后核对记忆可用性。

## modules.state
<!-- api:method -->

参数 `{id}`。读取已登记并激活的扩展模块的业务快照。纯净构建没有该类模块。内置工作台与蝶君的业务查询分别在[会话](sessions.md)与[蝶君](butterfly.md)中，通用能力由[模块接口](module-interfaces.md)说明。

## modules.action
<!-- api:method -->

参数包含扩展模块的 `id`、`action` 和业务参数。由活动模块执行，动作的参数、返回和错误应随模块实现登记。当前版本没有可调用的扩展业务动作。

## modules.settings
<!-- api:method -->

参数含扩展模块的 `id` 和由该模块声明的设置值。返回模块的实际设置或快照。工作台、蝶君和系统设置继续用各自现有接口保存。

## modules.changed
<!-- api:event -->

`{event:"modules.changed",id}`。扩展模块可通过宿主通知其业务记录变化，窗口按该 ID 重新读取业务状态。
