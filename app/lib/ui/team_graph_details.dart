part of 'team_graph_view.dart';

class _GraphDetails extends StatelessWidget {
  const _GraphDetails({
    required this.graph,
    required this.selected,
    required this.onSelect,
    this.onAskRouter,
    this.onClose,
  });

  final _GraphData graph;
  final _Node selected;
  final ValueChanged<String> onSelect;
  final ValueChanged<String>? onAskRouter;
  final VoidCallback? onClose;

  @override
  Widget build(BuildContext context) {
    final taskId = selected.taskId;
    final task = graph.tasks[taskId];
    if (taskId != null &&
        task != null &&
        {
          _NodeKind.task,
          _NodeKind.attempt,
          _NodeKind.workspace,
        }.contains(selected.kind)) {
      return _TaskDetail(
        key: ValueKey((graph.model.snapshotRevision, taskId)),
        graph: graph,
        selected: selected,
        onSelect: onSelect,
        onAskRouter: onAskRouter,
        onClose: onClose,
        task: task,
        taskId: taskId,
      );
    }

    final model = graph.model;
    final isImage =
        selected.kind == _NodeKind.source && selected.data['kind'] == 'image';
    return _DetailPanel(
      title: selected.title,
      caption: selected.caption,
      onClose: onClose,
      children: [
        if (isImage)
          _SourceImage(
            key: ValueKey((model.snapshotRevision, selected.id)),
            model: model,
            id: selected.id,
            connected: model.connected,
          )
        else if (selected.kind == _NodeKind.source ||
            selected.kind == _NodeKind.artifact)
          _FileButton(node: selected, model: model),
        if (model.messages.lastWhereOrNull(
              (msg) =>
                  msg['role'] == selected.kind.name &&
                  (_text(msg['text']) != null || msg['state'] == 'failed'),
            )
            case final message?
            when selected.kind == _NodeKind.router ||
                selected.kind == _NodeKind.watchdog)
          _PublicMessage(model: model, message: message),
        if (selected.kind == _NodeKind.watchdog)
          _WatchdogRecords(graph: graph, onSelect: onSelect),
        _GraphRelations(graph: graph, selected: selected, onSelect: onSelect),
      ],
    );
  }
}

class _SourceImage extends StatefulWidget {
  const _SourceImage({
    super.key,
    required this.model,
    required this.id,
    required this.connected,
  });

  final SuperAgentTeamController model;
  final String id;
  final bool connected;

  @override
  State<_SourceImage> createState() => _SourceImageState();
}

class _SourceImageState extends State<_SourceImage> {
  late Future<Json>? _read = widget.connected
      ? widget.model.source(widget.id)
      : null;

  @override
  void didUpdateWidget(covariant _SourceImage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.model != oldWidget.model ||
        widget.connected != oldWidget.connected) {
      _read = widget.connected ? widget.model.source(widget.id) : null;
    }
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.connected) return const Text('重新连接后可查看图片。');
    return FutureBuilder<Json>(
      future: _read,
      builder: (context, snapshot) {
        if (snapshot.connectionState != ConnectionState.done) {
          return const LinearProgressIndicator(semanticsLabel: '正在读取图片');
        }
        if (snapshot.hasError) {
          return _GraphNotice(
            teamErrorText(snapshot.error!),
            onRetry: () {
              setState(() => _read = widget.model.source(widget.id));
            },
          );
        }
        final content = snapshot.data?['content'];
        return Align(
          alignment: Alignment.centerLeft,
          child: TeamImagePreview(
            key: ValueKey('team-graph-image-${widget.id}'),
            base64: content is String ? content : '',
            maxHeight: 240,
          ),
        );
      },
    );
  }
}

class _TaskDetail extends StatefulWidget {
  const _TaskDetail({
    super.key,
    required this.graph,
    required this.selected,
    required this.onSelect,
    required this.task,
    required this.taskId,
    this.onAskRouter,
    this.onClose,
  });

  final _GraphData graph;
  final _Node selected;
  final ValueChanged<String> onSelect;
  final ValueChanged<String>? onAskRouter;
  final VoidCallback? onClose;
  final Json task;
  final String taskId;

  @override
  State<_TaskDetail> createState() => _TaskDetailState();
}

class _TaskDetailState extends State<_TaskDetail> {
  late Future<Json> _read;
  String? _actionError;
  final _olderMessages = <String, Json>{};
  Object? _historyRequest;
  String? _historyError;
  bool _historyPaged = false;
  int? _historyBefore;

  SuperAgentTeamController get _model => widget.graph.model;

  @override
  void initState() {
    super.initState();
    _read = _model.task(widget.taskId);
  }

  @override
  void didUpdateWidget(covariant _TaskDetail oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_model != oldWidget.graph.model) {
      _read = _model.task(widget.taskId);
      _actionError = null;
      _olderMessages.clear();
      _historyRequest = null;
      _historyError = null;
      _historyPaged = false;
      _historyBefore = null;
    }
  }

  Future<void> _readOlderMessages(int before) async {
    if (_historyRequest != null || !_model.connected) return;
    final request = Object();
    setState(() {
      _historyRequest = request;
      _historyError = null;
    });
    final model = _model;
    try {
      final page = await model.taskHistory(widget.taskId, before: before);
      if (!mounted || !identical(_historyRequest, request)) return;
      setState(() {
        for (final row in page.messages) {
          _olderMessages.putIfAbsent(row['id'] as String, () => row);
        }
        _historyPaged = true;
        _historyBefore = page.nextBefore;
      });
    } catch (error) {
      if (mounted && identical(_historyRequest, request)) {
        setState(() => _historyError = teamErrorText(error));
      }
    } finally {
      if (mounted && identical(_historyRequest, request)) {
        setState(() => _historyRequest = null);
      }
    }
  }

  Future<void> _control(Future<Json> Function(String) action) async {
    setState(() => _actionError = null);
    final model = _model;
    try {
      await action(widget.taskId);
    } catch (error) {
      if (!mounted || model != _model) return;
      setState(() => _actionError = teamErrorText(error));
    }
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<Json>(
    // The task endpoint supplies older records outside the snapshot window.
    // Live rows take precedence when a reply and newer events cross in flight.
    future: _read,
    builder: (context, snapshot) {
      final detail = snapshot.data ?? const <String, dynamic>{};
      final graph = widget.graph;
      final selected = widget.selected;
      final taskId = widget.taskId;
      final task = widget.task;
      final status = task['status'];
      final attempts = _combine(
        detail['attempts'],
        graph.attempts[taskId] ?? [],
      )..sort(_attemptOrder);
      final attemptId = switch (selected.kind) {
        _NodeKind.attempt => selected.id,
        _NodeKind.workspace => _text(selected.data['id']),
        _ => null,
      };
      final activeAttempt = teamActiveTaskAttempt(task, attempts);
      final currentAttempt = activeAttempt ?? attempts.lastOrNull;
      final viewingEarlierRun =
          attemptId != null && attemptId != currentAttempt?['id'];
      final attempt = attemptId == null
          ? currentAttempt
          : attempts.lastWhereOrNull((item) => item['id'] == attemptId);
      final detailMessages = jsonRows(detail['messages']);
      final historyBefore = _historyPaged
          ? _historyBefore
          : detailMessages.length == teamTaskDetailMessageLimit
          ? detailMessages.last['createdSeq'] as int?
          : null;
      final messages = _combine(_olderMessages.values.toList(), [
        ...detailMessages,
        ...?graph.taskMessages[taskId],
      ])..sort(_messageOrder);
      final publicReplies = messages
          .where(
            (message) =>
                (message['role'] == 'worker' ||
                    message['role'] == 'watchdog') &&
                (_text(message['text']) != null ||
                    message['state'] == 'failed') &&
                (attemptId == null || message['attemptId'] == attemptId),
          )
          .toList();
      final latest = publicReplies.fold<Json?>(null, (last, row) {
        if (last == null) return row;
        return _int(row['updatedAt']) >= _int(last['updatedAt']) ? row : last;
      });
      final activeAttemptId = attempt?['id'];
      final runStatus = viewingEarlierRun
          ? (attempt?['status'] ?? status)
          : status;
      final summary = _text(
        attemptId == null ? task['summary'] : attempt?['summary'],
      );
      final storedError = _text(
        attemptId == null ? task['error'] : attempt?['error'],
      );
      final taskSummary = runStatus == 'failed'
          ? _text(teamFailureBodyText(summary, error: storedError))
          : summary;
      final failedDependency = attemptId == null && runStatus == 'failed'
          ? _text(task['failedDependencyId'])
          : null;
      final dependencyTitle = graph.nodes[failedDependency]?.title;
      final failedReply = publicReplies.lastWhereOrNull(
        (row) =>
            row['state'] == 'failed' &&
            row['role'] == 'worker' &&
            (activeAttemptId == null || row['attemptId'] == activeAttemptId),
      );
      final errorSource =
          storedError ??
          (taskSummary == null ? summary : null) ??
          _text(attempt?['error']);
      final failure = switch (runStatus) {
        'failed' when failedDependency != null =>
          dependencyTitle == null ? '前置工单未完成。' : '前置工单「$dependencyTitle」未完成。',
        'failed' || 'interrupted' =>
          (errorSource == null ? null : teamFailureText(errorSource)) ??
              (failedReply == null ? null : teamMessageFailure(failedReply)) ??
              (runStatus == 'failed' ? '执行结束时未收到失败原因。' : null),
        _ => null,
      };
      final operations = _combine(
        detail['operations'],
        _model.operations.where((item) => item['taskId'] == taskId),
      );
      final recovery = operations
          .where(
            (item) =>
                !viewingEarlierRun &&
                item['status'] == 'unknown' &&
                _text(item['id']) != null,
          )
          .toList();
      final artifacts =
          _combine(
                detail['artifacts'],
                _model.artifacts.where((item) => item['taskId'] == taskId),
              ).reversed
              .where(
                (item) => attemptId == null || item['attemptId'] == attemptId,
              )
              .toList()
            ..sort(
              (a, b) => _int(b['createdAt']).compareTo(_int(a['createdAt'])),
            );
      final alerts = _model.alerts.where(
        (item) =>
            item['taskId'] == taskId &&
            (attemptId == null || item['attemptId'] == attemptId),
      );
      final currentAlert = status == 'running' && runStatus == 'running'
          ? alerts.lastWhereOrNull(
              (item) =>
                  (item['attemptId'] == null ||
                      item['attemptId'] == activeAttemptId) &&
                  _int(item['at'], _int(attempt?['lastProgressAt'])) >=
                      _int(attempt?['lastProgressAt']),
            )
          : null;
      final files = <String>{
        ..._strings(task['sourceIds']),
        ..._strings(task['inputArtifactIds']),
      };
      final used = <String>{};
      for (final edge in _model.edges) {
        if (edge['to'] != taskId &&
            (activeAttemptId == null || edge['to'] != activeAttemptId)) {
          continue;
        }
        if (_text(edge['from']) case final id?) {
          if (edge['kind'] == 'provided') files.add(id);
          if (edge['kind'] == 'consumes') used.add(id);
        }
      }
      final references = {...files, ...used};
      final childResults = <_Node>[
        for (final id in references)
          if (graph.nodes[id] case final node? when node.kind == _NodeKind.task)
            node,
      ];
      final fileReferences = references.where(
        (id) => graph.nodes[id]?.kind != _NodeKind.task,
      );
      final busy = _model.isTaskBusy(taskId);
      final canPause =
          !viewingEarlierRun && (status == 'queued' || status == 'running');
      final canResume =
          !viewingEarlierRun &&
          (status == 'paused' || status == 'failed') &&
          !operations.any(
            (item) =>
                item['status'] == 'pending' || item['status'] == 'unknown',
          );
      final actionsEnabled = _model.connected && _model.available && !busy;
      final title = _taskTitle(task);
      final reference = _text(task['title']) == null
          ? '任务编号 $taskId'
          : graph.tasks.values.any(
              (other) =>
                  other['id'] != taskId &&
                  _taskTitle(other).trim() == title.trim(),
            )
          ? '「$title」（任务编号 $taskId）'
          : '「$title」';

      final profile = asJsonMap(task['profile']);
      final instructions = _text(task['instructions']);
      final waitingFor = !viewingEarlierRun && status == 'queued'
          ? _strings(task['dependencies'])
                .where((id) => graph.tasks[id]?['status'] != 'completed')
                .firstOrNull
          : null;
      final upstreamId = failedDependency ?? waitingFor;
      final upstream = graph.nodes[upstreamId]?.title;
      final outputName = _text(task['outputName']);
      final latestArtifact =
          artifacts.where((item) => item['name'] == outputName).firstOrNull ??
          artifacts.firstOrNull;
      final hasResult = runStatus == 'completed' && latestArtifact != null;
      final pause = canPause
          ? _TaskControl(
              key: ValueKey('team-graph-pause-$taskId'),
              onPressed: actionsEnabled
                  ? () => _control(_model.pauseTask)
                  : null,
              icon: 'pause',
              label: '暂停',
              primary: upstream == null && !hasResult && recovery.isEmpty,
            )
          : null;
      final latestBody = latest == null ? null : _text(teamMessageBody(latest));
      final showSummary =
          taskSummary != null &&
          taskSummary.trim() != latestBody?.trim() &&
          (runStatus == 'completed' || latest == null);
      final latestAttempt = latest == null
          ? -1
          : attempts.indexWhere((item) => item['id'] == latest['attemptId']);
      final activityLabel = [
        if (latest?['role'] == 'watchdog') '巡检',
        if (latestAttempt >= 0 &&
            attemptId == null &&
            latest?['attemptId'] != activeAttemptId)
          '第 ${latestAttempt + 1} 次执行',
      ];
      final currentAlertText = currentAlert == null
          ? null
          : '巡检 · ${_alertTitle(currentAlert)}';
      final alertReply =
          currentAlert != null &&
          latest?['id'] == "watch-${currentAlert['id']}" &&
          latestBody == _text(currentAlert['evidence']);
      final artifactRun = attempts.indexWhere(
        (item) => item['id'] == latestArtifact?['attemptId'],
      );
      final artifactCaption =
          attemptId == null &&
              artifactRun >= 0 &&
              latestArtifact?['attemptId'] != activeAttemptId
          ? '第 ${artifactRun + 1} 次执行'
          : null;
      final recordKey = 'team-graph-run-$taskId-${attemptId ?? 'latest'}';
      final runOrdinal = attempt == null ? null : attempts.indexOf(attempt) + 1;
      final receipts = operations.reversed.where(
        (item) =>
            item['status'] != 'unknown' &&
            (attemptId == null || item['attemptId'] == attemptId),
      );
      return _DetailPanel(
        title: graph.nodes[taskId]?.title ?? title,
        onClose: widget.onClose,
        children: [
          _TaskStage(
            label: teamTaskActivityLabel(
              runStatus,
              viewingEarlierRun ? attempt : activeAttempt,
            ),
            status: runStatus,
            attemptLabel: attemptId != null && runOrdinal != null
                ? _attemptTitle(runOrdinal)
                : null,
          ),
          if (failure != null)
            _TaskNotice(failure, color: context.colors.danger)
          else if (waitingFor != null)
            _TaskNotice(
              upstream == null ? '等待前置工单完成。' : '等待「$upstream」完成。',
              color: context.colors.ink2,
            )
          else if (!viewingEarlierRun &&
              status == 'needs_recovery' &&
              recovery.isEmpty)
            _TaskNotice('等待后台更新核实结果。', color: context.colors.warning)
          else if (!viewingEarlierRun &&
              status == 'paused' &&
              !canResume &&
              recovery.isEmpty)
            _TaskNotice('等待操作返回结果。', color: context.colors.warning)
          else if (currentAlertText != null)
            _TaskNotice(currentAlertText, color: context.colors.warning),
          if (!viewingEarlierRun &&
              status == 'failed' &&
              !canResume &&
              recovery.isEmpty)
            _DetailLine('重试', '等待操作结果返回'),
          if (recovery.firstOrNull case final operation?)
            _RecoveryCard(
              operationId: _text(operation['id'])!,
              operation: operation,
              model: _model,
              primary: true,
            )
          else if (canResume)
            Align(
              alignment: Alignment.centerLeft,
              child: _TaskControl(
                key: ValueKey('team-graph-resume-$taskId'),
                onPressed: actionsEnabled
                    ? () => _control(_model.resumeTask)
                    : null,
                icon: 'play',
                label: status == 'failed' ? '重试任务' : '继续',
              ),
            )
          else if (upstream != null && !hasResult)
            Align(
              alignment: Alignment.centerLeft,
              child: _TaskControl(
                icon: 'branch',
                label: '查看前置工单',
                onPressed: () => widget.onSelect(upstreamId!),
              ),
            )
          else if (pause != null && !hasResult)
            Align(alignment: Alignment.centerLeft, child: pause)
          else if (viewingEarlierRun && !hasResult)
            Align(
              alignment: Alignment.centerLeft,
              child: _TaskControl(
                icon: 'left',
                label: '查看当前工单',
                onPressed: () => widget.onSelect(taskId),
              ),
            ),
          if (busy) Semantics(liveRegion: true, child: const Text('正在提交')),
          if (_actionError case final error?) _GraphNotice(error),
          if (latestArtifact != null)
            _DetailSection(
              title: '交付成果',
              children: [
                _FileButton(
                  node: _artifactNode(latestArtifact),
                  model: _model,
                  primary: hasResult && recovery.isEmpty,
                  caption: artifactCaption,
                ),
              ],
            ),
          if (showSummary)
            _DetailSection(
              title: runStatus == 'completed' ? '结果小结' : '任务小结',
              children: [_TaskSummary(text: taskSummary)],
            ),
          if (latest != null)
            _DetailSection(
              title: '最近活动',
              children: [
                _PublicMessage(
                  model: _model,
                  message: latest,
                  shownFailure: failure,
                  hidePreview: alertReply,
                  attemptLabel: activityLabel.isEmpty
                      ? null
                      : activityLabel.join(' · '),
                  previewLines: 2,
                  primary:
                      runStatus == 'completed' &&
                      latestArtifact == null &&
                      latest['role'] == 'worker',
                ),
              ],
            )
          else if (_stamp(attempt?['lastActivityAt'] ?? task['updatedAt'])
              case final updated?)
            _DetailLine('最近活动', updated.short, tooltip: updated.exact),
          if (widget.onAskRouter case final ask? when !viewingEarlierRun)
            Align(
              alignment: Alignment.centerLeft,
              child: _GraphAction(
                key: const ValueKey('team-graph-ask-router'),
                onPressed: () => ask('$reference进展如何？请引用执行者的原话。'),
                icon: 'chat',
                label: '问总协调',
              ),
            ),
          if (recovery.length > 1)
            _GraphDisclosure(
              storageKey: '$recordKey-recovery',
              icon: 'shield',
              label: '其他待核实操作（${recovery.length - 1}）',
              child: _DetailGroup(
                children: [
                  for (final operation in recovery.skip(1))
                    _RecoveryCard(
                      operationId: _text(operation['id'])!,
                      operation: operation,
                      model: _model,
                      primary: false,
                    ),
                ],
              ),
            ),
          if (artifacts.length > 1)
            _GraphDisclosure(
              storageKey: '$recordKey-other-artifacts',
              icon: 'file',
              label: '其他成果（${artifacts.length - 1}）',
              child: _DetailGroup(
                children: [
                  for (final artifact in artifacts)
                    if (artifact != latestArtifact)
                      _FileButton(node: _artifactNode(artifact), model: _model),
                ],
              ),
            ),
          if (instructions != null)
            _GraphDisclosure(
              storageKey: 'team-graph-instructions-$taskId',
              icon: 'file',
              label: '工单要求',
              child: SelectionArea(child: Text(instructions)),
            ),
          if (references.isNotEmpty)
            _GraphDisclosure(
              storageKey: '$recordKey-inputs',
              icon: 'attach',
              label: '资料与子工单',
              child: _DetailGroup(
                children: [
                  if (childResults.isNotEmpty) ...[
                    const _DetailHeading('子工单结果'),
                    for (final child in childResults)
                      _GraphAction(
                        key: ValueKey('team-graph-child-result-${child.id}'),
                        icon: 'branch',
                        label: child.title,
                        onPressed: () => widget.onSelect(child.id),
                      ),
                  ],
                  if (fileReferences.isNotEmpty) ...[
                    const _DetailHeading('来源文件'),
                    for (final (index, id) in fileReferences.indexed)
                      if (graph.nodes[id] case final file?
                          when file.kind == _NodeKind.source ||
                              file.kind == _NodeKind.artifact)
                        _FileButton(
                          node: file,
                          model: _model,
                          caption: used.contains(id) ? '实际使用' : '已提供',
                        )
                      else
                        _GraphAction(
                          key: ValueKey('team-graph-reference-$id'),
                          icon: 'attach',
                          label: '查看资料 ${index + 1}',
                          onPressed: _model.connected
                              ? () => _openRecord(
                                  context,
                                  '资料 ${index + 1}',
                                  () => _readFileRecord(
                                    _model,
                                    id,
                                    artifact: null,
                                  ),
                                )
                              : null,
                        ),
                  ],
                ],
              ),
            ),
          if (publicReplies.length > 1 || historyBefore != null)
            _GraphDisclosure(
              storageKey: 'team-graph-replies-$taskId-${attemptId ?? 'all'}',
              icon: 'chat',
              label: latest == null ? '公开回复' : '较早的公开回复',
              child: _DetailGroup(
                children: [
                  for (final row in publicReplies.reversed)
                    if (row != latest)
                      _PublicMessage(
                        model: _model,
                        message: row,
                        attemptLabel: row['role'] == 'watchdog' ? '巡检' : null,
                        previewLines: 2,
                      ),
                  if (_historyError case final error?) _GraphNotice(error),
                  if (historyBefore != null)
                    _GraphAction(
                      key: ValueKey('team-graph-task-history-$taskId'),
                      icon: 'clock',
                      label: _historyRequest != null
                          ? '正在读取较早回复…'
                          : _historyError == null
                          ? '查看更早回复'
                          : '重新读取较早回复',
                      onPressed: _historyRequest != null || !_model.connected
                          ? null
                          : () => _readOlderMessages(historyBefore),
                    ),
                ],
              ),
            ),
          if (alerts.isNotEmpty)
            _GraphDisclosure(
              storageKey: '$recordKey-alerts',
              icon: 'eye',
              label: '巡检提醒',
              child: _AlertList(
                alerts: alerts,
                graph: graph,
                onSelect: widget.onSelect,
              ),
            ),
          _GraphDisclosure(
            storageKey: recordKey,
            icon: 'clock',
            label: '运行记录',
            child: _DetailGroup(
              children: [
                if (runOrdinal != null && attemptId == null)
                  _DetailHeading(_attemptTitle(runOrdinal)),
                if (attempt != null &&
                    attemptId == null &&
                    attempt['status'] != status)
                  _DetailLine('执行状态', _attemptStatus(attempt)),
                if (_stamp(attempt?['lastActivityAt']) case final updated?
                    when latest != null &&
                        attempt?['lastActivityAt'] != latest['updatedAt'])
                  _DetailLine('执行活动', updated.short, tooltip: updated.exact),
                if (_stamp(attempt?['lastProgressAt']) case final updated?
                    when attempt?['lastProgressAt'] !=
                        attempt?['lastActivityAt'])
                  _DetailLine('最后进度', updated.short, tooltip: updated.exact),
                if (attempts.length > 1)
                  Wrap(
                    spacing: 6,
                    runSpacing: 4,
                    children: [
                      for (final (index, run) in attempts.indexed)
                        if (_text(run['id']) case final id?
                            when graph.nodes.containsKey(id))
                          _GraphAction(
                            key: ValueKey('team-graph-history-$id'),
                            icon: activeAttemptId == id ? 'check' : 'clock',
                            label:
                                '第 ${index + 1} 次 · ${_status(run['status'])}',
                            onPressed: () => widget.onSelect(id),
                          ),
                    ],
                  ),
                if (receipts.isNotEmpty) ...[
                  const _DetailHeading('操作回执'),
                  for (final operation in receipts) ...[
                    _DetailLine(
                      _operationTitle(operation),
                      switch (operation['status']) {
                        'pending' => '等待回执',
                        'applied' => '已确认执行',
                        'not_applied' => '已确认未执行',
                        _ => '状态未知',
                      },
                    ),
                    if (_text(operation['evidence']) case final evidence?)
                      Text(evidence),
                  ],
                ],
                _GraphRelations(
                  graph: graph,
                  selected: selected,
                  onSelect: widget.onSelect,
                  storageKey: '$recordKey-relations',
                  exclude: {
                    ...references,
                    for (final artifact in artifacts) artifact['id'],
                    for (final run in attempts) run['id'],
                    if (upstream != null && !canResume) upstreamId,
                  },
                ),
                _TaskTechnicalInfo(
                  graph: graph,
                  storageKey: '$recordKey-technical',
                  taskId: taskId,
                  attempt: attempt,
                  profile: profile,
                  missingReferences: fileReferences.where(
                    (id) => !graph.nodes.containsKey(id),
                  ),
                ),
              ],
            ),
          ),
          if (pause != null && upstream != null)
            Align(alignment: Alignment.centerLeft, child: pause),
          if (viewingEarlierRun && hasResult)
            Align(
              alignment: Alignment.centerLeft,
              child: _GraphAction(
                icon: 'left',
                label: '查看当前工单',
                onPressed: () => widget.onSelect(taskId),
              ),
            ),
          if (snapshot.hasError)
            _GraphNotice(
              teamErrorText(snapshot.error!),
              onRetry: () {
                setState(() => _read = _model.task(taskId));
              },
            ),
        ],
      );
    },
  );
}

class _TaskStage extends StatelessWidget {
  const _TaskStage({
    required this.label,
    required this.status,
    this.attemptLabel,
  });

  final String label;
  final Object? status;
  final String? attemptLabel;

  @override
  Widget build(BuildContext context) {
    final color = _statusColor(context, status);
    final metadata = attemptLabel;
    return Semantics(
      liveRegion: true,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 7),
            child: DecoratedBox(
              decoration: BoxDecoration(color: color, shape: BoxShape.circle),
              child: const SizedBox.square(dimension: 7),
            ),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Wrap(
              spacing: 8,
              runSpacing: 3,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(label, style: context.text.titleSmall),
                if (metadata != null)
                  Text(
                    metadata,
                    style: context.text.bodySmall?.copyWith(
                      color: context.colors.ink2,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _TaskNotice extends StatelessWidget {
  const _TaskNotice(this.message, {required this.color});

  final String message;
  final Color color;

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: DecoratedBox(
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.08),
        border: BorderDirectional(start: BorderSide(color: color, width: 2)),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
        child: Text(message, style: context.text.bodySmall),
      ),
    ),
  );
}

class _TaskControl extends StatelessWidget {
  const _TaskControl({
    super.key,
    required this.icon,
    required this.label,
    required this.onPressed,
    this.primary = true,
  });

  final String icon, label;
  final VoidCallback? onPressed;
  final bool primary;

  @override
  Widget build(BuildContext context) => TextButton.icon(
    onPressed: onPressed,
    style: shellButtonStyle(
      context,
      primary ? ShellButtonKind.primary : ShellButtonKind.ghost,
      small: !primary,
    ),
    icon: ProtoIcon(icon, size: 15),
    label: Text(label),
  );
}

class _DetailSection extends StatelessWidget {
  const _DetailSection({required this.title, required this.children});

  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      border: Border(top: BorderSide(color: context.colors.border)),
    ),
    child: Padding(
      padding: const EdgeInsets.only(top: 7),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 5,
        children: [
          Semantics(
            header: true,
            child: Text(
              title,
              style: context.text.bodySmall?.copyWith(
                color: context.colors.ink2,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          ...children,
        ],
      ),
    ),
  );
}

class _TaskSummary extends StatelessWidget {
  const _TaskSummary({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    const maxLines = 3;
    final style = DefaultTextStyle.of(context).style;
    return LayoutBuilder(
      builder: (context, constraints) {
        final painter = TextPainter(
          text: TextSpan(text: text, style: style),
          textDirection: Directionality.of(context),
          textScaler: MediaQuery.textScalerOf(context),
          maxLines: maxLines,
          ellipsis: '…',
        )..layout(maxWidth: constraints.maxWidth);
        final hasMore = painter.didExceedMaxLines;
        painter.dispose();
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(text, maxLines: maxLines, overflow: TextOverflow.ellipsis),
            if (hasMore)
              _GraphAction(
                icon: 'file',
                label: '查看完整小结',
                onPressed: () => _openRecord(
                  context,
                  '任务小结',
                  () async => (
                    text: text,
                    imageBase64: null,
                    details: const <String>[],
                    sources: const <_RecordSource>[],
                  ),
                ),
              ),
          ],
        );
      },
    );
  }
}

class _TaskTechnicalInfo extends StatelessWidget {
  const _TaskTechnicalInfo({
    required this.graph,
    required this.storageKey,
    required this.taskId,
    required this.attempt,
    required this.profile,
    required this.missingReferences,
  });

  final _GraphData graph;
  final String storageKey, taskId;
  final Json? attempt;
  final Json profile;
  final Iterable<String> missingReferences;

  @override
  Widget build(BuildContext context) {
    final configured = _text(profile['model']);
    final model = _text(attempt?['model']);
    final actual = model == 'pending' ? null : model;
    final sameModel = configured != null && configured == actual;
    final configuredName = graph.friendlyModel(configured);
    final actualName = graph.friendlyModel(actual);
    return _GraphDisclosure(
      storageKey: storageKey,
      icon: 'info',
      label: '技术信息',
      child: SelectionArea(
        child: _DetailGroup(
          children: [
            if (sameModel) ...[
              if (configuredName != null && configuredName != configured)
                _DetailLine('执行模型', configuredName),
              _DetailLine('模型编号', configured),
            ] else ...[
              if (configuredName != null && configuredName != configured)
                _DetailLine('指定模型', configuredName),
              if (configured != null) _DetailLine('指定模型编号', configured),
              if (actualName != null && actualName != actual)
                _DetailLine('实际模型', actualName),
              if (actual != null) _DetailLine('实际模型编号', actual),
            ],
            if (_text(profile['reasoningEffort']) case final effort?)
              _DetailLine('思考深度', effort),
            if (profile['contextTokens'] case final int budget)
              _DetailLine('上下文预算', '$budget token'),
            if (_text(attempt?['tool']) case final tool?)
              _DetailLine('工具名称', tool),
            if (_text(attempt?['workspace']) case final workspace?)
              _DetailLine('工作区路径', workspace),
            _DetailLine('任务编号', taskId),
            if (_text(attempt?['id']) case final id?) _DetailLine('执行编号', id),
            for (final reference in missingReferences)
              _DetailLine('资料编号', reference),
          ],
        ),
      ),
    );
  }
}

List<Json> _combine(Object? fromRead, Iterable<Json> fromLive) =>
    <String, Json>{
      for (final row in [...jsonRows(fromRead), ...fromLive])
        ?_text(row['id']): row,
    }.values.toList();

_Node _artifactNode(Json artifact) => (
  id: _text(artifact['id'])!,
  kind: _NodeKind.artifact,
  title: _text(artifact['name']) ?? '交付成果',
  caption: '版本 ${_int(artifact['version'], 1)}',
  taskId: _text(artifact['taskId']),
  data: artifact,
);

class _DetailPanel extends StatelessWidget {
  const _DetailPanel({
    required this.title,
    required this.children,
    this.caption,
    this.onClose,
  });

  final String title;
  final String? caption;
  final VoidCallback? onClose;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Row(
        children: [
          Expanded(
            child: Semantics(
              header: true,
              child: Tooltip(
                message: title,
                excludeFromSemantics: true,
                child: Text(
                  title,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: context.text.titleMedium?.copyWith(fontSize: 15.5),
                ),
              ),
            ),
          ),
          if (onClose != null)
            IconButton(
              key: const ValueKey('team-graph-close-inspector'),
              tooltip: '收起详情',
              onPressed: onClose,
              style: IconButton.styleFrom(
                fixedSize: const Size.square(32),
                minimumSize: const Size.square(32),
                padding: EdgeInsets.zero,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              icon: ProtoIcon('x', size: 14, color: context.colors.muted),
            ),
        ],
      ),
      if (caption case final text?)
        Padding(
          padding: const EdgeInsets.only(top: 3),
          child: Text(
            text,
            style: context.text.bodySmall?.copyWith(
              color: context.colors.muted,
            ),
          ),
        ),
      for (final child in children)
        Padding(padding: const EdgeInsets.only(top: 8), child: child),
    ],
  );
}

class _DetailGroup extends StatelessWidget {
  const _DetailGroup({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    spacing: 5,
    children: children,
  );
}

class _DetailHeading extends StatelessWidget {
  const _DetailHeading(this.title);

  final String title;

  @override
  Widget build(BuildContext context) =>
      Semantics(header: true, child: ShellSectionLabel(title, top: 7));
}

class _DetailLine extends StatelessWidget {
  const _DetailLine(this.label, this.value, {this.tooltip});

  final String label, value;
  final String? tooltip;

  @override
  Widget build(BuildContext context) {
    final line = Text.rich(
      TextSpan(
        children: [
          TextSpan(
            text: '$label · ',
            style: TextStyle(color: context.colors.ink2),
          ),
          TextSpan(text: value),
        ],
      ),
      style: context.text.bodySmall,
    );
    return tooltip == null
        ? line
        : Tooltip(message: tooltip, excludeFromSemantics: true, child: line);
  }
}

String _messageExcerpt(String text) {
  // A streamed reply can be long. The record reader retains the whole body.
  final prefix = text.characters.take(1200).toString();
  return md.Document(
        extensionSet: md.ExtensionSet.gitHubFlavored,
        encodeHtml: false,
      )
      .parse(prefix)
      .map((node) => _excerptText(node).trim())
      .where((line) => line.isNotEmpty)
      .join('\n');
}

String _excerptText(md.Node node) {
  if (node is! md.Element) return node.textContent;
  if (node.tag == 'img') return node.attributes['alt'] ?? '';
  if (node.tag == 'br') return '\n';
  final separator = switch (node.tag) {
    'blockquote' || 'ol' || 'ul' || 'table' || 'tbody' || 'thead' => '\n',
    'tr' => ' ',
    _ => '',
  };
  return node.children?.map(_excerptText).join(separator) ?? '';
}

class _PublicMessage extends StatelessWidget {
  const _PublicMessage({
    required this.model,
    required this.message,
    this.attemptLabel,
    this.shownFailure,
    this.previewLines = 6,
    this.hidePreview = false,
    this.primary = false,
  });

  final SuperAgentTeamController model;
  final Json message;
  final String? attemptLabel, shownFailure;
  final int previewLines;
  final bool hidePreview, primary;

  @override
  Widget build(BuildContext context) {
    final body = hidePreview ? '' : _messageExcerpt(teamMessageBody(message));
    final failure = teamMessageFailure(message);
    final state = switch (message['state']) {
      'streaming' => '正在输出',
      'failed' => '输出失败',
      'interrupted' => '输出已中断',
      _ => null,
    };
    final stamp = _stamp(message['updatedAt']);
    final metadata = [?attemptLabel, ?state, ?stamp?.short];
    final header = Text(
      metadata.join(' · '),
      style: context.text.bodySmall?.copyWith(color: context.colors.ink2),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (metadata.isNotEmpty)
          stamp == null
              ? header
              : Tooltip(
                  message: stamp.exact,
                  excludeFromSemantics: true,
                  child: header,
                ),
        if (body.isNotEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 5),
            child: Text(
              body,
              maxLines: previewLines,
              overflow: TextOverflow.ellipsis,
            ),
          ),
        if (failure != null && failure != shownFailure)
          Text(failure, style: TextStyle(color: context.colors.danger)),
        if (_text(message['id']) case final id?)
          _TaskControl(
            key: ValueKey('team-graph-message-$id'),
            onPressed: model.connected
                ? () => _openRecord(context, '公开原话', () async {
                    final row = await model.message(id);
                    return (
                      text: teamMessageRecordText(row),
                      imageBase64: null,
                      details: const <String>[],
                      sources: const <_RecordSource>[],
                    );
                  })
                : null,
            icon: 'chat',
            label: '查看原话',
            primary: primary,
          ),
      ],
    );
  }
}

class _FileButton extends StatelessWidget {
  const _FileButton({
    required this.node,
    required this.model,
    this.caption,
    this.primary = false,
  });

  final _Node node;
  final SuperAgentTeamController model;
  final String? caption;
  final bool primary;

  @override
  Widget build(BuildContext context) {
    final artifact = node.kind == _NodeKind.artifact;
    final version = artifact ? ' · 版本 ${_int(node.data['version'], 1)}' : '';
    final label =
        '${primary ? '打开 ' : ''}${node.title}$version${caption == null ? '' : ' · $caption'}';
    return Align(
      alignment: Alignment.centerLeft,
      child: Tooltip(
        message: label,
        excludeFromSemantics: true,
        child: TextButton.icon(
          key: ValueKey(
            'team-graph-${artifact ? 'artifact' : 'source'}-${node.id}',
          ),
          onPressed: model.connected
              ? () => _openRecord(
                  context,
                  node.title,
                  () => _readFileRecord(model, node.id, artifact: artifact),
                )
              : null,
          icon: ProtoIcon(_nodeIcon(node.kind), size: 15),
          label: Text(label, maxLines: 2, overflow: TextOverflow.ellipsis),
          style: shellButtonStyle(
            context,
            primary ? ShellButtonKind.primary : ShellButtonKind.ghost,
            small: !primary,
          ).copyWith(alignment: Alignment.centerLeft),
        ),
      ),
    );
  }
}

extension _FindLast<T> on Iterable<T> {
  T? lastWhereOrNull(bool Function(T) matches) {
    T? found;
    for (final element in this) {
      if (matches(element)) found = element;
    }
    return found;
  }
}

class _GraphRelations extends StatelessWidget {
  const _GraphRelations({
    required this.graph,
    required this.selected,
    required this.onSelect,
    this.storageKey,
    this.exclude = const {},
  });

  final _GraphData graph;
  final _Node selected;
  final ValueChanged<String> onSelect;
  final String? storageKey;
  final Set<Object?> exclude;

  @override
  Widget build(BuildContext context) {
    final relationships = <Widget>[];
    for (final edge in graph.model.edges) {
      final outward = edge['from'] == selected.id;
      if (!outward && edge['to'] != selected.id) continue;
      final label = _edgeLabel(edge['kind']);
      final other = graph.nodes[edge[outward ? 'to' : 'from']];
      if (other == null || label == null || exclude.contains(other.id)) {
        continue;
      }
      relationships.add(
        TextButton.icon(
          onPressed: () => onSelect(other.id),
          icon: ProtoIcon(outward ? 'right' : 'left', size: 15),
          label: Text('$label${outward ? '至' : '来自'} · ${other.title}'),
          style: shellButtonStyle(
            context,
            ShellButtonKind.ghost,
            small: true,
          ).copyWith(alignment: Alignment.centerLeft),
        ),
      );
    }
    if (relationships.isEmpty) return const SizedBox.shrink();
    if (storageKey case final key?) {
      return _GraphDisclosure(
        storageKey: key,
        icon: 'branch',
        label: '关联记录',
        child: _DetailGroup(children: relationships),
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [const _DetailHeading('关联记录'), ...relationships],
    );
  }
}

class _WatchdogRecords extends StatelessWidget {
  const _WatchdogRecords({required this.graph, required this.onSelect});

  final _GraphData graph;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context) {
    final alerts = graph.model.alerts;
    final alerted = {for (final alert in alerts) alert['taskId']};
    final attention = <_Node>[
      for (final id in graph.orderedTaskIds)
        if (!alerted.contains(id) &&
            (graph.tasks[id]?['status'] == 'failed' ||
                graph.tasks[id]?['status'] == 'needs_recovery'))
          graph.nodes[id]!,
    ];
    if (alerts.isEmpty && attention.isEmpty) return const Text('暂无巡检提醒');

    return _DetailGroup(
      children: [
        if (alerts.isNotEmpty)
          DetailsPanelCard(
            icon: 'eye',
            title: '巡检提醒',
            child: _AlertList(alerts: alerts, graph: graph, onSelect: onSelect),
          ),
        if (attention.isNotEmpty)
          DetailsPanelCard(
            icon: 'file',
            title: '需要关注的工单',
            child: _DetailGroup(
              children: [
                for (final task in attention)
                  Align(
                    alignment: Alignment.centerLeft,
                    child: _GraphAction(
                      key: ValueKey('team-graph-watchdog-task-${task.id}'),
                      icon: 'right',
                      label: '${task.title} · ${_status(task.data['status'])}',
                      onPressed: () => onSelect(task.id),
                    ),
                  ),
              ],
            ),
          ),
      ],
    );
  }
}

class _AlertList extends StatelessWidget {
  const _AlertList({
    required this.alerts,
    required this.graph,
    required this.onSelect,
  });

  final Iterable<Json> alerts;
  final _GraphData graph;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      for (final alert in alerts.toList().reversed) ...[
        Text(_alertTitle(alert), style: context.text.titleSmall),
        if (_stamp(alert['at']) case final stamp?)
          Tooltip(
            message: stamp.exact,
            excludeFromSemantics: true,
            child: Text(stamp.short, style: context.text.bodySmall),
          ),
        if (_text(alert['evidence']) case final evidence?) Text(evidence),
        if (graph.nodes[alert['attemptId']] ?? graph.nodes[alert['taskId']]
            case final node?)
          TextButton(
            onPressed: () => onSelect(node.id),
            child: Text('查看${node.title}'),
          ),
      ],
    ],
  );
}

String _alertTitle(Json alert) => switch (alert['kind']) {
  'repeated_operation' => '重复操作',
  'no_progress' => '进度长时间未更新',
  'budget' => '已达执行预算',
  'state_conflict' => '执行状态冲突',
  _ => '巡检提醒',
};

typedef _RecordContent = ({
  String text,
  String? imageBase64,
  List<String> details,
  List<_RecordSource> sources,
});

class _RecordSource {
  const _RecordSource({
    required this.id,
    required this.title,
    required this.load,
  });

  final String id, title;
  final Future<_RecordContent> Function() load;
}

Future<_RecordContent> _readFileRecord(
  SuperAgentTeamController model,
  String id, {
  required bool? artifact,
}) async {
  if (artifact == null) {
    try {
      return await _readFileRecord(model, id, artifact: false);
    } on CoreException catch (error) {
      if (error.code != 'not_found') rethrow;
      return _readFileRecord(model, id, artifact: true);
    }
  }
  final reply = await (artifact ? model.artifact(id) : model.source(id));
  final metadata = asJsonMap(reply[artifact ? 'artifact' : 'source']);
  final sources = <_RecordSource>[];
  if (artifact) {
    final sourceOrdinals = teamSourceOrdinals(model.sources);
    for (final inputId in _strings(metadata['consumes']).toSet()) {
      if (inputId == id) continue;
      final input = model.sources
          .where((row) => row['id'] == inputId)
          .firstOrNull;
      final output = model.artifacts
          .where((row) => row['id'] == inputId)
          .firstOrNull;
      final isArtifact = input != null
          ? false
          : output != null
          ? true
          : null;
      sources.add(
        _RecordSource(
          id: inputId,
          title: teamSourceLabel(
            _text((input ?? output)?['name']) ?? inputId,
            sourceOrdinals[inputId],
          ),
          load: () => _readFileRecord(model, inputId, artifact: isArtifact),
        ),
      );
    }
  }
  final isImage = !artifact && metadata['kind'] == 'image';
  return (
    text: isImage ? '' : (reply['content'] as String? ?? ''),
    imageBase64: isImage ? (reply['content'] as String? ?? '') : null,
    details: [
      if (metadata['mimeType'] case final String mime) '类型 · $mime',
      if (metadata['version'] case final int version) '版本 $version',
      if (artifact && _text(metadata['path']) != null)
        '登记路径 · ${metadata['path']}',
      if (_text(metadata['digest']) case final digest?) 'SHA-256 · $digest',
    ],
    sources: sources,
  );
}

Future<void> _openRecord(
  BuildContext context,
  String title,
  Future<_RecordContent> Function() load,
) => showDialog<void>(
  context: context,
  builder: (context) => _RecordDialog(title: title, load: load),
);

class _RecordDialog extends StatefulWidget {
  const _RecordDialog({required this.title, required this.load});

  final String title;
  final Future<_RecordContent> Function() load;

  @override
  State<_RecordDialog> createState() => _RecordDialogState();
}

class _RecordDialogState extends State<_RecordDialog> {
  late var _request = widget.load();

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.title),
    scrollable: true,
    content: SizedBox(
      width: 540,
      child: FutureBuilder<_RecordContent>(
        future: _request,
        builder: (context, snapshot) {
          if (snapshot.hasError) {
            return _GraphNotice(
              teamErrorText(snapshot.error!),
              onRetry: () {
                setState(() => _request = widget.load());
              },
            );
          }
          final record = snapshot.data;
          if (record == null) {
            return const Center(
              child: CircularProgressIndicator(semanticsLabel: '正在读取记录'),
            );
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (record.imageBase64 case final encoded?)
                TeamImagePreview(base64: encoded, maxHeight: 360)
              else
                SelectableText(record.text.isEmpty ? '空文件或空白记录' : record.text),
              if (record.sources.isNotEmpty) ...[
                const ShellSectionLabel('使用的资料', top: 12),
                Wrap(
                  spacing: 5,
                  runSpacing: 4,
                  children: [
                    for (final source in record.sources)
                      _GraphAction(
                        key: ValueKey('team-graph-consumed-${source.id}'),
                        icon: 'attach',
                        label: source.title,
                        onPressed: () =>
                            _openRecord(context, source.title, source.load),
                      ),
                  ],
                ),
              ],
              if (record.details.isNotEmpty)
                _GraphDisclosure(
                  storageKey: 'team-graph-file-info',
                  icon: 'info',
                  label: '文件信息',
                  child: SelectionArea(
                    child: _DetailGroup(
                      children: [
                        for (final line in record.details)
                          Text(line, style: context.text.bodySmall),
                      ],
                    ),
                  ),
                ),
            ],
          );
        },
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.of(context).pop(),
        child: const Text('关闭'),
      ),
    ],
  );
}

class _RecoveryCard extends StatelessWidget {
  const _RecoveryCard({
    required this.operationId,
    required this.operation,
    required this.model,
    required this.primary,
  });

  final String operationId;
  final Json operation;
  final SuperAgentTeamController model;
  final bool primary;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Text(_operationTitle(operation), style: context.text.titleSmall),
      if (_recoveryEvidence(operation) case final evidence?)
        Text(evidence, maxLines: 2, overflow: TextOverflow.ellipsis),
      _TaskControl(
        key: ValueKey('team-graph-recovery-$operationId'),
        onPressed: model.connected && !model.isOperationBusy(operationId)
            ? () {
                showDialog<void>(
                  context: context,
                  builder: (context) => _RecoveryDialog(
                    operationId: operationId,
                    operation: operation,
                    model: model,
                  ),
                );
              }
            : null,
        icon: 'check',
        label: '核实这项操作',
        primary: primary,
      ),
    ],
  );
}

String? _recoveryEvidence(Json operation) => switch (operation['evidence']) {
  'No receipt recorded before restart' => '重启前没有收到操作回执。',
  'Attempt stopped before a receipt was recorded' => '执行停止前没有收到操作回执。',
  final String evidence => _text(evidence),
  _ => null,
};

String _operationTitle(Json operation) {
  final kind = switch (operation['kind']) {
    'artifact.write' => '写入成果',
    _ => '操作',
  };
  final target = _text(operation['target']);
  return target == null ? kind : '$kind · $target';
}

class _RecoveryDialog extends StatefulWidget {
  const _RecoveryDialog({
    required this.operationId,
    required this.operation,
    required this.model,
  });

  final String operationId;
  final Json operation;
  final SuperAgentTeamController model;

  @override
  State<_RecoveryDialog> createState() => _RecoveryDialogState();
}

class _RecoveryDialogState extends State<_RecoveryDialog> {
  final _form = GlobalKey<FormState>();
  final _evidence = TextEditingController();
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _evidence.dispose();
    super.dispose();
  }

  Future<void> _submit(String outcome) async {
    if (_saving || !_form.currentState!.validate()) return;
    setState(() {
      _error = null;
      _saving = true;
    });
    try {
      await widget.model.resolveRecovery(
        widget.operationId,
        outcome,
        _evidence.text.trim(),
      );
      if (mounted) Navigator.of(context).pop();
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _error = teamErrorText(error);
        _saving = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('核实这项操作'),
    scrollable: true,
    content: SizedBox(
      width: 450,
      child: Form(
        key: _form,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(_operationTitle(widget.operation)),
            if (_recoveryEvidence(widget.operation) case final evidence?)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(evidence),
              ),
            const SizedBox(height: 14),
            TextFormField(
              key: const ValueKey('team-graph-recovery-evidence'),
              controller: _evidence,
              maxLength: 1200,
              minLines: 2,
              maxLines: 5,
              enabled: !_saving,
              decoration: const InputDecoration(labelText: '核实依据'),
              validator: (value) => _text(value) == null ? '请填写核实依据' : null,
            ),
            if (_error case final error?) _GraphNotice(error),
          ],
        ),
      ),
    ),
    actions: [
      TextButton(
        onPressed: _saving ? null : () => Navigator.of(context).pop(),
        child: const Text('取消'),
      ),
      OutlinedButton(
        key: const ValueKey('team-graph-recovery-not-applied'),
        onPressed: _saving ? null : () => _submit('not_applied'),
        child: const Text('确认未执行'),
      ),
      OutlinedButton(
        key: const ValueKey('team-graph-recovery-applied'),
        onPressed: _saving ? null : () => _submit('applied'),
        child: const Text('确认已执行'),
      ),
    ],
  );
}
