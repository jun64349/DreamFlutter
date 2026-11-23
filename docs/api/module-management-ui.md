# 模块管理页面后台契约

内部纯净版从主侧栏第一行「模块管理」或「设置 › 模块 › 模块管理」进入同一个页面。管理页列出工作台、蝶君及记忆；可安装目录为空。打开新旧档案均以当前发行目录为准。

| 字段 | 前端用法 |
| --- | --- |
| `id,title,description,packageName,version,source,dshVersion` | 行标识使用 id。名称与说明用于显示。 |
| `kind,installed,installedVersion?` | kind 为 system 或 catalog。当前三个内置项都是 system，installed 为 true。 |
| `enabled,active,restartRequired` | 偏好、本次实际运行状态、等待重启分别显示。停用记忆插件后，重启前 active 仍可以是 true。 |
| `module?` | 工作台与蝶君有 `{id,view}`。独立模块还能声明 settings，在当前 Flutter 注册表匹配实际页面。 |
| `curated?` | 随包批准可单独同步资源的条目带有此字段。可用资源版本和已装版本分别为 `availableVersion`、`installedVersion`，缺少时为 null。`updateAvailable` 表示有经核验的候选版本。三个内置项均省略此字段。 |
| `conversation?,dataInterfaces?` | 已挂接的会话能力，以及模块声明的导入和导出格式。做能力相关界面时读取[统一模块契约](module-interfaces.md)。 |

`plugins.list` 无参数。安装、移除、启用、停用均传 `{id}`，成功返回与列表相同的结构。错误和事件参见[管理 RPC](plugins.md)。`plugins.sync` 保留为管理接口。只有当前发行批准了可同步条目，窗口才显示入口。前端应保留真实空目录，旧演示不能作为本地默认项补回。

窗口使用 `builtinLifecycleVersion:1` 识别可由后台启停的预装产品。一个产品停用后移除它的工作入口；之前记住的产品无法使用时，选择最近的可用模块，两者均不可用时打开模块管理。蝶君恢复项目调用 `butterfly.recovery` 查看，只对需要确认的项目调用 `butterfly.resolveRecovery`。[恢复请求](butterfly.md)

旧管理入口「插件」仍可跳转到「模块管理」。后续批准的扩展可以在自己的主页面和左栏中段提供交互，需要用户配置的扩展将设置页面登记到设置导航第二组。模块顶级导航使用稳定 ID，展示标题由前端决定。[窗口开发指南](../design/plugin-frontend-adaptation.md) · [纯净版管理报文](examples/clean-platform.json)
