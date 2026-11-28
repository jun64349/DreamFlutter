import 'package:flutter/material.dart';

import '../craft_style.dart';
import '../theme.dart';
import 'craft_surface.dart';
import 'motion.dart';
import 'proto_icon.dart';
import 'shell_widgets.dart';

/// A command or destination in the current module's sidebar.
class SidebarNavRow extends StatelessWidget {
  const SidebarNavRow({
    super.key,
    required this.icon,
    required this.label,
    required this.onTap,
    this.selected = false,
    this.badge,
    this.count,
    this.countBelowLabel = false,
    this.dot = false,
    this.closeDrawer = true,
  });

  final String icon;
  final String label;
  final VoidCallback? onTap;
  final bool selected;
  final String? badge;
  final String? count;
  final bool countBelowLabel;
  final bool dot;
  final bool closeDrawer;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final title = Text(
      label,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: context.text.bodyMedium?.copyWith(
        fontSize: 13.5,
        fontWeight: selected ? FontWeight.w500 : null,
        color: onTap == null
            ? colors.muted
            : selected
            ? colors.ink
            : colors.ink2,
      ),
    );
    final countText = count == null
        ? null
        : Text(
            count!,
            maxLines: countBelowLabel ? 1 : null,
            overflow: countBelowLabel ? TextOverflow.ellipsis : null,
            style: context.text.bodySmall?.copyWith(
              fontSize: 11.5,
              color: colors.muted,
            ),
          );
    return Semantics(
      button: true,
      enabled: onTap != null,
      selected: selected,
      child: Tooltip(
        message: label,
        excludeFromSemantics: true,
        child: PressFeedback(
          enabled: onTap != null,
          child: CraftSelectionSurface(
            selected: selected,
            child: Material(
              color: Colors.transparent,
              shape: craftButtonShape(context.painting.craftGeometry),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                onTap: onTap == null
                    ? null
                    : () {
                        onTap!();
                        if (closeDrawer) closeShellDrawer(context);
                      },
                child: Container(
                  constraints: const BoxConstraints(minHeight: 32),
                  padding: const EdgeInsets.fromLTRB(8, 4, 10, 4),
                  decoration: BoxDecoration(
                    border: Border(
                      left: BorderSide(
                        color: selected ? colors.accent : Colors.transparent,
                        width: 2,
                      ),
                    ),
                  ),
                  child: Row(
                    children: [
                      ProtoIcon(
                        icon,
                        color: selected ? colors.accent : colors.muted,
                      ),
                      const SizedBox(width: 11),
                      Expanded(
                        child: countBelowLabel && countText != null
                            ? Column(
                                mainAxisSize: MainAxisSize.min,
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [title, countText],
                              )
                            : title,
                      ),
                      if (badge != null) ShellCount(count: badge!),
                      if (!countBelowLabel && countText != null) countText,
                      if (dot)
                        Container(
                          width: 7,
                          height: 7,
                          decoration: BoxDecoration(
                            color: colors.ochre,
                            shape: BoxShape.circle,
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
