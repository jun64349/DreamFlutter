import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';

import '../state/agent_controller.dart';
import '../state/desktop_plugins.dart';
import '../theme.dart';
import 'agent_scope.dart';
import 'butterfly_recovery.dart';
import 'settings_controls.dart';
import 'shell_widgets.dart';

class DesktopPluginsPanel extends StatefulWidget {
  const DesktopPluginsPanel({super.key});

  @override
  State<DesktopPluginsPanel> createState() => _DesktopPluginsPanelState();
}

class _DesktopPluginsPanelState extends State<DesktopPluginsPanel> {
  static const _syncId = 'curated-catalog-sync';
  String? _workingId;
  String? _error;
  String? _syncStatus;

  Future<void> _run(String id, Future<void> Function() action) async {
    if (_workingId != null) return;
    setState(() {
      _workingId = id;
      _error = null;
    });
    try {
      await action();
    } catch (error) {
      if (mounted) setState(() => _error = SessionRuntime.describeError(error));
    } finally {
      if (mounted) setState(() => _workingId = null);
    }
  }

  Future<void> _sync(DesktopPlugins plugins, {bool local = false}) =>
      _run(_syncId, () async {
        final directory = local
            ? await getDirectoryPath(confirmButtonText: '使用此发行目录')
            : null;
        if (!mounted || (local && directory == null)) return;
        setState(() => _syncStatus = null);
        final available = await plugins.sync(directory: directory);
        if (mounted) {
          setState(() => _syncStatus = available == null ? '暂无可下载的模块' : '目录已同步');
        }
      });

  Widget _progress(String label) => SizedBox.square(
    dimension: 20,
    child: CircularProgressIndicator(strokeWidth: 2, semanticsLabel: label),
  );

  Widget _catalog(DesktopPlugins plugins) {
    final canSync = _workingId == null && plugins.loaded;
    return SettingRow(
      '实测目录',
      key: const ValueKey(_syncId),
      desc: _syncStatus,
      child: Wrap(
        spacing: 6,
        runSpacing: 4,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          if (_workingId == _syncId) _progress('正在同步模块目录'),
          ShellButton('同步目录', small: true, onPressed: canSync ? () => _sync(plugins) : null),
          ShellButton('本地发行目录', small: true, onPressed: canSync ? () => _sync(plugins, local: true) : null),
        ],
      ),
    );
  }

  Widget _row(DesktopPlugins plugins, DesktopPlugin plugin) {
    final curated = plugin.curated;
    final status = curated != null
        ? [
            if (curated.installedVersion case final version?) '资源 v$version',
            if (plugin.restartRequired) '重启梦蝶后更新'
            else if (curated.updateAvailable && plugin.installed)
              '可更新到 v${curated.availableVersion}'
            else if (!plugin.installed && curated.availableVersion == null) '同步目录后可下载'
            else if (!plugin.installed) '可下载 v${curated.availableVersion}',
          ].join(' · ')
        : plugin.restartRequired
        ? (plugin.enabled ? '重启梦蝶后启用' : '重启梦蝶后停用')
        : plugin.system
        ? '内置'
        : 'v${plugin.version}';
    Widget button(String text, String action) => ShellButton(
      text,
      small: true,
      onPressed: _workingId == null && plugins.loaded
          ? () => _run(plugin.id, () => plugins.change(plugin, action))
          : null,
    );
    return SettingRow(
      plugin.title,
      key: ValueKey('plugin-${plugin.id}'),
      desc: [
        plugin.description,
        status,
        ?plugin.conversation?.rejectedRuntime,
      ].where((value) => value.isNotEmpty).join(' · '),
      child: Wrap(
        spacing: 6,
        runSpacing: 4,
        children: [
          if (_workingId == plugin.id)
            _progress('正在处理${plugin.title}')
          else ...[
            if (!plugin.installed) ...[
              if (curated == null) button('安装', 'install')
              else if (curated.availableVersion != null) button('下载并安装', 'install'),
            ] else ...[
              if (curated?.updateAvailable == true) button('下载更新', 'install')
              else if (curated?.availableVersion != null && plugin.enabled && !plugin.active)
                button('重新安装', 'install'),
              button(
                plugin.enabled ? '停用' : '启用',
                plugin.enabled ? 'disable' : 'enable',
              ),
              if (!plugin.system) button('卸载', 'remove'),
            ],
          ],
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final plugins = AgentScope.read(context).desktopPlugins;
    return ListenableBuilder(
      listenable: plugins,
      builder: (context, _) {
        final error =
            _error ??
            (plugins.loadError == null
                ? null
                : SessionRuntime.describeError(plugins.loadError!));
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (!plugins.loaded && error == null)
              const LinearProgressIndicator(),
            if (plugins.entries.any((plugin) => plugin.curated != null)) _catalog(plugins),
            for (final plugin in plugins.entries) ...[
              _row(plugins, plugin),
              if (plugin.id == 'butterfly' && plugin.active)
                ButterflyRecovery(backend: AgentScope.read(context).backend),
            ],
            if (plugins.loaded && plugins.entries.every((plugin) => plugin.system))
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 12),
                child: Text('暂无可安装模块', style: context.text.bodySmall?.copyWith(color: context.colors.muted)),
              ),
            if (error != null)
              Row(
                children: [
                  Expanded(
                    child: Text(
                      error,
                      style: TextStyle(color: context.colors.danger),
                    ),
                  ),
                  ShellButton(
                    '重新读取',
                    small: true,
                    onPressed: () {
                      setState(() => _error = null);
                      plugins.refresh();
                    },
                  ),
                ],
              ),
          ],
        );
      },
    );
  }
}
