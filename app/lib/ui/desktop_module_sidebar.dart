import 'dart:async';

import 'package:flutter/material.dart';

import '../state/agent_controller.dart' show AppSection;
import '../state/desktop_plugins.dart';
import 'agent_scope.dart';
import 'sidebar_nav_row.dart';

/// The default navigation layout. A module can supply any sidebar widget.
class DesktopModuleSidebar extends StatelessWidget {
  const DesktopModuleSidebar({super.key, required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => ListView(
    primary: false,
    padding: EdgeInsets.zero,
    children: children,
  );
}

class DesktopModuleSidebarItem extends StatelessWidget {
  const DesktopModuleSidebarItem({
    super.key,
    required this.destination,
    required this.icon,
    required this.label,
    this.isDefault = false,
    this.selected,
    this.closeDrawer = true,
  });

  final String destination, icon, label;
  final bool isDefault, closeDrawer;
  final bool? selected;

  @override
  Widget build(BuildContext context) {
    final agent = AgentScope.of(context);
    final id = agent.desktopModuleId;
    if (id == null) return const SizedBox.shrink();
    final current = agent.desktopModuleDestination;
    return SidebarNavRow(
      key: ValueKey('desktop-module-destination-$id-$destination'),
      icon: icon,
      label: label,
      selected: selected ?? (current == destination || (current == null && isDefault)),
      closeDrawer: closeDrawer,
      onTap: () => agent.openDesktopModule(id, destination: destination),
    );
  }
}

/// Reveals a section after the module's scroll view and its content are laid out.
/// Ordinary rebuilds leave the user's scroll position alone.
mixin DesktopModuleSectionScroll<T extends StatefulWidget> on State<T> {
  (int, GlobalKey)? _lastReveal;

  void revealModuleSection(DesktopModuleView view, GlobalKey? anchor) {
    if (anchor == null) return;
    final agent = AgentScope.of(context);
    bool isVisible() => agent.section == AppSection.desktopModule &&
        agent.desktopPlugins.module(agent.desktopModuleId)?.module?.view == view;
    if (!isVisible()) return;
    final request = (agent.desktopModuleNavigationRevision, anchor);
    if (_lastReveal == request) return;
    _lastReveal = request;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _lastReveal != request) return;
      final target = anchor.currentContext;
      if (!isVisible() || agent.desktopModuleNavigationRevision != request.$1 || target == null) {
        _lastReveal = null;
        return;
      }
      unawaited(Scrollable.ensureVisible(target, alignment: .05));
    });
  }
}
