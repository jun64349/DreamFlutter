part of 'team_graph_view.dart';

class _GraphOverview extends StatelessWidget {
  const _GraphOverview({
    required this.graph,
    required this.selected,
    required this.visible,
    required this.showHistory,
    required this.onToggleHistory,
    required this.onSelect,
    this.selectedAnchor,
  });

  final _GraphData graph;
  final String? selected;
  final bool visible, showHistory;
  final VoidCallback onToggleHistory;
  final ValueChanged<String> onSelect;
  final GlobalKey? selectedAnchor;

  @override
  Widget build(BuildContext context) {
    if (!visible) return const SizedBox.shrink();
    final scene = _TeamScene(
      graph,
      showHistory: showHistory,
      revealTask: selectedAnchor == null ? null : graph.nodes[selected]?.taskId,
    );
    final links = scene.linksFor(selected);
    final linkedIds = links.map((link) => link.id).toSet();
    final shelfIds = scene.shelfIds
        .where((id) => id == selected || !linkedIds.contains(id))
        .toList();
    final summary = scene.idleSummary;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Wrap(
          spacing: 14,
          runSpacing: 5,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Semantics(
              header: true,
              child: Text(
                '协作关系',
                style: context.handwriting(context.text.headlineSmall),
              ),
            ),
            if (summary.isNotEmpty)
              Text(
                summary,
                style: context.text.bodySmall?.copyWith(
                  color: context.colors.ink2,
                  fontFeatures: AppTokens.numberFeatures,
                ),
              ),
            if (scene.historyCount > 0)
              Semantics(
                expanded: showHistory,
                child: _GraphAction(
                  key: const ValueKey('team-graph-toggle-history'),
                  icon: showHistory ? 'up' : 'down',
                  label:
                      '${showHistory ? '收起' : '展开'}已结束工位'
                      '（${scene.historyCount}）',
                  onPressed: onToggleHistory,
                ),
              ),
          ],
        ),
        const SizedBox(height: 10),
        _LiveDiagram(
          scene: scene,
          links: links,
          selected: selected,
          selectedAnchor: selectedAnchor,
          onSelect: onSelect,
        ),
        if (shelfIds.isNotEmpty)
          _FolioShelf(
            graph: graph,
            ids: shelfIds,
            selected: selected,
            selectedAnchor: selectedAnchor,
            onSelect: onSelect,
          ),
        if (graph.tasks.isNotEmpty) ...[
          const SizedBox(height: 10),
          _GraphDisclosure(
            storageKey: 'team-graph-all-relations',
            icon: 'branch',
            label: '全部关系',
            child: _GraphCanvas(
              graph: graph,
              selected: selected,
              onSelect: onSelect,
            ),
          ),
        ],
      ],
    );
  }
}

typedef _SceneEdge = ({String kind, String from, String to});
typedef _SceneLink = ({String id, String label, String kind});

class _TeamScene {
  _TeamScene(this.graph, {required bool showHistory, String? revealTask}) {
    final order = graph.orderedTaskIds;
    for (final id in order) {
      if (graph.parentOf(id) case final parent?) _parents[id] = parent;
    }
    for (final edge in graph.model.edges) {
      final from = _deskEndpoint(edge['from']);
      final to = _deskEndpoint(edge['to']);
      final kind = _text(edge['kind']);
      if (from == null || to == null || from == to || kind == null) continue;
      switch (kind) {
        case 'delegated'
            when graph.tasks.containsKey(from) && graph.tasks.containsKey(to):
          _parents.putIfAbsent(to, () => from);
        case 'produced'
            when graph.tasks.containsKey(from) &&
                graph.nodes[to]?.kind == _NodeKind.artifact:
          _producers[to] = from;
        case 'inspected' when from == 'watchdog' && graph.tasks.containsKey(to):
        case 'depends_on':
        case 'provided':
        case 'consumes':
          edges.add((kind: kind, from: from, to: to));
      }
    }

    // Entity records can arrive before their corresponding edge events.
    for (final id in order) {
      final task = graph.tasks[id]!;
      for (final dependency in _strings(task['dependencies'])) {
        if (dependency != id && graph.tasks.containsKey(dependency)) {
          edges.add((kind: 'depends_on', from: id, to: dependency));
        }
      }
      for (final provided in [
        ..._strings(task['sourceIds']),
        ..._strings(task['inputArtifactIds']),
      ]) {
        if (graph.nodes.containsKey(provided)) {
          edges.add((kind: 'provided', from: provided, to: id));
        }
      }
    }
    for (final alert in graph.model.alerts) {
      if (_text(alert['taskId']) case final taskId?
          when graph.tasks.containsKey(taskId)) {
        edges.add((kind: 'inspected', from: 'watchdog', to: taskId));
      }
    }

    final directChildren = <String, List<String>>{};
    for (final id in order) {
      if (_parents[id] case final parent?) {
        (directChildren[parent] ??= []).add(id);
      }
    }
    final current = <String>{};
    for (final id in order) {
      if (_taskDisplayPriority(graph.tasks[id]!) >= 2) continue;
      String? taskId = id;
      while (taskId != null && current.add(taskId)) {
        taskId = _parents[taskId];
      }
    }
    // A completed result remains next to the rest of its active branch.
    final familyQueue = current.toList();
    for (var i = 0; i < familyQueue.length; i++) {
      for (final child in directChildren[familyQueue[i]] ?? const <String>[]) {
        if (current.add(child)) familyQueue.add(child);
      }
    }
    historyCount = order.length - current.length;
    final revealed = <String>{};
    if (!showHistory &&
        revealTask != null &&
        graph.tasks.containsKey(revealTask)) {
      String? taskId = revealTask;
      while (taskId != null &&
          !current.contains(taskId) &&
          revealed.add(taskId)) {
        taskId = _parents[taskId];
      }
    }
    final ordered = [
      ...order.where(current.contains),
      ...order.where(
        (id) => !current.contains(id) && (showHistory || revealed.contains(id)),
      ),
    ];
    final visible = ordered.toSet();
    final registered = <String>{};

    String rootOf(String id) {
      final visited = <String>{id};
      var root = id;
      var parent = _parents[root];
      while (parent != null && visible.contains(parent)) {
        if (!visited.add(parent)) return id;
        root = parent;
        parent = _parents[root];
      }
      return root;
    }

    void recordFamily(String id) {
      if (!registered.add(id)) return;
      for (final child in directChildren[id] ?? const <String>[]) {
        if (!visible.contains(child) || registered.contains(child)) continue;
        (childrenOf[id] ??= []).add(child);
        edges.add((kind: 'delegated', from: id, to: child));
        recordFamily(child);
      }
    }

    for (final id in ordered) {
      if (registered.contains(id)) continue;
      final root = rootOf(id);
      roots.add(root);
      edges.add((kind: 'assigned', from: 'router', to: root));
      recordFamily(root);
    }

    for (final node in graph.nodes.values.toList().reversed) {
      if (node.kind == _NodeKind.source) shelfIds.add(node.id);
      if (node.kind != _NodeKind.artifact) continue;
      for (final used in _strings(node.data['consumes'])) {
        if (used != node.id && graph.nodes.containsKey(used)) {
          edges.add((kind: 'consumes', from: used, to: node.id));
        }
      }
      final producer = _producers[node.id] ?? node.taskId;
      if (producer != null && graph.tasks.containsKey(producer)) {
        edges.add((kind: 'produced', from: producer, to: node.id));
        if (visible.contains(producer)) {
          (filesOf[producer] ??= []).add(node.id);
          continue;
        }
      }
      shelfIds.add(node.id);
    }
  }

  final _GraphData graph;
  final _parents = <String, String>{};
  final _producers = <String, String>{};
  final roots = <String>[];
  final childrenOf = <String, List<String>>{};
  final filesOf = <String, List<String>>{};
  final shelfIds = <String>[];
  final edges = <_SceneEdge>{};
  late final int historyCount;

  String? _deskEndpoint(Object? id) {
    final node = graph.nodes[id];
    return switch (node?.kind) {
      _NodeKind.attempt => node?.taskId,
      _NodeKind.workspace => null,
      _ => node?.id,
    };
  }

  String? get routerPhase {
    final message = graph.model.messages.lastWhereOrNull(
      (message) =>
          message['role'] == 'router' && message['state'] == 'streaming',
    );
    if (message == null) return null;
    return teamRouterProgressText(message)?.replaceFirst(RegExp(r'…$'), '') ??
        '正在回复';
  }

  String get idleSummary {
    if (routerPhase != null) return '';
    var running = 0;
    var attention = 0;
    for (final task in graph.tasks.values) {
      switch (task['status']) {
        case 'running' || 'pausing':
          running++;
        case 'needs_recovery' || 'failed' || 'interrupted':
          attention++;
      }
    }
    return [
      if (running > 0) '$running 项进行中',
      if (attention > 0) '$attention 项需处理',
    ].join(' · ');
  }

  List<_SceneLink> linksFor(String? selected) {
    if (selected == null) return const [];
    final links = <_SceneLink>[];
    for (final edge in edges) {
      final incoming = edge.to == selected;
      if (!incoming && edge.from != selected) continue;
      if (edge.kind == 'provided' &&
          edges.contains((kind: 'consumes', from: edge.from, to: edge.to))) {
        continue;
      }
      final label = switch (edge.kind) {
        'depends_on' => incoming ? '被依赖' : '依赖',
        'provided' => incoming ? '获准使用' : '提供给',
        'consumes' => incoming ? '实际使用' : '被使用于',
        'produced' => incoming ? '出自' : null,
        _ => null,
      };
      if (label != null) {
        links.add((
          id: incoming ? edge.from : edge.to,
          label: label,
          kind: edge.kind,
        ));
      }
    }
    return links;
  }

  (String, String) taskPhase(String id) {
    final task = graph.tasks[id]!;
    final status = task['status'];
    final attempt = teamActiveTaskAttempt(task, graph.attempts[id] ?? const []);
    final symbol = attempt != null
        ? switch (attempt['phase']) {
            'tool' => 'term',
            'approval' => 'lock',
            'model' || 'idle' => 'clock',
            _ => 'play',
          }
        : switch (status) {
            'queued' => 'clock',
            'running' => 'play',
            'paused' || 'pausing' => 'pause',
            'needs_recovery' => 'flag',
            'completed' => 'check',
            'failed' || 'interrupted' || 'cancelled' => 'x',
            _ => 'info',
          };
    return (teamTaskActivityLabel(status, attempt), symbol);
  }
}

class _LiveDiagram extends StatefulWidget {
  const _LiveDiagram({
    required this.scene,
    required this.links,
    required this.selected,
    required this.selectedAnchor,
    required this.onSelect,
  });

  final _TeamScene scene;
  final List<_SceneLink> links;
  final String? selected;
  final GlobalKey? selectedAnchor;
  final ValueChanged<String> onSelect;

  @override
  State<_LiveDiagram> createState() => _LiveDiagramState();
}

class _LiveDiagramState extends State<_LiveDiagram> {
  String? _hovered;

  @override
  Widget build(BuildContext context) {
    final scene = widget.scene;
    final graph = scene.graph;
    final colors = context.colors;
    final paper = Color.alphaBlend(
      colors.sunk.withValues(alpha: 0.62),
      colors.background,
    );
    return LayoutBuilder(
      builder: (context, box) {
        final width = box.maxWidth;
        final textScale = math.max(
          1.0,
          MediaQuery.textScalerOf(context).scale(14) / 14,
        );
        final lanes =
            scene.roots.length > 1 && width >= 462 * math.sqrt(textScale)
            ? 2
            : 1;
        final inset =
            12 + math.max(0.0, (width - (lanes == 1 ? 570 : 1020)) / 2);
        const laneGap = 18.0;
        const rowGap = 13.0;
        final laneWidth = (width - 2 * inset - (lanes - 1) * laneGap) / lanes;
        final rects = <String, Rect>{};
        final desks = <String, _SceneDesk>{};
        final aisles = <String, (double, double)>{};

        void position(
          String id,
          String? caption,
          String? symbol,
          Color mark,
          double x,
          double y,
          double deskWidth, {
          bool subtask = false,
        }) {
          final node = graph.nodes[id]!;
          final parent = graph.nodes[scene._parents[id]]?.title;
          final producer =
              graph.nodes[scene._producers[id] ?? node.taskId]?.title;
          final desk = _SceneDesk(
            node: node,
            caption: caption,
            symbol: symbol,
            mark: mark,
            isSubtask: subtask,
            relationship: switch (node.kind) {
              _NodeKind.task when subtask && parent != null => '上级工位：$parent',
              _NodeKind.artifact when producer != null => '来自工位：$producer',
              _ => null,
            },
            selected: widget.selected == id,
            onHover: (hover) {
              if (hover || _hovered == id) {
                setState(() => _hovered = hover ? id : null);
              }
            },
            onSelect: () => widget.onSelect(id),
          );
          desks[id] = desk;
          rects[id] = Rect.fromLTWH(
            x,
            y,
            deskWidth,
            desk.height(context, deskWidth),
          );
        }

        final routerWidth = math.min(
          width - 2 * inset,
          222 * math.sqrt(textScale),
        );
        position(
          'router',
          scene.routerPhase,
          null,
          colors.accent,
          (width - routerWidth) / 2,
          20,
          routerWidth,
        );
        var cursor = rects['router']!.bottom + 36;

        double placeFamily(String id, int lane, double y, int depth) {
          final left = inset + lane * (laneWidth + laneGap);
          final right = left + laneWidth;
          final indent = math.min(laneWidth * 0.32, 24.0 + depth * 24);
          final (phase, symbol) = scene.taskPhase(id);
          position(
            id,
            phase,
            symbol,
            _statusColor(context, graph.tasks[id]!['status']),
            left + indent,
            y,
            laneWidth - indent - 18,
            subtask: depth != 0,
          );
          aisles[id] = (left + 7, right - 4);
          var next = rects[id]!.bottom + rowGap;
          for (final file in scene.filesOf[id] ?? const <String>[]) {
            final fileLeft = left + indent + 25;
            position(
              file,
              '版本 ${_int(graph.nodes[file]!.data['version'], 1)}',
              'file',
              colors.accent,
              fileLeft,
              next,
              right - 27 - fileLeft,
            );
            next = rects[file]!.bottom + 8;
          }
          for (final child in scene.childrenOf[id] ?? const <String>[]) {
            next = placeFamily(child, lane, next + 4, depth + 1);
          }
          return next;
        }

        for (var index = 0; index < scene.roots.length; index += lanes) {
          final rowY = cursor;
          for (
            var lane = 0;
            lane < lanes && index + lane < scene.roots.length;
            lane++
          ) {
            cursor = math.max(
              cursor,
              placeFamily(scene.roots[index + lane], lane, rowY, 0),
            );
          }
          cursor += 9;
        }

        final idle = scene.roots.isNotEmpty
            ? null
            : graph.tasks.isEmpty
            ? '在总协调对话里交代任务后，分工会出现在这里。'
            : '当前没有开放的工位';
        if (idle != null) {
          cursor +=
              _deskTextHeight(
                context,
                idle,
                context.text.bodySmall,
                width: width - 2 * inset - 20,
                lines: 3,
              ) +
              34;
        }
        final alerts = graph.model.alerts.length;
        final watchWidth = math.min(
          width - 2 * inset,
          139 * math.sqrt(textScale),
        );
        position(
          'watchdog',
          alerts == 0 ? null : '$alerts 项提醒',
          'eye',
          alerts == 0 ? colors.ink2 : colors.ochre,
          width - inset - watchWidth,
          cursor + 8,
          watchWidth,
        );

        final drawn = scene.edges
            .where(
              (edge) =>
                  rects.containsKey(edge.from) &&
                  rects.containsKey(edge.to) &&
                  const {
                    'assigned',
                    'delegated',
                    'produced',
                    'inspected',
                  }.contains(edge.kind),
            )
            .toList();
        final focus = desks.containsKey(_hovered) ? _hovered : widget.selected;
        return DecoratedBox(
          decoration: craftSurfaceDecoration(
            context,
            color: paper,
            borderColor: colors.border,
            radius: context.radius,
            engraved: false,
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(context.radius),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SizedBox(
                  height: rects['watchdog']!.bottom + 14,
                  child: FocusTraversalGroup(
                    policy: WidgetOrderTraversalPolicy(),
                    child: Stack(
                      children: [
                        Positioned.fill(
                          child: IgnorePointer(
                            child: CustomPaint(
                              key: const ValueKey('team-graph-floorplan'),
                              painter: _FloorplanPainter(
                                rects: rects,
                                aisles: aisles,
                                edges: drawn,
                                selected: focus,
                                ink: colors.ink,
                                paper: paper,
                                accent: colors.accent,
                                inspection: colors.ochre,
                              ),
                            ),
                          ),
                        ),
                        if (idle != null)
                          Positioned(
                            top: rects['router']!.bottom + 38,
                            left: 22,
                            right: 22,
                            child: Text(
                              idle,
                              maxLines: 3,
                              overflow: TextOverflow.ellipsis,
                              textAlign: TextAlign.center,
                              style: context.text.bodySmall,
                            ),
                          ),
                        for (final entry in desks.entries)
                          Positioned.fromRect(
                            key: ValueKey(entry.key),
                            rect: rects[entry.key]!,
                            child: Stack(
                              fit: StackFit.expand,
                              children: [
                                entry.value,
                                if (entry.key == widget.selected &&
                                    widget.selectedAnchor != null)
                                  IgnorePointer(
                                    child: SizedBox.expand(
                                      key: widget.selectedAnchor,
                                    ),
                                  ),
                              ],
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                if (drawn.isNotEmpty)
                  _SceneLegend(kinds: drawn.map((edge) => edge.kind).toSet()),
                if (widget.links.isNotEmpty)
                  _SceneRelations(
                    graph: graph,
                    links: widget.links,
                    onSelect: widget.onSelect,
                  ),
              ],
            ),
          ),
        );
      },
    );
  }
}

class _FloorplanPainter extends CustomPainter {
  const _FloorplanPainter({
    required this.rects,
    required this.aisles,
    required this.edges,
    required this.selected,
    required this.ink,
    required this.paper,
    required this.accent,
    required this.inspection,
  });

  final Map<String, Rect> rects;
  final Map<String, (double, double)> aisles;
  final List<_SceneEdge> edges;
  final String? selected;
  final Color ink, paper, accent, inspection;

  @override
  void paint(Canvas canvas, Size size) {
    final grid = Paint()..strokeWidth = 1;
    for (var x = 18.0; x < size.width - 8; x += 18) {
      grid.color = ink.withValues(alpha: x % 72 == 0 ? 0.085 : 0.035);
      canvas.drawLine(Offset(x, 0), Offset(x, size.height), grid);
    }
    for (var y = 18.0; y < size.height; y += 18) {
      grid.color = ink.withValues(alpha: y % 72 == 0 ? 0.085 : 0.035);
      canvas.drawLine(Offset(0, y), Offset(size.width, y), grid);
    }

    // Plan-view furniture outlines sit behind the interactive desks.
    final furniture = Paint()
      ..style = PaintingStyle.stroke
      ..color = ink.withValues(alpha: 0.22);
    final router = rects['router']!;
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        Rect.fromCenter(
          center: Offset(router.center.dx, router.top - 3),
          width: math.min(48, router.width / 3),
          height: 14,
        ),
        const Radius.circular(5),
      ),
      furniture,
    );
    for (final id in aisles.keys) {
      final desk = rects[id]!;
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          Rect.fromCenter(
            center: Offset(desk.right - 25, desk.bottom + 1),
            width: 28,
            height: 12,
          ),
          const Radius.circular(4),
        ),
        furniture,
      );
    }

    final directParents = {
      for (final edge in edges)
        if (edge.kind == 'assigned' ||
            edge.kind == 'delegated' ||
            edge.kind == 'produced')
          edge.to: edge.from,
    };
    final lineage = <String>{};
    var ancestor = selected;
    while (ancestor != null && lineage.add(ancestor)) {
      ancestor = directParents[ancestor];
    }
    bool emphasized(_SceneEdge edge) =>
        edge.from == selected ||
        edge.to == selected ||
        (lineage.contains(edge.from) && lineage.contains(edge.to));
    for (final edge in edges.where((edge) => !emphasized(edge))) {
      _paintEdge(canvas, edge, false);
    }
    for (final edge in edges.where(emphasized)) {
      _paintEdge(canvas, edge, true);
    }
  }

  void _paintEdge(Canvas canvas, _SceneEdge edge, bool focused) {
    final from = rects[edge.from]!;
    final to = rects[edge.to]!;
    final Path path;
    final Offset end, direction;
    switch (edge.kind) {
      case 'assigned':
        end = to.centerLeft;
        direction = const Offset(1, 0);
        final x = aisles[edge.to]!.$1;
        final y = from.bottom + 14;
        path = Path()
          ..moveTo(from.center.dx, from.bottom)
          ..lineTo(from.center.dx, y)
          ..lineTo(x, y)
          ..lineTo(x, end.dy)
          ..lineTo(end.dx, end.dy);
      case 'inspected':
        end = to.centerRight;
        direction = const Offset(-1, 0);
        final x = aisles[edge.to]!.$2;
        final y = from.top - 9;
        path = Path()
          ..moveTo(from.center.dx, from.top)
          ..lineTo(from.center.dx, y)
          ..lineTo(x, y)
          ..lineTo(x, end.dy)
          ..lineTo(end.dx, end.dy);
      default:
        end = to.centerLeft;
        direction = const Offset(1, 0);
        final port = from.left + (edge.kind == 'produced' ? 16 : 7);
        path = Path()
          ..moveTo(port, from.bottom)
          ..lineTo(port, end.dy)
          ..lineTo(end.dx, end.dy);
    }

    final color = switch (edge.kind) {
      'inspected' => inspection,
      'produced' => accent,
      _ => focused ? accent : ink,
    };
    final pen = Paint()
      ..color = Color.lerp(paper, color, focused ? 0.96 : 0.52)!
      ..style = PaintingStyle.stroke
      ..strokeJoin = StrokeJoin.round
      ..strokeCap = StrokeCap.round
      ..strokeWidth = focused ? 2.2 : 1.25;
    if (edge.kind == 'inspected') {
      for (final metric in path.computeMetrics()) {
        for (var d = 0.0; d < metric.length; d += 9) {
          canvas.drawPath(
            metric.extractPath(d, math.min(d + 4.5, metric.length)),
            pen,
          );
        }
      }
    } else {
      canvas.drawPath(path, pen);
    }
    final base = end - direction * 5;
    canvas.drawPath(
      Path()
        ..moveTo(base.dx, base.dy - 3)
        ..lineTo(end.dx, end.dy)
        ..lineTo(base.dx, base.dy + 3),
      pen,
    );
  }

  @override
  bool shouldRepaint(covariant _FloorplanPainter oldDelegate) =>
      rects != oldDelegate.rects ||
      aisles != oldDelegate.aisles ||
      edges != oldDelegate.edges ||
      selected != oldDelegate.selected ||
      ink != oldDelegate.ink ||
      paper != oldDelegate.paper ||
      accent != oldDelegate.accent ||
      inspection != oldDelegate.inspection;
}

class _SceneDesk extends StatelessWidget {
  const _SceneDesk({
    required this.node,
    required this.caption,
    required this.symbol,
    required this.mark,
    required this.isSubtask,
    required this.relationship,
    required this.selected,
    required this.onHover,
    required this.onSelect,
  });

  final _Node node;
  final String? caption, symbol, relationship;
  final Color mark;
  final bool isSubtask, selected;
  final ValueChanged<bool> onHover;
  final VoidCallback onSelect;

  bool get _task => node.kind == _NodeKind.task;
  bool get _artifact => node.kind == _NodeKind.artifact;
  bool get _router => node.kind == _NodeKind.router;
  bool get _watchdog => node.kind == _NodeKind.watchdog;
  int get _titleLines => _task ? 2 : 1;
  double get _markWidth => isSubtask ? 23 : 27;

  TextStyle? _titleStyle(BuildContext context) => _router
      ? context.handwriting(context.text.titleMedium)
      : _artifact
      ? context.text.bodySmall?.copyWith(fontWeight: FontWeight.w500)
      : context.text.titleSmall;

  TextStyle? _captionStyle(BuildContext context) =>
      context.text.bodySmall?.copyWith(color: context.colors.ink2);

  double height(BuildContext context, double width) {
    final textWidth = width - 20 - 8 - _markWidth;
    final titleHeight = _deskTextHeight(
      context,
      node.title,
      _titleStyle(context),
      width: textWidth,
      lines: _titleLines,
    );
    final textHeight =
        titleHeight +
        (caption == null
            ? 0
            : 3 +
                  _deskTextHeight(
                    context,
                    caption!,
                    _captionStyle(context),
                    width: textWidth,
                  ));
    return math.max(
      _router
          ? 62
          : _task
          ? (isSubtask ? 62 : 70)
          : _watchdog
          ? 44
          : 49,
      16 + textHeight.ceilToDouble(),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return _GraphNodeSurface(
      node: node,
      selected: selected,
      onHover: onHover,
      onTap: onSelect,
      keyPrefix: _artifact ? 'folio' : 'node',
      tooltip: [
        if (isSubtask) '子工位',
        node.title,
        ?caption,
        ?relationship,
      ].join(' · '),
      semanticHint: relationship,
      radius: _watchdog
          ? 28
          : _artifact
          ? 5
          : null,
      surface: _watchdog || _artifact
          ? Color.lerp(colors.card, colors.sunk, 0.43)
          : _router
          ? Color.lerp(colors.card, colors.accent, 0.07)
          : null,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
        child: Row(
          children: [
            ExcludeSemantics(
              child: Container(
                width: _markWidth,
                height: _markWidth,
                decoration: BoxDecoration(
                  color: mark.withValues(alpha: 0.11),
                  shape: _task || _watchdog
                      ? BoxShape.circle
                      : BoxShape.rectangle,
                  borderRadius: _task || _watchdog
                      ? null
                      : BorderRadius.circular(5),
                ),
                alignment: Alignment.center,
                child: _router
                    ? const ButterflyMark(size: 14, semanticLabel: '总协调')
                    : ProtoIcon(symbol!, size: 15, color: mark),
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    node.title,
                    maxLines: _titleLines,
                    overflow: TextOverflow.ellipsis,
                    style: _titleStyle(context),
                  ),
                  if (caption case final label?) ...[
                    const SizedBox(height: 3),
                    Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: _captionStyle(context),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SceneLegend extends StatelessWidget {
  const _SceneLegend({required this.kinds});

  final Set<String> kinds;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
    child: Wrap(
      spacing: 14,
      runSpacing: 5,
      children: [
        if (kinds.contains('assigned') || kinds.contains('delegated'))
          _legendItem(context, '派工／转派', context.colors.ink2),
        if (kinds.contains('produced'))
          _legendItem(context, '产出成果', context.colors.accent),
        if (kinds.contains('inspected'))
          _legendItem(context, '巡检记录', context.colors.ochre, dashed: true),
      ],
    ),
  );

  Widget _legendItem(
    BuildContext context,
    String text,
    Color tint, {
    bool dashed = false,
  }) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      if (dashed) ...[
        SizedBox(width: 6, height: 1.5, child: ColoredBox(color: tint)),
        const SizedBox(width: 3),
        SizedBox(width: 6, height: 1.5, child: ColoredBox(color: tint)),
      ] else
        SizedBox(width: 15, height: 1.5, child: ColoredBox(color: tint)),
      const SizedBox(width: 6),
      Flexible(child: Text(text, style: context.text.bodySmall)),
    ],
  );
}

class _SceneRelations extends StatelessWidget {
  const _SceneRelations({
    required this.graph,
    required this.links,
    required this.onSelect,
  });

  final _GraphData graph;
  final List<_SceneLink> links;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      border: Border(top: BorderSide(color: context.colors.border)),
    ),
    child: Padding(
      padding: const EdgeInsets.fromLTRB(12, 6, 12, 10),
      child: Wrap(
        spacing: 6,
        runSpacing: 4,
        children: [
          for (final link in links)
            if (graph.nodes[link.id] case final node?)
              _FolioChip(
                key: ValueKey(
                  'team-graph-link-${link.kind}-${link.label}-${link.id}',
                ),
                icon: _nodeIcon(node.kind),
                label: '${link.label} · ${node.title}',
                selected: false,
                tint: context.colors.ink2,
                onTap: () => onSelect(node.id),
              ),
        ],
      ),
    ),
  );
}

double _deskTextHeight(
  BuildContext context,
  String text,
  TextStyle? style, {
  required double width,
  int lines = 1,
}) {
  var effectiveStyle = DefaultTextStyle.of(context).style.merge(style);
  if (MediaQuery.boldTextOf(context)) {
    effectiveStyle = effectiveStyle.copyWith(fontWeight: FontWeight.bold);
  }
  final painter = TextPainter(
    text: TextSpan(text: text, style: effectiveStyle),
    textDirection: Directionality.of(context),
    textScaler: MediaQuery.textScalerOf(context),
    locale: Localizations.maybeLocaleOf(context),
    maxLines: lines,
    ellipsis: '…',
  )..layout(maxWidth: math.max(0, width));
  final height = painter.height;
  painter.dispose();
  return height;
}

class _FolioShelf extends StatelessWidget {
  const _FolioShelf({
    required this.graph,
    required this.ids,
    required this.selected,
    required this.selectedAnchor,
    required this.onSelect,
  });

  final _GraphData graph;
  final List<String> ids;
  final String? selected;
  final GlobalKey? selectedAnchor;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Padding(
      padding: const EdgeInsets.only(top: 10),
      child: Wrap(
        spacing: 6,
        runSpacing: 6,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          for (final id in ids)
            if (graph.nodes[id] case final node?)
              Stack(
                children: [
                  _FolioChip(
                    key: ValueKey('team-graph-folio-$id'),
                    icon: _nodeIcon(node.kind),
                    label: node.kind == _NodeKind.artifact
                        ? '${node.title} · v${_int(node.data['version'], 1)}'
                        : node.title,
                    selected: selected == id,
                    tint: node.kind == _NodeKind.artifact
                        ? colors.accent
                        : colors.ink2,
                    onTap: () => onSelect(id),
                  ),
                  if (selected == id && selectedAnchor != null)
                    Positioned.fill(
                      child: IgnorePointer(
                        child: SizedBox(key: selectedAnchor),
                      ),
                    ),
                ],
              ),
        ],
      ),
    );
  }
}

class _FolioChip extends StatelessWidget {
  const _FolioChip({
    super.key,
    required this.icon,
    required this.label,
    required this.selected,
    required this.tint,
    required this.onTap,
  });

  final String icon, label;
  final bool selected;
  final Color tint;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Tooltip(
      message: label,
      excludeFromSemantics: true,
      child: Material(
        color: selected
            ? Color.alphaBlend(colors.accentSoft, colors.card)
            : colors.card,
        shape: craftSurfaceShape(
          context,
          radius: 8,
          borderColor: selected ? colors.accent : colors.border,
          engraved: false,
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                ProtoIcon(
                  icon,
                  size: 13,
                  color: selected ? colors.accent : tint,
                ),
                const SizedBox(width: 5),
                Flexible(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 240),
                    child: Text(
                      label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: context.text.bodySmall?.copyWith(
                        color: selected ? colors.ink : colors.ink2,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _GraphCanvas extends StatefulWidget {
  const _GraphCanvas({
    required this.graph,
    required this.selected,
    required this.onSelect,
  });

  final _GraphData graph;
  final String? selected;
  final ValueChanged<String> onSelect;

  @override
  State<_GraphCanvas> createState() => _GraphCanvasState();
}

class _GraphCanvasState extends State<_GraphCanvas> {
  final _horizontal = ScrollController();
  final _vertical = ScrollController();

  @override
  void dispose() {
    _horizontal.dispose();
    _vertical.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final groups = <List<_Node>>[for (var i = 0; i < 4; i++) <_Node>[]];
    for (final node in widget.graph.nodes.values) {
      final group = switch (node.kind) {
        _NodeKind.router || _NodeKind.watchdog => 0,
        _NodeKind.task => 1,
        _NodeKind.attempt => 2,
        _ => 3,
      };
      groups[group].add(node);
    }
    groups.removeWhere((group) => group.isEmpty);
    final rows = groups.map((group) => group.length).reduce(math.max);
    final scale = MediaQuery.textScalerOf(context).scale(14) / 14;
    final rowHeight = math.max(54.0, 24 + 32 * scale);
    const rowGap = 14.0;
    const padding = 14.0;
    const columnGap = 34.0;
    final minNodeWidth = 138 * math.sqrt(scale);

    return LayoutBuilder(
      builder: (context, box) {
        final height = rows * (rowHeight + rowGap) - rowGap + 2 * padding;
        final width = math.max(
          box.maxWidth,
          groups.length * minNodeWidth +
              (groups.length - 1) * columnGap +
              2 * padding,
        );
        final nodeWidth = math.min(
          230 * math.sqrt(scale),
          (width - 2 * padding - (groups.length - 1) * columnGap) /
              groups.length,
        );
        final contentWidth =
            groups.length * nodeWidth + (groups.length - 1) * columnGap;
        final rects = <String, Rect>{};
        for (var column = 0; column < groups.length; column++) {
          final group = groups[column];
          final dy =
              math.min(1.0, (rows - group.length) / 2) * (rowHeight + rowGap);
          for (var row = 0; row < group.length; row++) {
            rects[group[row].id] = Rect.fromLTWH(
              (width - contentWidth) / 2 + column * (nodeWidth + columnGap),
              padding + dy + row * (rowHeight + rowGap),
              nodeWidth,
              rowHeight,
            );
          }
        }

        final canvas = SizedBox(
          width: width,
          height: height,
          child: FocusTraversalGroup(
            policy: WidgetOrderTraversalPolicy(),
            child: Stack(
              children: [
                Positioned.fill(
                  child: CustomPaint(
                    painter: _GraphEdges(
                      rects: rects,
                      edges: widget.graph.model.edges,
                      selected: widget.selected,
                      line: context.colors.ink2,
                      accent: context.colors.accent,
                      inspection: context.colors.ochre,
                    ),
                  ),
                ),
                for (final group in groups)
                  for (final node in group)
                    Positioned.fromRect(
                      key: ValueKey(node.id),
                      rect: rects[node.id]!,
                      child: _GraphNodeButton(
                        node: node,
                        selected: widget.selected == node.id,
                        onTap: () => widget.onSelect(node.id),
                        extended: true,
                      ),
                    ),
              ],
            ),
          ),
        );
        final scrollX = width > box.maxWidth + 0.5;
        final viewportHeight = math.min(360.0, height);
        final scrollY = height > viewportHeight;
        return ClipRRect(
          borderRadius: BorderRadius.circular(context.radiusSm),
          child: ColoredBox(
            color: Color.alphaBlend(
              context.colors.accentSoft,
              context.colors.background,
            ),
            child: SizedBox(
              height: viewportHeight + (scrollX ? 12 : 0),
              child: Scrollbar(
                controller: _horizontal,
                thumbVisibility: scrollX,
                notificationPredicate: (notification) =>
                    notification.metrics.axis == Axis.horizontal,
                child: SingleChildScrollView(
                  key: const PageStorageKey('team-graph-relations-horizontal'),
                  controller: _horizontal,
                  scrollDirection: Axis.horizontal,
                  child: Padding(
                    padding: EdgeInsets.only(bottom: scrollX ? 12 : 0),
                    child: Scrollbar(
                      controller: _vertical,
                      thumbVisibility: scrollY,
                      child: SizedBox(
                        height: viewportHeight,
                        child: SingleChildScrollView(
                          key: const PageStorageKey(
                            'team-graph-relations-vertical',
                          ),
                          controller: _vertical,
                          child: canvas,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}

class _GraphNodeButton extends StatelessWidget {
  const _GraphNodeButton({
    required this.node,
    required this.selected,
    required this.onTap,
    this.extended = false,
  });

  final _Node node;
  final bool selected;
  final VoidCallback onTap;
  final bool extended;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return _GraphNodeSurface(
      node: node,
      selected: selected,
      onTap: onTap,
      keyPrefix:
          extended &&
              (node.kind == _NodeKind.router || node.kind == _NodeKind.task)
          ? 'expanded-node'
          : 'node',
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 7),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            ProtoIcon(
              _nodeIcon(node.kind),
              size: 16,
              color: selected ? colors.accent : colors.ink2,
            ),
            const SizedBox(width: 5),
            Flexible(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  Text(
                    node.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: context.text.titleSmall,
                  ),
                  if (node.caption case final caption?)
                    Text(
                      caption,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: context.text.bodySmall?.copyWith(
                        color: _statusColor(context, node.data['status']),
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _GraphNodeSurface extends StatelessWidget {
  const _GraphNodeSurface({
    required this.node,
    required this.selected,
    required this.onTap,
    required this.child,
    this.onHover,
    this.keyPrefix = 'node',
    this.tooltip,
    this.radius,
    this.surface,
    this.semanticHint,
  });

  final _Node node;
  final bool selected;
  final VoidCallback onTap;
  final Widget child;
  final ValueChanged<bool>? onHover;
  final String keyPrefix;
  final String? tooltip;
  final double? radius;
  final Color? surface;
  final String? semanticHint;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final shape = craftSurfaceShape(
      context,
      radius: radius ?? context.radiusSm,
      borderColor: selected
          ? colors.accent.withValues(alpha: 0.72)
          : colors.ink.withValues(alpha: 0.09),
      engraved: selected,
    );
    return Semantics(
      selected: selected,
      hint: semanticHint,
      child: Tooltip(
        message: tooltip ?? [node.title, ?node.caption].join(' · '),
        excludeFromSemantics: true,
        child: MouseRegion(
          onEnter: onHover == null ? null : (_) => onHover!(true),
          onExit: onHover == null ? null : (_) => onHover!(false),
          child: Material(
            color: selected
                ? Color.alphaBlend(colors.accentSoft, surface ?? colors.card)
                : surface ?? colors.card,
            shape: shape,
            clipBehavior: Clip.antiAlias,
            child: CraftCardEdge(
              child: InkWell(
                key: ValueKey('team-graph-$keyPrefix-${node.id}'),
                customBorder: shape,
                focusColor: colors.accent.withValues(alpha: 0.2),
                onTap: onTap,
                child: child,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _GraphEdges extends CustomPainter {
  const _GraphEdges({
    required this.rects,
    required this.edges,
    required this.selected,
    required this.line,
    required this.accent,
    required this.inspection,
  });

  final Map<String, Rect> rects;
  final List<Json> edges;
  final String? selected;
  final Color line, accent, inspection;

  @override
  void paint(Canvas canvas, Size size) {
    for (final edge in edges) {
      final from = rects[edge['from']];
      final to = rects[edge['to']];
      if (from == null || to == null || from == to) continue;
      final involved = edge['from'] == selected || edge['to'] == selected;
      final sameColumn = from.left == to.left;
      final forward = from.left < to.left;
      if (edge['from'] == 'router' && sameColumn && from.bottom < to.top) {
        final start = from.bottomCenter;
        final end = Offset(start.dx, to.top);
        canvas.drawLine(
          start,
          end,
          Paint()
            ..color = (involved ? accent : line).withValues(
              alpha: involved ? .7 : .36,
            )
            ..strokeWidth = 1.3,
        );
        continue;
      }
      final start = Offset(
        forward || sameColumn ? from.right : from.left,
        from.center.dy,
      );
      final end = Offset(forward ? to.left : to.right, to.center.dy);
      final bend = sameColumn ? start.dx + 10 : (start.dx + end.dx) / 2;
      final path = Path()
        ..moveTo(start.dx, start.dy)
        ..cubicTo(bend, start.dy, bend, end.dy, end.dx, end.dy);
      final kind = edge['kind'];
      final color = switch (kind) {
        'inspected' => inspection,
        'provided' || 'consumes' || 'workspace' || 'produced' => accent,
        _ => line,
      };
      final pen = Paint()
        ..color = color.withValues(alpha: involved ? 0.95 : 0.44)
        ..style = PaintingStyle.stroke
        ..strokeWidth = involved ? 2 : 1
        ..strokeCap = StrokeCap.round;
      if (kind == 'inspected') {
        final metric = path.computeMetrics().first;
        for (var distance = 0.0; distance < metric.length; distance += 8) {
          canvas.drawPath(
            metric.extractPath(distance, math.min(distance + 4, metric.length)),
            pen,
          );
        }
      } else {
        canvas.drawPath(path, pen);
      }
      final dx = forward ? -5.0 : 5.0;
      canvas.drawPath(
        Path()
          ..moveTo(end.dx + dx, end.dy - 3)
          ..lineTo(end.dx, end.dy)
          ..lineTo(end.dx + dx, end.dy + 3),
        pen,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _GraphEdges old) =>
      rects != old.rects ||
      edges != old.edges ||
      selected != old.selected ||
      line != old.line ||
      accent != old.accent ||
      inspection != old.inspection;
}
