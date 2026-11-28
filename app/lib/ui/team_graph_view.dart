import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:markdown/markdown.dart' as md;
import 'package:pi_rpc/pi_rpc.dart';

import '../craft_style.dart';
import '../state/backend.dart' show asJsonMap;
import '../state/super_agent_team.dart';
import '../state/work_models.dart' show jsonRows;
import '../theme.dart';
import 'craft_surface.dart';
import 'details_panel_widgets.dart';
import 'painting_background.dart' show CraftCardEdge;
import 'proto_icon.dart';
import 'shell_widgets.dart'
    show ShellButtonKind, ShellSectionLabel, shellButtonStyle;
import 'team_source_preview.dart';

part 'team_graph_canvas.dart';
part 'team_graph_details.dart';

class TeamGraphView extends StatefulWidget {
  const TeamGraphView({
    super.key,
    required this.model,
    this.taskId,
    this.taskRevision = 0,
    this.onAskRouter,
    this.onSelectNode,
    this.onClearSelection,
    this.visible = true,
    this.autoSelectFirst = true,
    this.dismissibleInspector = false,
    this.modelLabels = const {},
  });

  final SuperAgentTeamController model;
  final String? taskId;
  final int taskRevision;
  final ValueChanged<String>? onAskRouter;
  final ValueChanged<String>? onSelectNode;
  final VoidCallback? onClearSelection;
  final bool visible;
  final bool autoSelectFirst;
  final bool dismissibleInspector;
  final Map<String, String> modelLabels;

  @override
  State<TeamGraphView> createState() => _TeamGraphViewState();
}

class _TeamGraphViewState extends State<TeamGraphView> {
  final _overviewKey = GlobalKey();
  final _detailsKey = GlobalKey();
  final _selectedAnchor = GlobalKey();
  final _overviewScroll = ScrollController();
  final _overviewFocus = FocusNode(skipTraversal: true);
  final _returnFocus = FocusNode();
  String? _selection;
  String? _initialTask;
  bool _showHistory = false;

  @override
  void initState() {
    super.initState();
    _selection = widget.taskId;
  }

  @override
  void didUpdateWidget(covariant TeamGraphView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.model != oldWidget.model) {
      _selection = widget.taskId;
      _initialTask = null;
      _showHistory = false;
    } else if (widget.taskId != oldWidget.taskId ||
        widget.taskRevision != oldWidget.taskRevision) {
      _selection = widget.taskId;
      if (widget.taskId != null) _initialTask = null;
      if (widget.dismissibleInspector) _revealNode(widget.taskId);
    }
  }

  void _revealNode(String? id) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.visible || _selection != id || !_overviewScroll.hasClients) return;
      if (id == null) {
        _overviewScroll.jumpTo(0);
        return;
      }
      final object = _selectedAnchor.currentContext?.findRenderObject();
      if (object != null) {
        _overviewScroll.position.ensureVisible(object, alignment: 0.35);
      }
    });
  }

  void _select(String id, {required bool revealDetails}) {
    setState(() => _selection = id);
    widget.onSelectNode?.call(id);
    if (widget.dismissibleInspector) _revealNode(id);
    if (!revealDetails) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !widget.visible || _selection != id) return;
      final context = _detailsKey.currentContext;
      if (context != null) {
        _returnFocus.requestFocus();
        Scrollable.ensureVisible(context, alignment: 0);
      }
    });
  }

  void _closeInspector() {
    setState(() => _selection = null);
    widget.onClearSelection?.call();
    _overviewFocus.requestFocus();
  }

  @override
  void dispose() {
    _overviewScroll.dispose();
    _overviewFocus.dispose();
    _returnFocus.dispose();
    super.dispose();
  }

  void _returnToOverview() {
    final context = _overviewKey.currentContext;
    if (context == null) return;
    _overviewFocus.requestFocus();
    Scrollable.ensureVisible(context, alignment: 0);
  }

  @override
  Widget build(BuildContext context) => !widget.visible
      ? const SizedBox.shrink()
      : ListenableBuilder(
          listenable: widget.model,
          builder: (context, _) {
            final model = widget.model;
            if (!model.initialized) {
              return Center(
                child: model.error == null
                    ? const CircularProgressIndicator()
                    : _GraphNotice(model.error!, onRetry: model.refresh),
              );
            }

            final graph = _GraphData(model, modelLabels: widget.modelLabels);
            if (widget.autoSelectFirst &&
                !graph.nodes.containsKey(_initialTask)) {
              _initialTask = graph.initialTaskId;
            }
            final selected =
                graph.nodes[_selection ?? widget.taskId] ??
                (widget.autoSelectFirst ? graph.nodes[_initialTask] : null);

            return LayoutBuilder(
              builder: (context, constraints) {
                final scale = MediaQuery.textScalerOf(context).scale(16) / 16;
                const graphMin = 360.0;
                const paneInsets = 48.0;
                final detailMin = 240.0 * math.sqrt(scale).clamp(1.0, 1.35);
                final detailLimit =
                    constraints.maxWidth - graphMin - paneInsets;
                final wide =
                    detailLimit >= detailMin && (!widget.dismissibleInspector || constraints.maxWidth >= 1020 * math.sqrt(scale).clamp(1.0, 1.3));
                void select(String id) => _select(
                  id,
                  revealDetails: !widget.dismissibleInspector && !wide,
                );
                final overview = Focus(
                  key: _overviewKey,
                  focusNode: _overviewFocus,
                  child: _GraphOverview(
                    graph: graph,
                    selected: selected?.id,
                    visible: widget.visible,
                    selectedAnchor: widget.dismissibleInspector ? _selectedAnchor : null,
                    showHistory: _showHistory,
                    onToggleHistory: () =>
                        setState(() => _showHistory = !_showHistory),
                    onSelect: select,
                  ),
                );
                final details = selected == null
                    ? const SizedBox.shrink()
                    : _GraphDetails(
                        graph: graph,
                        selected: selected,
                        onSelect: select,
                        onAskRouter: widget.onAskRouter,
                        onClose: widget.dismissibleInspector
                            ? _closeInspector
                            : null,
                      );

                final Widget content;
                final diagram = ListView(
                  key: const PageStorageKey('team-graph-overview'),
                  controller: _overviewScroll,
                  primary: false,
                  padding: const EdgeInsets.fromLTRB(16, 12, 16, 20),
                  children: [overview],
                );
                final inspector = DecoratedBox(
                  key: const ValueKey('team-inspector'),
                  decoration: BoxDecoration(
                    color: context.colors.sidebar,
                    border: wide
                        ? Border(left: BorderSide(color: context.colors.border))
                        : Border(top: BorderSide(color: context.colors.border)),
                  ),
                  child: ListView(
                    key: PageStorageKey('team-graph-inspector-${selected?.id}'),
                    primary: false,
                    padding: const EdgeInsets.fromLTRB(16, 12, 16, 18),
                    children: [details],
                  ),
                );
                if (selected == null) {
                  content = diagram;
                } else if (wide) {
                  content = Row(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Expanded(child: diagram),
                      SizedBox(
                        width: (constraints.maxWidth * 0.34).clamp(detailMin, math.min(420.0, detailLimit)),
                        child: inspector,
                      ),
                    ],
                  );
                } else if (widget.dismissibleInspector) {
                  // Use a dedicated reading pane. When the bottom chat leaves too little
                  // height for two usable panels, the close action returns to the diagram.
                  content = constraints.maxHeight < 400 * math.sqrt(scale).clamp(1.0, 1.3)
                      ? inspector
                      : Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Expanded(child: diagram),
                            SizedBox(
                              height: math.min(constraints.maxHeight * 0.45, 350 * math.sqrt(scale)),
                              child: inspector,
                            ),
                          ],
                        );
                } else {
                  content = SingleChildScrollView(
                    key: const PageStorageKey('team-graph-narrow'),
                    primary: false,
                    padding: const EdgeInsets.fromLTRB(12, 8, 12, 20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        overview,
                        if (selected != null) ...[
                          const SizedBox(height: 16),
                          Column(
                            key: _detailsKey,
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              Align(
                                alignment: Alignment.centerLeft,
                                child: TextButton.icon(
                                  key: const ValueKey(
                                    'team-graph-back-to-overview',
                                  ),
                                  focusNode: _returnFocus,
                                  onPressed: _returnToOverview,
                                  style: shellButtonStyle(
                                    context,
                                    ShellButtonKind.ghost,
                                    small: true,
                                  ),
                                  icon: const ProtoIcon('up', size: 16),
                                  label: const Text('回到协作图'),
                                ),
                              ),
                              details,
                            ],
                          ),
                        ],
                      ],
                    ),
                  );
                }

                return Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (model.error case final error?)
                      _GraphNotice(error, onRetry: model.refresh)
                    else if (!model.connected)
                      const _GraphNotice('连接中断，显示上次收到的记录')
                    else if (!model.available)
                      _GraphNotice(
                        _text(model.availability['reason']) ?? '团队暂时无法执行任务',
                      ),
                    Expanded(child: content),
                  ],
                );
              },
            );
          },
        );
}

enum _NodeKind { router, watchdog, task, attempt, workspace, source, artifact }

typedef _Node = ({
  String id,
  _NodeKind kind,
  String title,
  String? caption,
  String? taskId,
  Json data,
});

class _GraphData {
  _GraphData(this.model, {this.modelLabels = const {}}) {
    nodes['router'] = (
      id: 'router',
      kind: _NodeKind.router,
      title: '总协调',
      caption: null,
      taskId: null,
      data: const {},
    );
    nodes['watchdog'] = (
      id: 'watchdog',
      kind: _NodeKind.watchdog,
      title: '巡检',
      caption: null,
      taskId: null,
      data: const {},
    );
    final taskOrdinals = teamTaskOrdinals(model.tasks);
    for (final task in model.tasks) {
      final id = _text(task['id']);
      if (id == null) continue;
      tasks[id] = task;
      nodes[id] = (
        id: id,
        kind: _NodeKind.task,
        title: teamTaskLabel(task, taskOrdinals[id]),
        caption: _status(task['status']),
        taskId: id,
        data: task,
      );
    }
    final orderedAttempts = [...model.attempts]..sort(_attemptOrder);
    for (final attempt in orderedAttempts) {
      final id = _text(attempt['id']);
      final taskId = _text(attempt['taskId']);
      if (id == null || taskId == null) continue;
      final group = attempts.putIfAbsent(taskId, () => []);
      group.add(attempt);
      final title = nodes[taskId]?.title ?? '执行者';
      nodes[id] = (
        id: id,
        kind: _NodeKind.attempt,
        title: '$title · 第 ${group.length} 次',
        caption: _attemptStatus(attempt),
        taskId: taskId,
        data: attempt,
      );
      if (_text(attempt['workspace']) case final workspace?) {
        nodes[workspace] = (
          id: workspace,
          kind: _NodeKind.workspace,
          title: '工作区',
          caption: '$title · 第 ${group.length} 次',
          taskId: taskId,
          data: attempt,
        );
      }
    }
    final sourceOrdinals = teamSourceOrdinals(model.sources);
    for (final source in model.sources) {
      final id = _text(source['id']);
      if (id == null) continue;
      nodes[id] = (
        id: id,
        kind: _NodeKind.source,
        title: teamSourceLabel(_text(source['name']) ?? id, sourceOrdinals[id]),
        caption: source['kind'] == 'image' ? '图片资料' : '来源文件',
        taskId: null,
        data: source,
      );
    }
    for (final artifact in model.artifacts) {
      final id = _text(artifact['id']);
      if (id == null) continue;
      nodes[id] = (
        id: id,
        kind: _NodeKind.artifact,
        title: _text(artifact['name']) ?? id,
        caption: '成果 · 版本 ${_int(artifact['version'], 1)}',
        taskId: _text(artifact['taskId']),
        data: artifact,
      );
    }
    for (final message in model.messages) {
      final role = message['role'];
      if ((role != 'worker' && role != 'watchdog') ||
          (_text(message['text']) == null && message['state'] != 'failed')) {
        continue;
      }
      if (_text(message['taskId']) case final taskId?) {
        taskMessages.putIfAbsent(taskId, () => []).add(message);
      }
    }
  }

  final SuperAgentTeamController model;
  final Map<String, String> modelLabels;
  final nodes = <String, _Node>{};
  final tasks = <String, Json>{};
  final attempts = <String, List<Json>>{};
  final taskMessages = <String, List<Json>>{};

  late final orderedTaskIds = [
    for (var priority = 0; priority <= 2; priority++)
      for (final entry in tasks.entries)
        if (_taskDisplayPriority(entry.value) == priority) entry.key,
  ];

  late final currentTaskIds = {
    for (final id in orderedTaskIds)
      if (_taskDisplayPriority(tasks[id]!) < 2) ...[id, ?parentOf(id)],
  };

  late final historyTaskIds = tasks.keys.toSet().difference(currentTaskIds);

  String? get initialTaskId =>
      tasks.entries
          .where((entry) => _taskDisplayPriority(entry.value) < 2)
          .firstOrNull
          ?.key ??
      tasks.keys.firstOrNull;

  String? parentOf(String id) {
    final parentId = _text(tasks[id]?['parentTaskId']);
    return parentId != id && tasks.containsKey(parentId) ? parentId : null;
  }

  String? friendlyModel(String? raw) => _friendlyModelName(raw, modelLabels);
}

int _taskDisplayPriority(Json task) => switch (task['status']) {
  'running' || 'queued' || 'pausing' => 0,
  'completed' || 'cancelled' => 2,
  _ => 1,
};

String? _friendlyModelName(String? raw, Map<String, String> labels) {
  if (raw == null || raw.trim().isEmpty || raw == 'pending') return null;
  if (labels[raw] case final label? when label.trim().isNotEmpty) return label;
  final slash = raw.indexOf('/');
  return slash >= 0 && slash + 1 < raw.length ? raw.substring(slash + 1) : raw;
}

String? _text(Object? value) =>
    value is String && value.trim().isNotEmpty ? value : null;

int _int(Object? value, [int fallback = 0]) => value is int ? value : fallback;

Iterable<String> _strings(Object? value) =>
    value is List ? value.whereType<String>() : const [];

String _status(Object? value) => switch (value) {
  'queued' => '等待开工',
  'running' => '工作中',
  'pausing' => '正在暂停',
  'paused' => '已暂停',
  'needs_recovery' => '待核实',
  'completed' => '已完成',
  'failed' => '失败',
  'cancelled' => '已取消',
  'interrupted' => '已中断',
  _ => '状态未知',
};

String _phase(Object? value) => switch (value) {
  'starting' => '正在开工',
  'model' => '思考中',
  'tool' => '调用工具',
  'approval' => '等待批准',
  'idle' => '等待下一步',
  _ => '工作中',
};

String _attemptStatus(Json attempt) => attempt['status'] == 'running'
    ? _phase(attempt['phase'])
    : _status(attempt['status']);

String _taskTitle(Json task) => _text(task['title']) ?? '未命名任务';

String _attemptTitle(int ordinal) => '执行者 · 第 $ordinal 次';

int _attemptOrder(Json a, Json b) {
  final time = _int(a['startedAt']).compareTo(_int(b['startedAt']));
  if (time != 0) return time;
  final generation = _int(a['generation']).compareTo(_int(b['generation']));
  if (generation != 0) return generation;
  return (_text(a['id']) ?? '').compareTo(_text(b['id']) ?? '');
}

int _messageOrder(Json a, Json b) =>
    _int(a['createdSeq']).compareTo(_int(b['createdSeq']));

({String short, String exact})? _stamp(Object? millis) {
  if (millis is! int) return null;
  final instant = DateTime.fromMillisecondsSinceEpoch(millis);
  final now = DateTime.now();
  final hour = instant.hour.toString().padLeft(2, '0');
  final minute = instant.minute.toString().padLeft(2, '0');
  final day = '${instant.month}月${instant.day}日';
  final date = instant.year == now.year ? day : '${instant.year}年$day';
  final time = '$hour:$minute';
  final second = instant.second.toString().padLeft(2, '0');
  final fraction = instant.millisecond == 0
      ? ''
      : '.${instant.millisecond.toString().padLeft(3, '0')}';
  return (
    short: DateUtils.isSameDay(instant, now) ? time : '$date $time',
    exact: '${instant.year}年$day $time:$second$fraction',
  );
}

String? _edgeLabel(Object? kind) => switch (kind) {
  'assigned' => '派工',
  'delegated' => '转派',
  'depends_on' => '依赖',
  'workspace' => '分配工作区',
  'provided' => '提供资料',
  'produced' => '产出成果',
  'consumes' => '实际使用',
  'inspected' => '巡检',
  _ => null,
};

String _nodeIcon(_NodeKind kind) => switch (kind) {
  _NodeKind.router => 'hub',
  _NodeKind.watchdog => 'eye',
  _NodeKind.task => 'file',
  _NodeKind.attempt => 'user',
  _NodeKind.workspace => 'folder',
  _NodeKind.source => 'attach',
  _NodeKind.artifact => 'file',
};

Color _statusColor(BuildContext context, Object? status) => switch (status) {
  'running' || 'completed' => context.colors.success,
  'pausing' || 'paused' || 'needs_recovery' => context.colors.warning,
  'failed' || 'interrupted' => context.colors.danger,
  _ => context.colors.ink2,
};

class _GraphNotice extends StatelessWidget {
  const _GraphNotice(this.message, {this.onRetry});

  final String message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
      child: Wrap(
        spacing: 8,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(message, style: context.text.bodySmall),
          if (onRetry != null)
            TextButton(onPressed: onRetry, child: const Text('重试')),
        ],
      ),
    ),
  );
}

class _GraphAction extends StatelessWidget {
  const _GraphAction({
    super.key,
    required this.icon,
    required this.label,
    required this.onPressed,
  });

  final String icon, label;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) => TextButton.icon(
    onPressed: onPressed,
    style: shellButtonStyle(context, ShellButtonKind.ghost, small: true),
    icon: ProtoIcon(icon, size: 15),
    label: Text(label),
  );
}

class _GraphDisclosure extends StatelessWidget {
  const _GraphDisclosure({
    required this.storageKey,
    required this.icon,
    required this.label,
    required this.child,
  });

  final String storageKey, icon, label;
  final Widget child;

  @override
  Widget build(BuildContext context) => ExpansionTile(
    key: PageStorageKey(storageKey),
    tilePadding: const EdgeInsets.symmetric(horizontal: 8),
    childrenPadding: const EdgeInsets.fromLTRB(8, 0, 8, 8),
    shape: const Border(),
    collapsedShape: const Border(),
    leading: ProtoIcon(icon, size: 15, color: context.colors.ink2),
    title: Text(label, style: context.text.bodyMedium),
    children: [child],
  );
}
