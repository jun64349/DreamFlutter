import 'package:flutter/widgets.dart';

// The keys match the module.view and module.settings identifiers from Core.
// Native modules register their own pages, sidebar builders and settings here.
const desktopModuleViews = <String, ({String icon, Widget page, WidgetBuilder? sidebarBuilder})>{};
const desktopModuleSettingsViews = <String, ({String words, Widget page})>{};
