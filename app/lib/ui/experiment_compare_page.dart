import 'dart:async';

import 'package:flutter/material.dart';
import 'package:pi_rpc/pi_rpc.dart' show Json;

import '../state/agent_controller.dart' show SessionRuntime;
import '../state/backend.dart';
import '../state/desktop_plugins.dart';
import 'agent_scope.dart';
import 'desktop_module_sidebar.dart';
import 'settings_layout.dart';
import 'shell_widgets.dart';

const _compareDestination = 'compare';
const _recordsDestination = 'records';

class ExperimentComparePage extends StatefulWidget {
  const ExperimentComparePage({super.key});

  static Widget buildSidebar(BuildContext context) => const DesktopModuleSidebar(children: [
    DesktopModuleSidebarItem(
      destination: _compareDestination, icon: 'plus', label: '新对照', isDefault: true,
    ),
    DesktopModuleSidebarItem(destination: _recordsDestination, icon: 'arch', label: '对照记录'),
  ]);

  @override
  State<ExperimentComparePage> createState() => _ExperimentComparePageState();
}

class _ExperimentComparePageState extends State<ExperimentComparePage>
    with DesktopModuleSectionScroll<ExperimentComparePage> {
  final _title = TextEditingController();
  final _baseline = TextEditingController();
  final _candidate = TextEditingController();
  final _compareAnchor = GlobalKey();
  final _recordsAnchor = GlobalKey();
  late final _backend = AgentScope.read(context).backend;
  StreamSubscription<Json>? _events;
  List<Json> _presets = [], _records = [];
  String? _metric, _error;
  bool _saving = false, _loaded = false;
  int _read = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_events != null) return;
    _events = _backend.events
        .where(
          (event) =>
              event['event'] == 'modules.changed' &&
              event['id'] == 'experiment-compare',
        )
        .listen((_) => unawaited(_refresh()));
    unawaited(_refresh());
  }

  @override
  void dispose() {
    _events?.cancel();
    _title.dispose();
    _baseline.dispose();
    _candidate.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    final read = ++_read;
    try {
      final result = asJsonMap(
        await _backend.call('modules.state', {'id': 'experiment-compare'}),
      );
      final presets = (result['presets'] as List).map(asJsonMap).toList();
      final records = (result['records'] as List).map(asJsonMap).toList();
      if (!mounted || read != _read) return;
      setState(() {
        _presets = presets;
        _records = records;
        if (!presets.any((p) => p['id'] == _metric)) {
          _metric = presets.first['id'] as String;
        }
        _loaded = true;
        _error = null;
      });
    } catch (e) {
      if (mounted && read == _read) {
        setState(() => _error = SessionRuntime.describeError(e));
      }
    }
  }

  List<double> _numbers(String value) {
    final parts = value.trim().split(RegExp(r'[\s,，、;；]+'));
    final values = parts.map(double.tryParse).toList();
    if (values.length > 500 ||
        values.any((n) => n == null || !n.isFinite || n < 0 || n > 1e15)) {
      throw const FormatException('每组请输入 1 到 500 个非负数，用空格、逗号或换行隔开。');
    }
    return values.cast<double>();
  }

  Future<void> _act(String action, [String? recordId]) async {
    if (_saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final params = <String, dynamic>{
        'action': action,
        'id': 'experiment-compare',
      };
      if (recordId != null) {
        params['recordId'] = recordId;
      } else {
        params.addAll({
          'metric': _metric,
          'title': _title.text.trim(),
          'baseline': _numbers(_baseline.text),
          'candidate': _numbers(_candidate.text),
        });
      }
      await _backend.call('modules.action', params);
      if (!mounted) return;
      if (recordId == null) {
        _title.clear();
        _baseline.clear();
        _candidate.clear();
      }
      await _refresh();
    } catch (e) {
      if (mounted) {
        setState(
          () => _error = e is FormatException
              ? e.message
              : SessionRuntime.describeError(e),
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _remove(Json row) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: const Text('移除这次对照？'),
        content: Text(row['title'] as String),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialog, false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(dialog, true),
            child: const Text('移除'),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) await _act('remove', row['id'] as String);
  }

  String _number(num n) {
    if (n != 0 && (n.abs() < .001 || n.abs() >= 1e12)) {
      return n.toStringAsExponential(3);
    }
    return n.toStringAsFixed(3).replaceFirst(RegExp(r'\.?0+$'), '');
  }

  Widget _record(Json row) {
    final metric = asJsonMap(row['metric']);
    final unit = metric['unit'];
    final before = _number(row['before'] as num),
        after = _number(row['after'] as num);
    final change = row['percent'] as num?;
    final outcome = switch (row['outcome']) {
      'same' => '均值持平',
      'improved' => '均值改善',
      _ => '均值变差',
    };
    return ExpansionTile(
      key: ValueKey(row['id'] as String),
      title: Text(row['title'] as String),
      subtitle: Text('$outcome · $before → $after $unit'),
      expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
      childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
      children: [
        Text(
          '${metric['label']} · 差值 ${_number(row['difference'] as num)} $unit',
        ),
        Text(change == null ? '相对变化无法计算' : '相对变化 ${_number(change)}%'),
        SelectableText('基线组（$unit）　${(row['baseline'] as List).join('，')}'),
        SelectableText('试验组（$unit）　${(row['candidate'] as List).join('，')}'),
        Align(
          alignment: Alignment.centerRight,
          child: TextButton(
            onPressed: _saving ? null : () => _remove(row),
            child: const Text('移除记录'),
          ),
        ),
      ],
    );
  }

  Widget _form() => CardSurface(
      child: Padding(
        padding: const EdgeInsets.all(18),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            TextField(
              key: const ValueKey('experiment-title'),
              controller: _title,
              maxLength: 120,
              enabled: !_saving,
              decoration: const InputDecoration(labelText: '实验名称'),
            ),
            Wrap(
              spacing: 8,
              runSpacing: 6,
              children: [
                for (final p in _presets)
                  ChoiceChip(
                    label: Text('${p['label']}（${p['unit']}）'),
                    selected: _metric == p['id'],
                    onSelected: _saving
                        ? null
                        : (_) =>
                              setState(() => _metric = p['id'] as String),
                  ),
              ],
            ),
            const SizedBox(height: 12),
            for (final (label, key, controller) in [
              ('基线组', 'baseline', _baseline),
              ('试验组', 'candidate', _candidate),
            ]) ...[
              TextField(
                key: ValueKey('experiment-$key'),
                controller: controller,
                enabled: !_saving,
                minLines: 1,
                maxLines: 4,
                decoration: InputDecoration(
                  labelText: '$label测量值',
                  hintText: '用空格、逗号或换行分隔',
                ),
              ),
              const SizedBox(height: 10),
            ],
            Align(
              alignment: Alignment.centerLeft,
              child: ShellButton(
                '比较并保存',
                key: const ValueKey('experiment-compare-submit'),
                kind: ShellButtonKind.primary,
                onPressed: _saving ? null : () => _act('compare'),
              ),
            ),
          ],
        ),
      ),
    );

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final destination = AgentScope.of(context).desktopModuleDestination;
    final showRecords = destination == _recordsDestination;
    if (_loaded) {
      revealModuleSection(DesktopModuleView.experimentCompare, showRecords ? _recordsAnchor :
          destination == _compareDestination ? _compareAnchor : null);
    }
    return CustomScrollView(slivers: [
      SliverPadding(
        padding: const EdgeInsets.fromLTRB(24, 24, 24, 0),
        sliver: SliverToBoxAdapter(child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text('实验对照', style: theme.textTheme.headlineMedium),
            const SizedBox(height: 16),
            if (_error case final message?)
              Semantics(
                liveRegion: true,
                child: Text(message, style: TextStyle(color: theme.colorScheme.error)),
              ),
            if (!_loaded && _error == null) const LinearProgressIndicator(),
            if (!_loaded && _error != null)
              Align(
                alignment: Alignment.centerLeft,
                child: ShellButton('重试', onPressed: _refresh),
              ),
            if (_loaded) ...[
              SizedBox(key: _compareAnchor),
              _form(),
              if (showRecords || _records.isNotEmpty) ...[
                const SizedBox(height: 20),
                SizedBox(key: _recordsAnchor),
                Semantics(
                  header: true,
                  child: Text('对照记录', key: const ValueKey('experiment-records-section'), style: theme.textTheme.titleMedium),
                ),
                const SizedBox(height: 8),
                if (_records.isEmpty) const Text('暂无对照记录'),
              ],
            ],
          ],
        )),
      ),
      SliverPadding(
        padding: const EdgeInsets.fromLTRB(24, 0, 24, 24),
        sliver: SliverList.builder(
          itemCount: _records.length,
          itemBuilder: (_, index) => _record(_records[index]),
          findChildIndexCallback: (key) {
            if (key is! ValueKey<String>) return null;
            final index = _records.indexWhere((row) => row['id'] == key.value);
            return index == -1 ? null : index;
          },
        ),
      ),
    ]);
  }
}
