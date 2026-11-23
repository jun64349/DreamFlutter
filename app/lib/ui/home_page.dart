import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'proto_icon.dart';
import 'window_frame.dart' show AppTitleBar;
import 'package:flutter/services.dart';

import '../state/agent_controller.dart';
import 'agent_scope.dart';
import 'onboarding_tour.dart' show TourAnchor;
import 'butterfly_page.dart';
import 'chat_view.dart';
import 'desktop_module_views.dart';
import 'extension_dialogs.dart';
import 'library_page.dart';
import 'memory_page.dart';
import 'overlay_panel.dart' show ShellOverlaySidebar;
import 'rich_blocks.dart';
import 'sidebar.dart';
import 'attention_page.dart';
import 'settings_page.dart';
import 'shell_widgets.dart';
import 'schedule_page.dart';
import 'spending_page.dart';
import 'keys.dart';
import 'notes.dart';
import '../state/goal_conversation.dart';

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  StreamSubscription<String>? _toasts;
  final _scaffoldKey = GlobalKey<ScaffoldState>();
  var _collapsed = false;

  /// Pages opened at least once (kept alive afterwards).
  final _visited = <AppSection>{};
  void _scheduleJump() { if (mounted && scheduleNavigationRequest.value != null) AgentScope.read(context).showSection(AppSection.schedules); }

  bool _onKey(KeyEvent event) {
    if (event is! KeyDownEvent) return false;
    final agent = AgentScope.read(context);
    final keys = HardwareKeyboard.instance;
    if (Platform.isWindows && event.physicalKey == PhysicalKeyboardKey.keyU &&
        !keys.isMetaPressed && !keys.isAltPressed && agent.backend.isConnected &&
        (ModalRoute.of(context)?.isCurrent ?? true) && !agent.section.isOverlay &&
        agent.desktopPlugins.opensSpending('KeyU', control: HeldKeys.control, shift: HeldKeys.shift)) {
      agent.showSection(AppSection.spending);
      return true;
    }
    if (event.logicalKey == LogicalKeyboardKey.escape && agent.section.isOverlay &&
        (ModalRoute.of(context)?.isCurrent ?? true)) {
      agent.showSection(agent.baseSection);
      return true;
    }
    if (event.logicalKey != LogicalKeyboardKey.keyB) return false;
    if (!HeldKeys.primaryOnly || keys.isAltPressed || keys.isShiftPressed) return false;
    if (MediaQuery.sizeOf(context).width / agent.zoom < 860) {
      final scaffold = _scaffoldKey.currentState;
      if (scaffold != null && !scaffold.isDrawerOpen) scaffold.openDrawer();
    } else {
      setState(() => _collapsed = !_collapsed);
    }
    return true;
  }

  @override
  void initState() {
    super.initState();
    scheduleNavigationRequest.addListener(_scheduleJump);
    HardwareKeyboard.instance.addHandler(_onKey);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final agent = AgentScope.read(context);
    // The controller's messages come as notes at the top of the conversation column (user 2026-11-17).
    _toasts ??= agent.toasts.listen((message) {
      if (mounted) showNote(message, kind: noteKindOf(message));
    });
  }

  @override
  void dispose() {
    HardwareKeyboard.instance.removeHandler(_onKey);
    _toasts?.cancel();
    scheduleNavigationRequest.removeListener(_scheduleJump);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final agent = AgentScope.of(context);
    final baseSection = agent.baseSection;
    _visited.add(baseSection);
    final module = agent.desktopPlugins.module(agent.desktopModuleId)?.module;
    RichRenderer.configure((agent.coreInfo['port'] as num?)?.toInt());
    void close() => agent.showSection(agent.baseSection);
    return ExtensionDialogHost(
      child: LayoutBuilder(builder: (context, constraints) {
        final narrow = constraints.maxWidth < 860;
        final sidebarWidth = narrow || _collapsed ? 0.0 : agent.sidebarWidth.clamp(180.0, MediaQuery.sizeOf(context).width * .36);
        final captionInset = (AppTitleBar.realWindow && !Platform.isMacOS) ? AppTitleBar.captionWidth : 0.0;
        Widget header(AppSection section, {bool panelVisible = false}) => AppTitleBar(
          windowButtons: AppTitleBar.realWindow,
          contentOnly: true,
          showCaptionButtons: false,
          captionInset: panelVisible ? 0 : captionInset,
          active: baseSection == section,
          leading: narrow || _collapsed ? IconButton(
            tooltip: narrow ? '打开侧栏' : '展开侧栏（${HeldKeys.primaryLabel} + B）',
            onPressed: narrow ? () => _scaffoldKey.currentState?.openDrawer() : () => setState(() => _collapsed = false),
            style: IconButton.styleFrom(minimumSize: const Size(30, 30), fixedSize: const Size(30, 30), padding: EdgeInsets.zero),
            icon: const ProtoIcon('side'),
          ) : null,
        );
        Widget pageWithHeader(AppSection section, Widget page) => Column(children: [
          header(section),
          Expanded(child: page),
        ]);
        final modulePage = desktopModuleViews[module?.view]?.page;
        final pages = ShellPageMotion(
          page: (baseSection, module?.id),
          child: IndexedStack(index: baseSection.index, sizing: StackFit.expand, children: [
            if (agent.builtinAvailable('workbench')) TickerMode(enabled: baseSection == AppSection.chat, child: ChatView(
              captionInset: captionInset,
              headerBuilder: (panelVisible) => header(AppSection.chat, panelVisible: panelVisible),
            )) else const SizedBox(),
            agent.builtinAvailable('butterfly') && _visited.contains(AppSection.butterfly) ? TickerMode(enabled: baseSection == AppSection.butterfly, child: ButterflyPage(
              captionInset: captionInset,
              headerBuilder: (panelVisible) => header(AppSection.butterfly, panelVisible: panelVisible),
            )) : const SizedBox(),
            agent.hasAvailableModule && _visited.contains(AppSection.tasks) ? pageWithHeader(AppSection.tasks, const TourAnchor('attention-page', child: AttentionPage())) : const SizedBox(),
            const SizedBox(),
            const SizedBox(),
            const SizedBox(),
            const SizedBox(),
            agent.builtinAvailable('butterfly') && _visited.contains(AppSection.schedules) ? pageWithHeader(AppSection.schedules, const SchedulePage()) : const SizedBox(),
            if (baseSection == AppSection.desktopModule && modulePage != null)
              ExcludeFocus(
                excluding: agent.section.isOverlay,
                child: Offstage(
                  offstage: agent.section.isOverlay,
                  child: pageWithHeader(AppSection.desktopModule, KeyedSubtree(
                    key: ValueKey('desktop-module-view-${module!.id}'),
                    child: modulePage,
                  )),
                ),
              )
            else
              const SizedBox(),
          ]),
        );
        return Scaffold(
          key: _scaffoldKey,
          drawer: narrow ? Drawer(width: 264, backgroundColor: Theme.of(context).colorScheme.surfaceContainerHighest, child: SafeArea(child: Sidebar(onCollapse: () => _scaffoldKey.currentState?.closeDrawer()))) : null,
          body: ShellOverlaySidebar(width: sidebarWidth, child: Stack(fit: StackFit.expand, children: [
          Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (!narrow && !_collapsed) Sidebar(onCollapse: () => setState(() => _collapsed = true)),
            Expanded(child: KeyedSubtree(key: noteAnchorKey, child: pages)),
          ]),
          if (agent.section == AppSection.settings) Positioned.fill(child: SettingsOverlay(onClose: close)),
          if (agent.section == AppSection.memory) Positioned.fill(child: MemoryOverlay(onClose: close)),
          if (agent.section == AppSection.library) Positioned.fill(child: LibraryOverlay(onClose: close)),
          if (agent.section == AppSection.spending) Positioned.fill(child: SpendingOverlay(onClose: close)),
          if (AppTitleBar.realWindow && !Platform.isMacOS) const Positioned(top: 0, right: 0, child: AppTitleBar(windowButtons: true, captionOnly: true)),
          Positioned.fill(child: ValueListenableBuilder(valueListenable: agent.appearance, builder: (context, appearance, _) {
            final factor = switch (appearance.paperTexture) { 'off' => 0.0, 'cotton' => .7, 'grain' => 1.35, _ => 1.0 };
            return PaperGrain(strength: appearance.paperStrength * factor);
          })),
          ])),
        );
      }),
    );
  }
}
