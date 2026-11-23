import 'package:flutter/widgets.dart';

import '../state/desktop_plugins.dart';
import 'experiment_compare_page.dart';
import 'learning_assistant_page.dart';
import 'pomodoro_page.dart';
import 'research_assistant_page.dart';

const desktopModuleViews = <DesktopModuleView, ({String icon, Widget page, WidgetBuilder? sidebarBuilder})>{
  DesktopModuleView.pomodoro: (
    icon: 'clock', page: PomodoroPage(), sidebarBuilder: PomodoroPage.buildSidebar,
  ),
  DesktopModuleView.learningAssistant: (
    icon: 'file', page: LearningAssistantPage(), sidebarBuilder: LearningAssistantPage.buildSidebar,
  ),
  DesktopModuleView.researchDossier: (
    icon: 'folder', page: ResearchAssistantPage(), sidebarBuilder: ResearchAssistantPage.buildSidebar,
  ),
  DesktopModuleView.experimentCompare: (
    icon: 'sort', page: ExperimentComparePage(), sidebarBuilder: ExperimentComparePage.buildSidebar,
  ),
};

const desktopModuleSettingsViews = <DesktopModuleSettings, ({String words, Widget page})>{
  DesktopModuleSettings.pomodoro: (words: '专注时长 休息时长', page: PomodoroSettings()),
  DesktopModuleSettings.learningAssistant: (words: '出题难度', page: LearningAssistantSettings()),
};
