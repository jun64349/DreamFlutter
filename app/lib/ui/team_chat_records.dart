part of 'team_chat.dart';

String _messageRole(Json message) => switch (message['role']) {
  'user' => '你',
  'router' => '总协调',
  'worker' => '执行者',
  'watchdog' => '巡检',
  _ => '消息',
};

const _taskStates = {
  'pausing': '暂停中',
  'paused': '已暂停',
  'needs_recovery': '待核实',
  'completed': '已完成',
  'failed': '失败',
  'cancelled': '已取消',
};

class _TeamChatRows {
  _TeamChatRows({
    required List<Json> messages,
    required List<Json> tasks,
    required List<Json> attempts,
    required List<Json> sources,
  }) : messagesById = {for (final row in messages) row['id'] as String: row},
       tasksById = {for (final row in tasks) row['id'] as String: row},
       sourcesById = {for (final row in sources) row['id'] as String: row},
       sourceOrdinals = teamSourceOrdinals(sources) {
    for (final task in tasks) {
      if (task['sourceMessageId'] case final String id) {
        (dispatches[id] ??= []).add(task);
      }
    }
    for (final attempt in attempts) {
      final task = tasksById[attempt['taskId']];
      if (task != null && task['generation'] == attempt['generation']) {
        startedTasks.add(task['id'] as String);
      }
    }
    this.messages = [
      for (final message in messages)
        if (message['role'] == 'user' || message['role'] == 'router') message,
    ];
    messagePositions = {
      for (final (index, row) in this.messages.indexed)
        'team-chat-message-${row['id']}': index,
    };
  }

  late final List<Json> messages;
  final Map<String, Json> messagesById, tasksById, sourcesById;
  final Map<String, int> sourceOrdinals;
  late final Map<String, int> messagePositions;
  final dispatches = <String, List<Json>>{};
  final startedTasks = <String>{};
}

class _TeamChatMessage extends StatelessWidget {
  const _TeamChatMessage({
    required this.message,
    required this.rows,
    required this.precedingQuestionId,
    required this.stopping,
    this.onOpenTask,
    this.onOpenMessage,
    this.onOpenSource,
  });

  final Json message;
  final _TeamChatRows rows;
  final String? precedingQuestionId;
  final bool stopping;
  final ValueChanged<String>? onOpenTask, onOpenMessage, onOpenSource;

  @override
  Widget build(BuildContext context) {
    final id = message['id'] as String;
    final text = teamMessageBody(message);
    final links = _links(
      message,
      omitOriginal: message['role'] == 'router' ? precedingQuestionId : null,
    );
    if (message['role'] == 'user') {
      return Padding(
        padding: const EdgeInsets.only(bottom: 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.end,
          children: [
            if (text.isNotEmpty) ConversationUserText(text: text),
            if (links.isNotEmpty)
              Wrap(spacing: 4, alignment: WrapAlignment.end, children: links),
            for (final task in rows.dispatches[id] ?? const <Json>[])
              _TaskChatReceipt(
                task: task,
                started: rows.startedTasks.contains(task['id']),
                onOpenTask: onOpenTask,
              ),
          ],
        ),
      );
    }

    final streaming = message['state'] == 'streaming';
    final hasText = text.trim().isNotEmpty;
    final errorDetail = teamMessageFailure(message);
    final state = switch (message['state']) {
      'failed' => ['回复失败', ?errorDetail].join(' · '),
      'interrupted' => '回复中断',
      'streaming' when stopping => '正在停止…',
      'streaming' => teamRouterProgressText(message),
      _ => null,
    };
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const SizedBox(
            width: ChatRowView.replyGutter,
            child: Align(
              alignment: Alignment.centerLeft,
              child: Padding(
                padding: EdgeInsets.only(top: 2),
                child: SizedBox.square(
                  dimension: 22,
                  child: Center(
                    child: ButterflyMark(
                      size: 22 * 625.38 / 1024,
                      semanticLabel: '总协调',
                    ),
                  ),
                ),
              ),
            ),
          ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (hasText) ReplyMarkdown(text: text),
                if (streaming && hasText && state == null)
                  Semantics(label: '正在回复', child: const StreamingCaret()),
                if (state != null)
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      state,
                      style: context.text.bodySmall?.copyWith(
                        color: message['state'] == 'failed'
                            ? context.colors.danger
                            : context.colors.muted,
                      ),
                    ),
                  ),
                if (links.isNotEmpty) Wrap(spacing: 4, children: links),
              ],
            ),
          ),
        ],
      ),
    );
  }

  List<Widget> _links(Json message, {String? omitOriginal}) {
    final sourceIds = (message['sourceIds'] as List? ?? const [])
        .whereType<String>();
    final originals = (message['sourceMessageIds'] as List? ?? const [])
        .whereType<String>();
    return [
      for (final sourceId in sourceIds)
        _TeamChatLink(
          key: ValueKey('team-chat-source-$sourceId'),
          label: teamSourceLabel(
            rows.sourcesById[sourceId]?['name'] as String? ?? '查看资料',
            rows.sourceOrdinals[sourceId],
          ),
          icon: rows.sourcesById[sourceId]?['kind'] == 'image'
              ? Icons.image_outlined
              : Icons.attach_file_outlined,
          onPressed: onOpenSource,
          id: sourceId,
        ),
      for (final originalId in originals)
        if (originalId != omitOriginal)
          _TeamChatLink(
            key: ValueKey('team-chat-original-$originalId'),
            label: switch (rows.messagesById[originalId]?['role']) {
              'user' => '查看原提问',
              'worker' => '执行者原话',
              'watchdog' => '巡检原话',
              'router' => '总协调原话',
              _ => '查看原话',
            },
            icon: Icons.format_quote_outlined,
            onPressed: onOpenMessage,
            id: originalId,
          ),
    ];
  }
}

class _TeamChatLink extends StatelessWidget {
  const _TeamChatLink({
    super.key,
    required this.label,
    required this.icon,
    required this.id,
    required this.onPressed,
  });

  final String label, id;
  final IconData icon;
  final ValueChanged<String>? onPressed;

  @override
  Widget build(BuildContext context) => TextButton.icon(
    style: TextButton.styleFrom(
      foregroundColor: context.colors.muted,
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
      minimumSize: const Size(34, 36),
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
    ),
    icon: Icon(icon, size: 15),
    label: Text(
      label,
      maxLines: 2,
      overflow: TextOverflow.ellipsis,
      style: context.text.labelMedium,
    ),
    onPressed: onPressed == null ? null : () => onPressed!(id),
  );
}

class _TaskChatReceipt extends StatelessWidget {
  const _TaskChatReceipt({
    required this.task,
    required this.started,
    required this.onOpenTask,
  });

  final Json task;
  final bool started;
  final ValueChanged<String>? onOpenTask;

  @override
  Widget build(BuildContext context) {
    final id = task['id'] as String;
    final status = switch (task['status']) {
      'queued' || 'running' when !started => '已派工',
      'queued' => '等待续跑',
      'running' => '执行中',
      final value => _taskStates[value] ?? '已派工',
    };
    final title = task['title'] as String;
    return Padding(
      padding: const EdgeInsets.only(right: 6),
      child: Wrap(
        alignment: WrapAlignment.end,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 3,
        children: [
          _TeamChatLink(
            key: ValueKey('team-chat-task-$id'),
            label: title,
            icon: Icons.assignment_outlined,
            id: id,
            onPressed: onOpenTask,
          ),
          Text(
            status,
            style: context.text.labelSmall?.copyWith(
              color: context.colors.muted,
              fontStyle: AppTokens.processFontStyle,
            ),
          ),
        ],
      ),
    );
  }
}

class _TeamChatRecordDialog extends StatefulWidget {
  const _TeamChatRecordDialog({required this.title, required this.load});

  final String title;
  final Future<({String heading, String text, String? imageBase64})> Function()
      load;

  @override
  State<_TeamChatRecordDialog> createState() => _TeamChatRecordDialogState();
}

class _TeamChatRecordDialogState extends State<_TeamChatRecordDialog> {
  late var _result = widget.load();

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(widget.title),
    scrollable: true,
    content: SizedBox(
      width: 560,
      child: FutureBuilder(
        future: _result,
        builder: (context, snapshot) {
          if (snapshot.connectionState != ConnectionState.done) {
            return const LinearProgressIndicator(semanticsLabel: '正在读取正文');
          }
          if (snapshot.hasError) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Semantics(
                  liveRegion: true,
                  child: Text(
                    teamErrorText(snapshot.error!),
                    style: TextStyle(color: context.colors.danger),
                  ),
                ),
                TextButton(
                  onPressed: () => setState(() => _result = widget.load()),
                  child: const Text('重新读取'),
                ),
              ],
            );
          }
          final record = snapshot.data!;
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(record.heading, style: context.text.titleSmall),
              const SizedBox(height: 10),
              if (record.imageBase64 case final encoded?)
                TeamImagePreview(
                  key: const ValueKey('team-chat-record-image'),
                  base64: encoded,
                  maxHeight: 380,
                )
              else
                SelectableText(
                  record.text,
                  key: const ValueKey('team-chat-record-body'),
                ),
            ],
          );
        },
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('关闭'),
      ),
    ],
  );
}
