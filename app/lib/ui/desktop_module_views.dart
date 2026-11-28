import 'package:flutter/widgets.dart';

import 'super_agent_team_settings.dart';
import 'super_agent_team_page.dart';

// The keys match the module.view and module.settings identifiers from Core.
// Native modules register their own pages, sidebar builders and settings here.
const desktopModuleViews =
    <String, ({String icon, Widget page, WidgetBuilder? sidebarBuilder})>{
      'super-agent-team': (
        icon: 'hub',
        page: SuperAgentTeamPage(),
        sidebarBuilder: buildTeamSidebar,
      ),
    };
const desktopModuleSettingsViews =
    <String, ({String icon, String words, Widget page})>{
      'super-agent-team': (
        icon: 'hub',
        words: 'Super Agent Team 总协调 执行者 研究 编程 模型 思考深度 上下文预算 布局 右侧 下方 轮次 并行',
        page: SuperAgentTeamSettings(),
      ),
    };
