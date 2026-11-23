import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'backend.dart';
import 'session_runtime.dart' show SessionRuntime;

String _newTurnId() {
  final random = Random.secure();
  final bytes = List.generate(16, (_) => random.nextInt(256));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  final hex = bytes.map((n) => n.toRadixString(16).padLeft(2, '0')).join();
  return [
    hex.substring(0, 8),
    hex.substring(8, 12),
    hex.substring(12, 16),
    hex.substring(16, 20),
    hex.substring(20),
  ].join('-');
}

class ModuleMessage {
  const ModuleMessage(
    this.turnId,
    this.role,
    this.text, {
    this.results = const [],
    this.images = const [],
  });
  final String turnId, role, text;
  final List<({String id, String name})> results;
  final List<String> images;
}

class ModuleConversation extends ChangeNotifier {
  ModuleConversation(this.backend, this.moduleId, this.resourceId) {
    _events = backend.events
        .where(
          (e) =>
              e['event'] == 'module.conversation' &&
              e['moduleId'] == moduleId &&
              e['resourceId'] == resourceId,
        )
        .listen(_onEvent);
  }

  final AgentBackend backend;
  final String moduleId, resourceId;
  late final StreamSubscription<Json> _events;
  String? sessionId, activeTurnId, error, status, _pendingId, _pendingText;
  List<ModuleMessage> messages = const [];
  bool opening = false, sending = false, cancelling = false, _disposed = false;
  int _revision = -1;
  int _connection = 0;
  final List<Json> _early = [];

  bool get running => activeTurnId != null || sending;
  void _changed() {
    if (!_disposed) notifyListeners();
  }

  Json get _owner => {'moduleId': moduleId, 'sessionId': sessionId};

  void _apply(Json data) {
    if (data['version'] != 1 ||
        data['moduleId'] != moduleId ||
        data['resourceId'] != resourceId ||
        data['sessionId'] is! String ||
        (sessionId != null && data['sessionId'] != sessionId)) {
      return;
    }
    final revision = data['revision'] as int;
    if (revision < _revision) return;
    final history = (data['messages'] as List)
        .map(asJsonMap)
        .map(
          (row) => ModuleMessage(
            row['turnId'] as String,
            row['role'] as String,
            row['text'] as String,
            results: [
              for (final entry in (row['toolResults'] as List? ?? const []))
                if (entry case {
                  'eventId': final String id,
                  'name': final String name,
                })
                  (id: id, name: name),
            ],
            images: [
              for (final entry in (row['attachments'] as List? ?? const []))
                if (entry case {'attachmentId': final String id}) id,
            ],
          ),
        )
        .toList();
    sessionId = data['sessionId'] as String;
    activeTurnId = data['activeTurnId'] as String?;
    messages = history;
    _revision = revision;
    final last = asJsonMap(data['lastTurn']);
    status = activeTurnId == null ? last['status'] as String? : null;
    error = status == 'failed' ? (last['error']?.toString() ?? '回复未完成') : null;
  }

  void _onEvent(Json event) {
    if (_disposed || event['version'] != 1) return;
    if (sessionId == null) {
      if (opening) {
        // One cumulative delta or the terminal snapshot is enough before open returns.
        _early
          ..clear()
          ..add(event);
      }
      return;
    }
    if (event['sessionId'] != sessionId ||
        (event['revision'] as int) < _revision) {
      return;
    }
    final turn = event['turnId'] as String;
    if (event['kind'] == 'finished' && event['snapshot'] is Map) {
      _apply(asJsonMap(event['snapshot']));
    } else if (event['kind'] == 'delta' && event['text'] is String) {
      if (!messages.any((m) => m.turnId == turn && m.role == 'user')) {
        if (turn != _pendingId || _pendingText == null) {
          // Another window started this turn. Fetch its user message as well.
          if (!opening) unawaited(open());
          return;
        }
        messages = [...messages, ModuleMessage(turn, 'user', _pendingText!)];
      }
      messages = [
        ...messages.where((m) => m.turnId != turn || m.role != 'assistant'),
        ModuleMessage(turn, 'assistant', event['text'] as String),
      ];
      _revision = event['revision'] as int;
      activeTurnId = turn;
      status = null;
    }
    _changed();
  }

  Future<void> open() async {
    if (_disposed || opening) return;
    final connection = _connection;
    opening = true;
    error = null;
    _changed();
    try {
      final data = asJsonMap(
        await backend.call('modules.conversation.open', {
          'moduleId': moduleId,
          'resourceId': resourceId,
        }),
      );
      if (_disposed || connection != _connection) return;
      _apply(data);
      if (sessionId == null) throw const FormatException('后台返回的会话不属于当前资料');
      for (final event in List.of(_early)) {
        _onEvent(event);
      }
      _early.clear();
    } catch (e) {
      if (!_disposed && connection == _connection) {
        error = SessionRuntime.describeError(e);
      }
    } finally {
      if (!_disposed && connection == _connection) {
        opening = false;
        _changed();
      }
    }
  }

  void disconnected() {
    _connection++;
    sessionId = null;
    activeTurnId = null;
    _early.clear();
    opening = sending = cancelling = false;
    _revision = -1;
    _changed();
  }

  Future<bool> send(String input) async {
    final text = input.trim();
    if (sessionId == null || running || text.isEmpty || !backend.isConnected) {
      return false;
    }
    final connection = _connection;
    // Preserve the operation ID for a retry after a lost reply.
    if (_pendingText != text || _pendingId == null) _pendingId = _newTurnId();
    _pendingText = text;
    final turn = _pendingId!;
    sending = true;
    error = null;
    _changed();
    try {
      final data = await backend.call('modules.conversation.send', {
        ..._owner,
        'turnId': turn,
        'text': text,
      });
      if (_disposed || connection != _connection) return false;
      _apply(asJsonMap(data));
      _pendingId = _pendingText = null;
      return true;
    } catch (e) {
      if (_disposed || connection != _connection) return false;
      final failure = SessionRuntime.describeError(e);
      await open();
      if (_disposed || connection != _connection) return false;
      if (messages.any((m) => m.turnId == turn && m.role == 'user')) {
        _pendingId = _pendingText = null;
        return true;
      }
      error = failure;
      return false;
    } finally {
      if (!_disposed && connection == _connection) {
        sending = false;
        _changed();
      }
    }
  }

  Future<void> cancel() async {
    final turn = activeTurnId ?? _pendingId;
    if (sessionId == null || turn == null || cancelling) return;
    final connection = _connection;
    cancelling = true;
    _changed();
    try {
      final data = await backend.call('modules.conversation.cancel', {
        ..._owner,
        'turnId': turn,
      });
      if (!_disposed && connection == _connection) _apply(asJsonMap(data));
    } catch (e) {
      if (!_disposed && connection == _connection) {
        final failure = SessionRuntime.describeError(e);
        await open();
        if (activeTurnId == turn && connection == _connection) error = failure;
      }
    } finally {
      if (!_disposed && connection == _connection) {
        cancelling = false;
        _changed();
      }
    }
  }

  Future<void> remember(String content, String scope, String kind) async {
    await backend.call('modules.conversation.memory.remember', {
      ..._owner,
      'content': content,
      'scope': scope,
      'kind': kind,
    });
  }

  Future<Json> toolResult(String turnId, String id) async => asJsonMap(
    await backend.call('modules.conversation.toolResult', {
      ..._owner,
      'turnId': turnId,
      'eventId': id,
    }),
  );

  Future<Json> attachment(String id) async => asJsonMap(
    await backend.call('modules.conversation.attachment', {
      ..._owner,
      'attachmentId': id,
    }),
  );

  @override
  void dispose() {
    _disposed = true;
    _events.cancel();
    super.dispose();
  }
}
