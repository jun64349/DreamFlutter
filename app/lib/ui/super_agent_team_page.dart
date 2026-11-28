import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderAbstractViewport;
import 'package:pi_rpc/pi_rpc.dart';

import '../state/backend.dart' show AgentBackend, asJsonMap;
import '../state/preferences.dart';
import '../state/super_agent_team.dart';
import '../state/work_models.dart' show jsonRows;
import '../theme.dart';
import 'agent_scope.dart';
import 'shell_widgets.dart' show ShellSectionLabel;
import 'sidebar_nav_row.dart';
import 'team_chat.dart';
import 'team_graph_view.dart';
import 'team_source_preview.dart' show teamSourceLabel, teamSourceOrdinals;
import 'window_frame.dart' show ResizeHandle;

const _teamId = 'super-agent-team';
const _effortLabels = {
  'minimal': '极低',
  'low': '低',
  'medium': '中',
  'high': '高',
  'xhigh': '很高',
  'max': '最高',
};

String _shortModelLabel(String? id, Map<String, String> labels) {
  if (id == null || id.trim().isEmpty) return '';
  if (labels[id] case final label? when label.trim().isNotEmpty) return label;
  final slash = id.indexOf('/');
  return slash >= 0 && slash + 1 < id.length ? id.substring(slash + 1) : id;
}

Widget buildTeamSidebar(BuildContext context) {
  final agent = AgentScope.of(context);
  return _TeamSidebar(
    team: SuperAgentTeamController.forBackend(agent.backend),
    onNavigate: () => agent.openDesktopModule(_teamId, destination: 'graph'),
  );
}

class _TeamSidebar extends StatefulWidget {
  const _TeamSidebar({required this.team, required this.onNavigate});

  final SuperAgentTeamController team;
  final VoidCallback onNavigate;

  @override
  State<_TeamSidebar> createState() => _TeamSidebarState();
}

class _TeamSidebarState extends State<_TeamSidebar> {
  BuildContext? _focusedRowContext;
  String? _lastFocusedRow;
  int? _lastFocusRevision;

  void _select(String? id) {
    widget.team.focusNode(id);
    widget.onNavigate();
  }

  void _revealFocusedRow() {
    final context = _focusedRowContext;
    if (context == null || !context.mounted) return;
    final row = context.findRenderObject();
    if (row == null || !row.attached) return;
    final viewport = RenderAbstractViewport.maybeOf(row);
    final position = Scrollable.maybeOf(context)?.position;
    if (viewport == null ||
        position == null ||
        !position.hasContentDimensions) {
      return;
    }
    if (viewport.getOffsetToReveal(row, 0).offset < position.pixels) {
      position.ensureVisible(row);
    } else if (viewport.getOffsetToReveal(row, 1).offset > position.pixels) {
      position.ensureVisible(row, alignment: 1);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.team,
    builder: (context, _) {
      final team = widget.team;
      final focused = team.focusedNode.value;
      final attempts = team.attempts;
      // The relationship view also opens attempts and their workspaces. Their
      // directory entry is the task they belong to.
      final attempt = focused == null
          ? null
          : attempts
                .where(
                  (row) => row['id'] == focused || row['workspace'] == focused,
                )
                .firstOrNull;
      final directoryFocus = focused == null
          ? null
          : (attempt?['taskId'] as String?) ?? focused;
      if (directoryFocus != _lastFocusedRow ||
          team.focusRevision != _lastFocusRevision) {
        _lastFocusedRow = directoryFocus;
        _lastFocusRevision = team.focusRevision;
        _focusedRowContext = null;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _revealFocusedRow();
        });
      }

      final tasks = team.tasks;
      final taskList = _TeamTaskDirectory(tasks, selected: directoryFocus);
      final taskOrdinals = teamTaskOrdinals(tasks);
      final runningByTask = <String, List<Json>>{};
      for (final attempt in attempts) {
        if (attempt case {'taskId': final String id, 'status': 'running'}) {
          (runningByTask[id] ??= []).add(attempt);
        }
      }
      final artifacts = _recentDirectoryFiles(team.artifacts, directoryFocus);
      final sources = _recentDirectoryFiles(team.sources, directoryFocus);
      final sourceOrdinals = teamSourceOrdinals(team.sources);

      Widget entry(
        String id,
        String type,
        String icon,
        String label, {
        String? status,
        String? parentLabel,
        int depth = 0,
        bool attention = false,
      }) {
        final selected = directoryFocus == id;
        Widget navRow({bool countBelowLabel = false}) => SidebarNavRow(
          key: ValueKey('team-sidebar-$type-$id'),
          icon: icon,
          label: label,
          count: status,
          countBelowLabel: countBelowLabel,
          selected: selected,
          dot: attention,
          onTap: () => _select(id),
        );
        Widget item = type != 'task'
            ? navRow()
            : LayoutBuilder(
                builder: (context, constraints) {
                  final scale =
                      MediaQuery.textScalerOf(context).scale(13.5) / 13.5;
                  return navRow(
                    countBelowLabel: constraints.maxWidth < 208 * scale,
                  );
                },
              );
        if (parentLabel != null) {
          item = Semantics(hint: '$parentLabel 的子任务', child: item);
        }
        if (depth > 0) {
          item = Padding(
            padding: EdgeInsetsDirectional.only(
              start: 12.0 * math.min(2, depth),
            ),
            child: item,
          );
        }
        return Builder(
          key: ValueKey('team-sidebar-directory-$type-$id'),
          builder: (context) {
            if (selected) _focusedRowContext = context;
            return item;
          },
        );
      }

      Widget taskRow(_DirectoryTask row) {
        final parent = taskList.tasks[row.parentId];
        final attempt = teamActiveTaskAttempt(
          row.task,
          runningByTask[row.id] ?? const [],
        );
        return entry(
          row.id,
          'task',
          parent == null ? 'user' : 'branch',
          teamTaskLabel(row.task, taskOrdinals[row.id]),
          status: teamTaskActivityLabel(row.task['status'], attempt),
          depth: row.depth,
          parentLabel: parent == null
              ? null
              : teamTaskLabel(parent, taskOrdinals[row.parentId]),
          attention:
              row.task['status'] == 'needs_recovery' ||
              row.task['status'] == 'failed',
        );
      }

      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SidebarNavRow(
            key: const ValueKey('desktop-module-destination-$_teamId-graph'),
            icon: 'hub',
            label: '办公沙盘',
            selected: focused == null,
            onTap: () => _select(null),
          ),
          Expanded(
            child: SingleChildScrollView(
              key: const PageStorageKey('team-sidebar-directory'),
              primary: false,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (taskList.current.isNotEmpty) ...[
                    const _TeamDirectoryHeading('工位'),
                    for (final row in taskList.current) taskRow(row),
                  ],
                  if (taskList.recent.isNotEmpty) ...[
                    const _TeamDirectoryHeading('近期结束'),
                    for (final row in taskList.recent) taskRow(row),
                  ],
                  if (taskList.olderSelection.isNotEmpty) ...[
                    const _TeamDirectoryHeading('更早记录'),
                    for (final row in taskList.olderSelection) taskRow(row),
                  ],
                  if (artifacts.isNotEmpty) ...[
                    const _TeamDirectoryHeading('成果'),
                    for (final (id, artifact) in artifacts)
                      entry(
                        id,
                        'artifact',
                        'file',
                        (artifact['name'] as String?) ?? '交付成果',
                        status: 'v${artifact['version'] ?? 1}',
                      ),
                  ],
                  if (sources.isNotEmpty) ...[
                    const _TeamDirectoryHeading('资料'),
                    for (final (id, source) in sources)
                      entry(
                        id,
                        'source',
                        'attach',
                        teamSourceLabel(
                          (source['name'] as String?) ?? '资料',
                          sourceOrdinals[id],
                        ),
                      ),
                  ],
                ],
              ),
            ),
          ),
        ],
      );
    },
  );
}

class _TeamDirectoryHeading extends StatelessWidget {
  const _TeamDirectoryHeading(this.label);

  final String label;

  @override
  Widget build(BuildContext context) =>
      Semantics(header: true, child: ShellSectionLabel(label, top: 10));
}

typedef _DirectoryTask = ({String id, Json task, String? parentId, int depth});

/// Order families by live work first and recent changes within each group.
class _TeamTaskDirectory {
  _TeamTaskDirectory(List<Json> rows, {required String? selected}) {
    for (final task in rows) {
      if (task['id'] case final String id when id.isNotEmpty) tasks[id] = task;
    }
    final children = <String, List<String>>{};
    final parents = <String, String>{};
    for (final id in tasks.keys) {
      if (tasks[id]!['parentTaskId'] case final String parent
          when parent != id && tasks.containsKey(parent)) {
        parents[id] = parent;
        (children[parent] ??= []).add(id);
      }
    }
    int updated(Json task) =>
        (task['updatedAt'] as int?) ?? (task['createdAt'] as int?) ?? 0;
    const endedRank = 4;
    int rank(Json task) {
      final status = task['status'];
      if (teamTaskIsHistory(status)) return endedRank;
      return switch (status) {
        'running' || 'pausing' => 0,
        'needs_recovery' => 1,
        'queued' || 'paused' => 2,
        _ => 3,
      };
    }

    int compare(String a, String b) {
      final priority = rank(tasks[a]!).compareTo(rank(tasks[b]!));
      if (priority != 0) return priority;
      final recency = updated(tasks[b]!).compareTo(updated(tasks[a]!));
      return recency == 0 ? a.compareTo(b) : recency;
    }

    final visited = <String>{};
    final families = <({List<_DirectoryTask> rows, int rank, int updated})>[];
    for (final root in [
      ...tasks.keys.where((id) => !parents.containsKey(id)),
      ...tasks.keys,
    ]) {
      if (visited.contains(root)) continue;
      final family = <_DirectoryTask>[];
      void add(String id, {String? parentId, int depth = 0}) {
        if (!visited.add(id)) return;
        family.add((
          id: id,
          task: tasks[id]!,
          parentId: parentId,
          depth: depth,
        ));
        final childIds = children[id];
        if (childIds == null) return;
        childIds.sort(compare);
        for (final child in childIds) {
          add(child, parentId: id, depth: depth + 1);
        }
      }

      add(root);
      families.add((
        rows: family,
        rank: family.map((row) => rank(row.task)).reduce(math.min),
        updated: family.map((row) => updated(row.task)).reduce(math.max),
      ));
    }
    families.sort((a, b) {
      final priority = a.rank.compareTo(b.rank);
      if (priority != 0) return priority;
      final recency = b.updated.compareTo(a.updated);
      return recency == 0
          ? a.rows.first.id.compareTo(b.rows.first.id)
          : recency;
    });
    for (final family in families) {
      if (family.rank < endedRank) {
        current.addAll(family.rows);
      } else if (recent.length < 6) {
        recent.addAll(family.rows);
      } else if (family.rows.any((row) => row.id == selected)) {
        olderSelection.addAll(family.rows);
      }
    }
  }

  final tasks = <String, Json>{};
  final current = <_DirectoryTask>[];
  final recent = <_DirectoryTask>[];
  final olderSelection = <_DirectoryTask>[];
}

Iterable<(String, Json)> _recentDirectoryFiles(
  List<Json> files,
  String? selected,
) sync* {
  for (final (index, file) in files.reversed.indexed) {
    if (file['id'] case final String id when index < 6 || id == selected) {
      yield (id, file);
    }
  }
}

class SuperAgentTeamPage extends StatefulWidget {
  const SuperAgentTeamPage({super.key});

  @override
  State<SuperAgentTeamPage> createState() => _SuperAgentTeamPageState();
}

class _SuperAgentTeamPageState extends State<SuperAgentTeamPage> {
  final _sandTableKey = GlobalKey();
  final _chatKey = GlobalKey();
  AgentBackend? _backend;
  SuperAgentTeamController? _team;
  StreamSubscription<Json>? _events;
  Map<String, String> _modelLabels = const {};
  String? _routerModelLabel;
  String? _routerEffortLabel;
  int? _routerContextWindow;
  bool _routerSupportsImages = true;
  String? _suggestedText;
  int _suggestionRevision = 0;
  double? _dragWidth;
  double? _dragHeight;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final backend = AgentScope.of(context).backend;
    if (identical(backend, _backend)) return;
    _detachController();
    _events?.cancel();
    _backend = backend;
    final team = SuperAgentTeamController.forBackend(backend);
    _team = team;
    _events = backend.events.listen((event) {
      final name = event['event'];
      if (name == 'gateway.changed' ||
          name == 'settings.changed' ||
          (name == 'modules.team.event' &&
              event['id'] == _teamId &&
              asJsonMap(event['record'])['type'] == 'settings.changed')) {
        unawaited(_loadSettingsMeta());
      }
    });
    unawaited(team.start());
    unawaited(_loadSettingsMeta());
  }

  Future<void> _loadSettingsMeta() async {
    final team = _team;
    if (team == null) return;
    final reply = await team.fetchSettings();
    if (!mounted || !identical(team, _team) || reply == null) return;
    final labels = <String, String>{};
    final windows = <String, int>{};
    final supportsImages = <String, bool>{};
    for (final row in jsonRows(reply['models'])) {
      final id = row['id'];
      if (id is! String || id.isEmpty) continue;
      labels[id] = (row['label'] as String?) ?? id;
      if (row['contextWindow'] case final int window) windows[id] = window;
      supportsImages[id] = row['supportsImages'] == true;
    }
    final profiles = asJsonMap(reply['profiles']);
    final defaults = asJsonMap(reply['defaults']);
    final router = asJsonMap(profiles['router']);
    final routerModelId =
        (router['model'] as String?) ?? (defaults['router'] as String?);
    final effort = router['reasoningEffort'] as String?;
    final budget = router['contextTokens'] as int?;
    setState(() {
      _modelLabels = Map.unmodifiable(labels);
      _routerModelLabel = routerModelId == null
          ? null
          : _shortModelLabel(routerModelId, labels);
      _routerEffortLabel = effort == null ? null : _effortLabels[effort];
      _routerContextWindow =
          budget ?? (routerModelId == null ? null : windows[routerModelId]);
      _routerSupportsImages = routerModelId == null
          ? true
          : (supportsImages[routerModelId] ?? true);
    });
  }

  void _detachController() => _team?.stop();

  @override
  void dispose() {
    _events?.cancel();
    _detachController();
    super.dispose();
  }

  void _askRouter(String question) {
    setState(() {
      _suggestedText = question;
      _suggestionRevision++;
    });
  }

  @override
  Widget build(BuildContext context) {
    final agent = AgentScope.of(context);
    final team = _team!;
    final colors = context.colors;
    return ListenableBuilder(
      listenable: team,
      builder: (context, _) {
        if (!team.initialized && team.error == null) {
          return const Center(
            child: CircularProgressIndicator(semanticsLabel: '正在读取团队'),
          );
        }
        if (!team.initialized) {
          return Center(
            child: _ConnectionNotice(message: team.error!, retry: team.refresh),
          );
        }
        return Column(
          children: [
            if (team.error != null || !team.connected)
              _ConnectionNotice(
                message: team.error ?? '连接中断，正在重新连接',
                retry: team.refresh,
              ),
            Expanded(
              child: LayoutBuilder(
                builder: (context, constraints) {
                  final requestedDock = agent.teamChatDock;
                  final effectiveDock =
                      requestedDock == 'right' && constraints.maxWidth >= 760
                      ? 'right'
                      : 'bottom';
                  final sandTable = TeamGraphView(
                    key: _sandTableKey,
                    model: team,
                    visible: true,
                    autoSelectFirst: false,
                    dismissibleInspector: true,
                    modelLabels: _modelLabels,
                    taskId: team.focusedNode.value,
                    taskRevision: team.focusRevision,
                    onSelectNode: team.focusNode,
                    onClearSelection: () => team.focusNode(null),
                    onAskRouter: _askRouter,
                  );
                  final chat = TeamChat(
                    key: _chatKey,
                    controller: team,
                    visible: true,
                    docked: true,
                    dockMode: requestedDock,
                    onToggleDock: () => unawaited(
                      agent.setTeamChatDock(
                        requestedDock == 'right' ? 'bottom' : 'right',
                      ),
                    ),
                    suggestedText: _suggestedText,
                    suggestionRevision: _suggestionRevision,
                    routerModelLabel: _routerModelLabel,
                    routerEffortLabel: _routerEffortLabel,
                    routerContextWindow: _routerContextWindow,
                    routerSupportsImages: _routerSupportsImages,
                    onOpenTask: team.focusNode,
                    onOpenSettings: () => agent.openSettings('module:$_teamId'),
                  );

                  if (effectiveDock == 'right') {
                    final maxWidth = math.max(
                      Preferences.teamChatWidths.min,
                      math.min(
                        Preferences.teamChatWidths.max,
                        constraints.maxWidth - 360,
                      ),
                    );
                    final chatWidth = (_dragWidth ?? agent.teamChatWidth).clamp(
                      Preferences.teamChatWidths.min,
                      maxWidth,
                    );
                    return Row(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Expanded(child: sandTable),
                        ResizeHandle(
                          width: chatWidth,
                          min: Preferences.teamChatWidths.min,
                          max: maxWidth,
                          leftEdge: true,
                          onChanged: (w) => setState(() => _dragWidth = w),
                          onDone: (w) async {
                            await agent.setTeamChatWidth(w);
                            if (mounted) setState(() => _dragWidth = null);
                          },
                        ),
                        SizedBox(
                          key: const ValueKey('team-chat-dock-right'),
                          width: chatWidth,
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              border: Border(
                                left: BorderSide(
                                  color: colors.border.withValues(alpha: 0.6),
                                ),
                              ),
                            ),
                            child: chat,
                          ),
                        ),
                      ],
                    );
                  }

                  final minHeight = math.min(
                    Preferences.teamChatHeights.min,
                    constraints.maxHeight * 0.45,
                  );
                  final maxHeight = math.max(
                    minHeight,
                    math.min(
                      Preferences.teamChatHeights.max,
                      constraints.maxHeight - 220,
                    ),
                  );
                  final chatHeight = (_dragHeight ?? agent.teamChatHeight)
                      .clamp(minHeight, maxHeight);
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Expanded(child: sandTable),
                      _VerticalSplitHandle(
                        height: chatHeight,
                        min: minHeight,
                        max: maxHeight,
                        onChanged: (h) => setState(() => _dragHeight = h),
                        onDone: (h) async {
                          await agent.setTeamChatHeight(h);
                          if (mounted) setState(() => _dragHeight = null);
                        },
                      ),
                      SizedBox(
                        key: const ValueKey('team-chat-dock-bottom'),
                        height: chatHeight,
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            border: Border(
                              top: BorderSide(
                                color: colors.border.withValues(alpha: 0.6),
                              ),
                            ),
                          ),
                          child: chat,
                        ),
                      ),
                    ],
                  );
                },
              ),
            ),
          ],
        );
      },
    );
  }
}

class _VerticalSplitHandle extends StatefulWidget {
  const _VerticalSplitHandle({
    required this.height,
    required this.min,
    required this.max,
    required this.onChanged,
    required this.onDone,
  });

  final double height, min, max;
  final ValueChanged<double> onChanged, onDone;

  @override
  State<_VerticalSplitHandle> createState() => _VerticalSplitHandleState();
}

class _VerticalSplitHandleState extends State<_VerticalSplitHandle> {
  double? _dragging;
  var _hovered = false;

  @override
  Widget build(BuildContext context) {
    final active = _hovered || _dragging != null;
    return MouseRegion(
      cursor: SystemMouseCursors.resizeRow,
      onEnter: (_) => setState(() => _hovered = true),
      onExit: (_) => setState(() => _hovered = false),
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onVerticalDragStart: (_) => setState(() => _dragging = widget.height),
        onVerticalDragUpdate: (details) {
          final next = (_dragging ?? widget.height) - details.delta.dy;
          _dragging = next;
          widget.onChanged(next.clamp(widget.min, widget.max));
        },
        onVerticalDragEnd: (_) {
          final h = (_dragging ?? widget.height).clamp(widget.min, widget.max);
          setState(() => _dragging = null);
          widget.onDone(h);
        },
        child: SizedBox(
          height: 6,
          child: Center(
            child: AnimatedContainer(
              duration: AppTokens.motion(context, AppTokens.fast),
              curve: AppTokens.curve,
              height: active ? 2 : 0,
              color: Theme.of(context).colorScheme.primary
                  .withValues(alpha: 0.5),
            ),
          ),
        ),
      ),
    );
  }
}

class _ConnectionNotice extends StatelessWidget {
  const _ConnectionNotice({required this.message, required this.retry});
  final String message;
  final VoidCallback retry;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.all(12),
    child: Wrap(
      alignment: WrapAlignment.center,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(message),
        TextButton(onPressed: retry, child: const Text('重新连接')),
      ],
    ),
  );
}
