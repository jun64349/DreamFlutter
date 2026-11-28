import 'package:flutter/foundation.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'backend.dart';

class DesktopModule {
  const DesktopModule(this.id, this.view, this.settings);

  static DesktopModule? fromJson(Object? value) {
    if (value is! Map) return null;
    final id = value['id'];
    final view = value['view'];
    if (id is! String || id.isEmpty || view is! String || view.isEmpty) return null;
    final settings = value['settings'];
    return DesktopModule(id, view, settings is String && settings.isNotEmpty ? settings : null);
  }

  final String id, view;
  final String? settings;
}

class DesktopPlugin {
  DesktopPlugin.fromJson(Json row)
    : id = row['id'] as String,
      title = row['title'] as String,
      description = row['description'] as String,
      version = row['version'] as String,
      system = row['kind'] == 'system',
      installed = row['installed'] == true,
      enabled = row['enabled'] == true,
      active = row['active'] == true,
      restartRequired = row['restartRequired'] == true,
      conversation = DesktopConversation.fromJson(row['conversation']),
      dataInterfaces = asJsonMap(row['dataInterfaces']),
      curated = DesktopCuratedResource.fromJson(row['curated']),
      module = DesktopModule.fromJson(row['module']);

  final String id, title, description, version;
  final bool system, installed, enabled, active, restartRequired;
  final DesktopModule? module;
  final DesktopCuratedResource? curated;
  final DesktopConversation? conversation;
  final Json dataInterfaces;
}

class DesktopConversation {
  const DesktopConversation(this.requiresMemory, this.memoryAvailable, this.rejectedRuntime);
  final bool requiresMemory, memoryAvailable;
  final String? rejectedRuntime;

  static DesktopConversation? fromJson(Object? value) {
    if (value is! Map || value['version'] != 1) return null;
    final rejected = value['rejectedRuntime'];
    final reason = rejected is Map && rejected['reason'] is String
        ? '${rejected['id']} ${rejected['version']} 更新未生效：${rejected['reason']}' : null;
    return DesktopConversation(value['memory'] == 'required', value['memoryAvailable'] == true, reason);
  }
}

class DesktopCuratedResource {
  const DesktopCuratedResource({
    this.availableVersion,
    this.installedVersion,
    required this.updateAvailable,
  });

  static DesktopCuratedResource? fromJson(Object? value) {
    if (value is! Map) return null;
    return DesktopCuratedResource(
      availableVersion: value['availableVersion'] as String?,
      installedVersion: value['installedVersion'] as String?,
      updateAvailable: value['updateAvailable'] == true,
    );
  }

  final String? availableVersion, installedVersion;
  final bool updateAvailable;
}

class DesktopPlugins extends ChangeNotifier {
  DesktopPlugins(this._backend, {Set<String> registeredModuleViews = const {}})
    : _registeredModuleViews = Set.unmodifiable(registeredModuleViews);
  final AgentBackend _backend;
  final Set<String> _registeredModuleViews;
  List<DesktopPlugin> entries = const [];
  Object? loadError;
  bool loaded = false;
  // Retain the last confirmed permissions while a connection is being restored.
  Set<String> _availableBuiltins = {'workbench', 'butterfly'};
  bool builtinAvailable(String id) => _availableBuiltins.contains(id);
  bool _disposed = false;
  int _generation = 0;

  bool active(String id, {bool fallback = false}) =>
      entries.where((entry) => entry.id == id).firstOrNull?.active ?? fallback;

  Iterable<DesktopPlugin> get _activeCatalogModules => loaded
      ? entries.where((entry) => !entry.system && entry.active && entry.module != null)
      : const [];

  Iterable<DesktopPlugin> get activeModules =>
      _activeCatalogModules.where((entry) => _registeredModuleViews.contains(entry.module!.view));

  Iterable<DesktopPlugin> get activeModuleSettings =>
      _activeCatalogModules.where((entry) => entry.module!.settings != null);

  DesktopPlugin? module(String? id) =>
      id == null ? null : activeModules.where((entry) => entry.module!.id == id).firstOrNull;

  bool canLink(String source, String target, String schema) {
    bool has(String id, String direction) {
      final data = module(id)?.dataInterfaces;
      return data?['version'] == 1 && data?[direction] is List && (data![direction] as List).contains(schema);
    }
    return has(source, 'exports') && has(target, 'imports');
  }

  void clearConnection() {
    if (_disposed) return;
    _generation++;
    final changed = loaded || entries.isNotEmpty || loadError != null;
    entries = const [];
    loaded = false;
    loadError = null;
    if (changed) notifyListeners();
  }

  Future<void> refresh({bool reconnect = false}) async {
    if (_disposed) return;
    if (reconnect) clearConnection();
    final generation = ++_generation;
    try {
      final response = asJsonMap(await _backend.call('plugins.list'));
      final rows = response['plugins'];
      if (rows is! List) throw const FormatException('后台未提供插件目录');
      final next = rows
          .map((row) => DesktopPlugin.fromJson(asJsonMap(row)))
          .toList();
      if (_disposed || generation != _generation) return;
      entries = next;
      _availableBuiltins = response['builtinLifecycleVersion'] == 1
          ? {for (final entry in next)
              if (entry.system && entry.active &&
                  (entry.id == 'workbench' || entry.id == 'butterfly')) entry.id}
          : {'workbench', 'butterfly'};
      loaded = true;
      loadError = null;
    } catch (error) {
      if (_disposed || generation != _generation) return;
      loaded = false;
      loadError = error;
    }
    notifyListeners();
  }

  Future<void> change(DesktopPlugin plugin, String action) async {
    await _backend.call('plugins.$action', {'id': plugin.id});
    if (!_disposed) await refresh();
  }

  Future<String?> sync({String? directory}) async {
    final result = asJsonMap(await _backend.call(
      'plugins.sync', {'directory': ?directory},
    ));
    if (!_disposed) await refresh();
    return result['availableVersion'] as String?;
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}
