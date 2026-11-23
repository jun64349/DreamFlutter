import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';

import '../state/backend.dart';
import '../state/module_conversation.dart';

import '../state/session_runtime.dart';
import '../theme.dart';
import 'agent_scope.dart';
import 'shell_widgets.dart';

class ModuleConversationPanel extends StatefulWidget {
  const ModuleConversationPanel({
    super.key,
    required this.moduleId,
    required this.resourceId,
    required this.subject,
    required this.assistant,
    this.citations,
  });
  final String moduleId, resourceId, subject, assistant;
  final List<Widget> Function(String text)? citations;

  @override
  State<ModuleConversationPanel> createState() =>
      _ModuleConversationPanelState();
}

class _ModuleConversationPanelState extends State<ModuleConversationPanel> {
  final _input = TextEditingController();
  ModuleConversation? _conversation;
  bool _expanded = false;
  bool? _connected;
  late AgentBackend _backend;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final agent = AgentScope.of(context);
    _backend = agent.backend;
    final connected = _backend.isConnected;
    if (_connected != connected) {
      _connected = connected;
      final conversation = _conversation;
      if (conversation != null) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (!mounted || _connected != connected) return;
          if (connected) {
            unawaited(conversation.open());
          } else {
            conversation.disconnected();
          }
        });
      }
    }
  }

  void _expand() {
    final conversation = _conversation ??= ModuleConversation(
      _backend,
      widget.moduleId,
      widget.resourceId,
    );
    setState(() => _expanded = true);
    if (conversation.sessionId == null && _backend.isConnected) {
      unawaited(conversation.open());
    }
  }

  @override
  void dispose() {
    _input.dispose();
    _conversation?.dispose();
    super.dispose();
  }

  Future<void> _send(ModuleConversation conversation) async {
    final text = _input.text;
    if (await conversation.send(text) && mounted && _input.text == text) {
      _input.clear();
    }
  }

  Future<void> _inspect(String title, Future<Widget> content) =>
      showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(title),
          scrollable: true,
          content: SizedBox(
            width: 520,
            child: FutureBuilder<Widget>(
              future: content,
              builder: (context, snapshot) {
                if (snapshot.hasError) {
                  return Text(SessionRuntime.describeError(snapshot.error!));
                }
                return snapshot.data ?? const LinearProgressIndicator();
              },
            ),
          ),
          actions: [
            TextButton(
              child: const Text('关闭'),
              onPressed: () => Navigator.pop(context),
            ),
          ],
        ),
      );

  Future<Widget> _result(
    ModuleConversation conversation,
    String turn,
    String id,
  ) async {
    final record = await conversation.toolResult(turn, id);
    return SelectableText(const JsonEncoder.withIndent('  ').convert(record));
  }

  Future<Widget> _image(ModuleConversation conversation, String id) async {
    final data = await conversation.attachment(id);
    return Image.memory(
      base64Decode(data['base64'] as String),
      fit: BoxFit.contain,
      semanticLabel: '原对话图片附件',
    );
  }

  @override
  Widget build(BuildContext context) {
    final conversation = _conversation;
    final capability = AgentScope.of(context).desktopPlugins
        .module(widget.moduleId)
        ?.conversation;
    if (capability == null) return const SizedBox.shrink();
    if (!_expanded || conversation == null) {
      return Align(
        alignment: Alignment.centerLeft,
        child: ShellButton(
          '追问这份${widget.subject}',
          key: ValueKey('${widget.moduleId}-followup-open'),
          icon: Icons.chat_bubble_outline,
          onPressed: _expand,
        ),
      );
    }
    return ListenableBuilder(
      listenable: conversation,
      builder: (context, _) {
        final online = _backend.isConnected;
        final ready = online && conversation.sessionId != null;
        final missingMemory =
            capability.requiresMemory && !capability.memoryAvailable;
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Semantics(
                    header: true,
                    child: Text(
                      '${widget.subject}追问',
                      style: context.serif(context.text.titleMedium),
                    ),
                  ),
                ),
                IconButton(
                  tooltip: '收起追问',
                  icon: const Icon(Icons.keyboard_arrow_up),
                  onPressed: () => setState(() => _expanded = false),
                ),
              ],
            ),
            for (final msg in conversation.messages)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      msg.role == 'user' ? '你' : widget.assistant,
                      style: context.text.labelMedium,
                    ),
                    SelectableText(
                      msg.text,
                      key: ValueKey('followup-${msg.turnId}-${msg.role}'),
                    ),
                    if (msg.role == 'assistant')
                      Wrap(
                        spacing: 4,
                        children: widget.citations?.call(msg.text) ?? const [],
                      ),
                    if (msg.results.isNotEmpty || msg.images.isNotEmpty)
                      Wrap(
                        spacing: 6,
                        children: [
                          for (final result in msg.results)
                            TextButton(
                              onPressed: ready
                                  ? () => _inspect(
                                      '原始工具记录',
                                      _result(
                                        conversation,
                                        msg.turnId,
                                        result.id,
                                      ),
                                    )
                                  : null,
                              child: Text('工具记录 · ${result.name}'),
                            ),
                          for (final (i, id) in msg.images.indexed)
                            TextButton(
                              onPressed: ready
                                  ? () =>
                                        _inspect('原图', _image(conversation, id))
                                  : null,
                              child: Text('图片附件 ${i + 1}'),
                            ),
                        ],
                      ),
                  ],
                ),
              ),
            if (conversation.opening || conversation.running)
              LinearProgressIndicator(
                semanticsLabel: conversation.opening
                    ? '读取对话'
                    : '${widget.assistant}正在回答',
              ),
            if (missingMemory) const Text('记忆已停用。启用记忆后可继续这段对话。'),
            if (!online) const Text('后台连接中，连上后会恢复这段对话。'),
            if (conversation.status == 'cancelled') const Text('本轮已停止'),
            if (conversation.error case final error?)
              Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Semantics(
                    liveRegion: true,
                    child: Text(
                      error,
                      style: TextStyle(color: context.colors.danger),
                    ),
                  ),
                  if (online && !conversation.opening)
                    TextButton(
                      onPressed: conversation.open,
                      child: const Text('重新读取对话'),
                    ),
                ],
              ),
            const SizedBox(height: 8),
            TextField(
              key: ValueKey('${widget.moduleId}-followup-input'),
              controller: _input,
              enabled: online && !missingMemory,
              readOnly: conversation.sending,
              minLines: 1,
              maxLines: 4,
              decoration: InputDecoration(
                labelText: '追问${widget.subject}',
                hintText: widget.citations == null
                    ? '想了解原文中的哪一段？'
                    : '这条结论来自哪份资料？',
              ),
            ),
            const SizedBox(height: 6),
            Wrap(
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                TextButton(
                  onPressed: ready && capability.memoryAvailable
                      ? () => showDialog<void>(
                          context: context,
                          builder: (context) =>
                              _RememberDialog(conversation: conversation),
                        )
                      : null,
                  child: const Text('记住…'),
                ),
                if (conversation.running)
                  ShellButton(
                    '停止回复',
                    key: ValueKey('${widget.moduleId}-followup-cancel'),
                    onPressed: ready && !conversation.cancelling
                        ? conversation.cancel
                        : null,
                  )
                else
                  ValueListenableBuilder(
                    valueListenable: _input,
                    builder: (context, value, _) => ShellButton(
                      '发送追问',
                      key: ValueKey('${widget.moduleId}-followup-send'),
                      kind: ShellButtonKind.primary,
                      onPressed:
                          ready &&
                              !missingMemory &&
                              value.text.trim().isNotEmpty
                          ? () => _send(conversation)
                          : null,
                    ),
                  ),
              ],
            ),
          ],
        );
      },
    );
  }
}

class _RememberDialog extends StatefulWidget {
  const _RememberDialog({required this.conversation});
  final ModuleConversation conversation;
  @override
  State<_RememberDialog> createState() => _RememberDialogState();
}

class _RememberDialogState extends State<_RememberDialog> {
  final _text = TextEditingController();
  String _kind = 'observation';
  String? _error;
  bool _saving = false;
  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    if (_saving || _text.text.trim().isEmpty) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await widget.conversation.remember(
        _text.text.trim(),
        _kind == 'observation' ? 'module' : 'shared',
        _kind,
      );
      if (mounted) Navigator.pop(context);
    } catch (error) {
      if (mounted) {
        setState(() {
          _saving = false;
          _error = SessionRuntime.describeError(error);
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: const Text('记住一件事'),
    scrollable: true,
    content: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        DropdownButton<String>(
          value: _kind,
          isExpanded: true,
          onChanged: _saving ? null : (v) => setState(() => _kind = v!),
          items: const [
            DropdownMenuItem(value: 'observation', child: Text('仅此模块可用')),
            DropdownMenuItem(value: 'preference', child: Text('个人偏好 · 全平台共享')),
            DropdownMenuItem(value: 'background', child: Text('个人资料 · 全平台共享')),
          ],
        ),
        TextField(
          controller: _text,
          autofocus: true,
          minLines: 2,
          maxLines: 5,
          readOnly: _saving,
          decoration: const InputDecoration(labelText: '记忆内容'),
        ),
        if (_error case final error?)
          Text(error, style: TextStyle(color: context.colors.danger)),
      ],
    ),
    actions: [
      TextButton(
        onPressed: _saving ? null : () => Navigator.pop(context),
        child: const Text('取消'),
      ),
      ValueListenableBuilder(
        valueListenable: _text,
        builder: (context, value, _) => TextButton(
          onPressed: !_saving && value.text.trim().isNotEmpty ? _save : null,
          child: const Text('保存记忆'),
        ),
      ),
    ],
  );
}
