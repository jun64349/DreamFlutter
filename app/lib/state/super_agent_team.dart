import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'backend.dart';

const superAgentTeamId = 'super-agent-team';
const teamTaskDetailMessageLimit = 30;
const _routerSessionId = 'team-router';
const _snapshotMessageLimit = 80;
const _historyPageSize = 50;
const _eventPageSize = 100;

String teamTaskTitle(Json task) => switch (task['title']) {
  final String title when title.trim().isNotEmpty => title.trim(),
  _ => '未命名任务',
};

/// Use the same identifiers for duplicate titles wherever tasks are shown.
Map<String, int> teamTaskOrdinals(Iterable<Json> tasks) {
  final byTitle = <String, List<({String id, int createdAt})>>{};
  for (final task in tasks) {
    if (task['id'] case final String id when id.isNotEmpty) {
      final createdAt = task['createdAt'];
      (byTitle[teamTaskTitle(task)] ??= []).add((
        id: id,
        createdAt: createdAt is int ? createdAt : 0,
      ));
    }
  }
  final ordinals = <String, int>{};
  for (final sameTitle in byTitle.values) {
    if (sameTitle.length < 2) continue;
    sameTitle.sort((a, b) {
      final byTime = a.createdAt.compareTo(b.createdAt);
      return byTime == 0 ? a.id.compareTo(b.id) : byTime;
    });
    for (final (index, task) in sameTitle.indexed) {
      ordinals[task.id] = index + 1;
    }
  }
  return ordinals;
}

String teamTaskLabel(Json task, int? ordinal) {
  final title = teamTaskTitle(task);
  return ordinal == null ? title : '第 $ordinal 项 · $title';
}

String teamTaskStatusLabel(Object? status) => switch (status) {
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

/// The phase belongs to the running attempt for this task generation.
Json? teamActiveTaskAttempt(Json task, Iterable<Json> attempts) {
  if (task case {'id': final String id, 'status': 'running'}) {
    final generation = task['generation'];
    Json? latest;
    var latestGeneration = -1;
    var latestStart = -1;
    for (final attempt in attempts) {
      if (attempt['taskId'] != id || attempt['status'] != 'running') continue;
      if (generation is int && attempt['generation'] != generation) continue;
      final attemptGeneration = (attempt['generation'] as int?) ?? 0;
      final startedAt = (attempt['startedAt'] as int?) ?? 0;
      if (attemptGeneration > latestGeneration ||
          (attemptGeneration == latestGeneration && startedAt > latestStart)) {
        latest = attempt;
        latestGeneration = attemptGeneration;
        latestStart = startedAt;
      }
    }
    return latest;
  }
  return null;
}

String teamTaskActivityLabel(Object? status, Json? attempt) {
  if (status != 'running' || attempt?['status'] != 'running') {
    return teamTaskStatusLabel(status);
  }
  return switch (attempt?['phase']) {
    'starting' => '正在开工',
    'model' => '等模型回应',
    'tool' => switch (attempt?['tool']) {
      'read_source' || 'read_workspace_text' => '读取资料',
      'read_artifact' => '读取成果',
      'list_workspace' => '查找资料',
      'check_workspace_file' => '核对资料',
      'check_plugin_compatibility' => '核对插件兼容',
      'write_artifact' => '写入成果',
      'spawn_child' || 'delegate' || 'delegate_task' => '转派子工单',
      'checkpoint' => '保存摘要',
      'search_public' => '查找公开资料',
      'read_public_page' => '读取公开网页',
      _ => '调用工具',
    },
    'approval' => '等待批准',
    'idle' => '等待下一步',
    _ => teamTaskStatusLabel(status),
  };
}

bool teamTaskIsHistory(Object? status) =>
    status == 'completed' || status == 'cancelled';

String teamErrorText(Object error) => switch (error) {
  CoreException(:final message) => teamFailureText(message),
  FormatException(:final message) => teamFailureText(message),
  TimeoutException() => '后台响应超时，请重试。',
  _ => '团队请求未完成，请重试。',
};

final _teamHttpStatus = RegExp(
  r'\b(?:HTTP(?:/\d(?:\.\d)?)?(?:\s+(?:status|error))?\s*[:：]?\s*|'
  r'api\s+error\s*\(\s*|'
  r'status(?:\s+code)?["\x27]?\s*[:=]?\s*|'
  r'(?:error|failed|response)\s*[:：]?\s*)([45]\d\d)\b',
  caseSensitive: false,
);
final _teamHttpAtStart = RegExp(r'^(?:Error:\s*)?([45]\d\d)\b', caseSensitive: false);
final _teamHtmlPage = RegExp(
  r'<!doctype\s+html\b|<html\b|<head\b|<body\b|<style\b',
  caseSensitive: false,
);
final _teamKnownFailure = RegExp(
  r'^(?:(?:request\s+)?(?:error|failed|http)\b|'
  r'api(?:\s+request)?\s+(?:error|failed)\b|'
  r'fetch failed\b|socketexception\b|networkerror\b|'
  r'context[_ ](?:length|window|limit)\b|'
  r'(?:the )?maximum context length\b|'
  r'ECONN\w*\b|ETIMEDOUT\b|ENOTFOUND\b|EAI_AGAIN\b)',
  caseSensitive: false,
);
final _teamContextFailure = RegExp(
  r'\b(?:context_length_exceeded|(?:maximum )?context length|context window)\b',
  caseSensitive: false,
);
final _teamNetworkFailure = RegExp(
  r'\b(?:fetch failed|socketexception|networkerror|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b',
  caseSensitive: false,
);
final _teamChinese = RegExp(r'[\u3400-\u9fff]');
final _teamUnsafeErrorDetail = RegExp(
  r'\bat\s+\S+\s*\(|\b(?:authorization|api[_-]?key|access[_-]?token)\s*[:=]|'
  r'https?://|\b[a-z]:[\\/]',
  caseSensitive: false,
);

String? _teamStatusCode(String text) =>
    _teamHttpStatus.firstMatch(text)?.group(1) ??
    _teamHttpAtStart.firstMatch(text)?.group(1);

/// Public error fields can contain full provider responses in older archives.
String teamFailureText(String raw) {
  final value = raw.trim();
  final html = _teamHtmlPage.firstMatch(value);
  final beforePage = html == null ? value : value.substring(0, html.start);
  final code = _teamStatusCode(beforePage);
  if (code != null) return '模型服务返回 HTTP $code，请稍后重试。';
  if (html != null) return '模型服务返回了错误页面，请稍后重试。';
  if (_teamContextFailure.hasMatch(value)) return '请求超过模型可处理的上下文长度，请缩短内容后重试。';
  if (_teamNetworkFailure.hasMatch(value)) return '未能连接模型服务，请稍后重试。';
  if (value.length <= 180 &&
      _teamChinese.hasMatch(value) &&
      !_teamUnsafeErrorDetail.hasMatch(value)) {
    return value.replaceAll(RegExp(r'\s+'), ' ');
  }
  return '请求未完成，请稍后重试。';
}

bool _isLegacyTeamFailure(String value) {
  return _isTeamFailurePage(value) ||
      _teamKnownFailure.hasMatch(value) ||
      _teamHttpAtStart.hasMatch(value);
}

bool _isTeamFailurePage(String value) {
  final html = _teamHtmlPage.firstMatch(value);
  return html != null &&
      (html.start == 0 || _teamStatusCode(value.substring(0, html.start)) != null);
}

String teamFailureBodyText(String? raw, {String? error}) {
  final text = raw ?? '';
  final value = text.trim();
  final detail = error?.trim();
  final legacyError = detail == null || detail.isEmpty
      ? _isLegacyTeamFailure(value)
      : value == detail || _isTeamFailurePage(value);
  return legacyError ? '' : text;
}

String teamMessageBody(Json message) {
  final text = message['text'] as String? ?? '';
  return message['state'] == 'failed' || message['state'] == 'interrupted'
      ? teamFailureBodyText(text, error: message['error'] as String?)
      : text;
}

String? teamMessageFailure(Json message) {
  if (message['state'] != 'failed') return null;
  final error = (message['error'] as String?)?.trim();
  if (error != null && error.isNotEmpty) return teamFailureText(error);
  final text = (message['text'] as String?)?.trim() ?? '';
  return _isLegacyTeamFailure(text) ? teamFailureText(text) : null;
}

String teamMessageRecordText(Json message) {
  final body = teamMessageBody(message);
  final status = switch (message['state']) {
    'failed' => teamMessageFailure(message) ?? '回复失败',
    'interrupted' => '回复中断',
    _ => null,
  };
  return [if (body.isNotEmpty) body, ?status].join('\n\n');
}

String? teamRouterProgressText(Json message) {
  if (message['role'] != 'router' || message['state'] != 'streaming') return null;
  final progress = asJsonMap(message['progress']);
  return switch (progress['phase']) {
    'queued' => '已收件，排队中…',
    'starting' => '准备回复…',
    'model' => '等模型回应…',
    'reasoning' => '总协调正在思考…',
    'stopping' => '正在停止…',
    'tool' => switch (progress['tool']) {
      'team_dispatch' => '正在派工…',
      'team_status' => '正在查询团队进度…',
      'team_control' => '正在调整工单…',
      'team_models' => '正在查询可用模型…',
      'team_configure' => '正在调整团队设置…',
      _ => '正在处理团队操作…',
    },
    _ => teamMessageBody(message).trim().isEmpty ? '等总协调回复…' : null,
  };
}

/// The page and sidebar share one view of the public team records. The host
/// owns the authenticated connection and the backend owns the only session.
class SuperAgentTeamController extends ChangeNotifier {
  SuperAgentTeamController(this._backend);

  static final _controllers = Expando<SuperAgentTeamController>();
  static SuperAgentTeamController forBackend(AgentBackend backend) =>
      _controllers[backend] ??= SuperAgentTeamController(backend);

  final AgentBackend _backend;
  final focusedNode = ValueNotifier<String?>(null);
  int _focusRevision = 0;
  final _pendingEvents = SplayTreeMap<int, Json>();
  final _commands = <String, _TeamCommand>{};
  final _busyTargets = <String, String>{};

  StreamSubscription<Json>? _events;
  StreamSubscription<void>? _disconnect;
  Future<void>? _connection;
  Future<void>? _restoreConnection;
  Timer? _reconnect;
  Future<void>? _syncing;
  Future<void>? _historyRequest;
  bool _active = false;
  bool _disposed = false;
  bool _needContract = true;
  bool _contractApproved = false;
  bool _needSnapshot = false;
  bool _needEvents = false;
  int _lifecycle = 0;
  int _archive = 0;
  int _snapshotRevision = 0;

  _TeamRecords? _records;
  int _cursor = 0;
  int? _historyBefore;
  List<Json>? _orderedMessages;
  String? _error;
  bool _loading = false;

  String get sessionId => _routerSessionId;
  int get cursor => _cursor;
  int get snapshotRevision => _snapshotRevision;
  bool get initialized => _records != null;
  bool get connected =>
      _active &&
      _connection != null &&
      !identical(_connection, _restoreConnection) &&
      _backend.isConnected &&
      identical(_connection, _backend.disconnected);
  bool get loading => _loading;
  String? get error => _error;
  Json get availability => _records?.availability ?? const {};
  bool get available => _contractApproved && availability['available'] == true;
  bool get hasMoreHistory => _historyBefore != null;
  bool get loadingHistory => _historyRequest != null;

  List<Json> get tasks => _list('tasks');
  List<Json> get attempts => _list('attempts');
  List<Json> get sources => _list('sources');
  List<Json> get artifacts => _list('artifacts');
  List<Json> get operations => _list('operations');
  List<Json> get edges => _list('edges');
  List<Json> get alerts => _list('alerts');
  List<Json> get messages => _orderedMessages ??= List.unmodifiable(
    (_records?.rows['messages']?.values.toList() ?? <Json>[])
      ..sort((a, b) => _createdSeq(a).compareTo(_createdSeq(b))),
  );
  int get focusRevision => _focusRevision;

  void focusNode(String? id) {
    _focusRevision++;
    focusedNode.value = id;
    notifyListeners();
  }

  Json? get routerUsage {
    for (final msg in messages.reversed) {
      if (msg['role'] == 'router' && msg['usage'] is Map) {
        return asJsonMap(msg['usage']);
      }
    }
    return _records?.routerUsage;
  }

  Json? get _activeRouterMessage {
    for (final message in messages) {
      if (message['role'] == 'router' &&
          message['state'] == 'streaming' &&
          asJsonMap(message['progress'])['phase'] != 'queued') {
        return message;
      }
    }
    return null;
  }

  String? get activeRouterTurnId => _activeRouterMessage?['turnId'] as String?;
  bool get routerStopping =>
      asJsonMap(_activeRouterMessage?['progress'])['phase'] == 'stopping';

  List<Json> _list(String name) =>
      List.unmodifiable(_records?.rows[name]?.values ?? const <Json>[]);

  /// Observe pushes before requesting state, even if the host is still
  /// reconnecting. A reconnect never launches another Core or session.
  Future<void> start() {
    if (_disposed) return Future.value();
    if (_active) return _syncing ?? Future.value();
    _active = true;
    _needSnapshot = true;
    _events = _backend.events.listen(_onPush);
    return _updateConnection();
  }

  void stop() {
    if (!_active) return;
    _active = false;
    _invalidateConnectionWork();
    _reconnect?.cancel();
    _reconnect = null;
    unawaited(_events?.cancel());
    _events = null;
    unawaited(_disconnect?.cancel());
    _disconnect = null;
    _connection = null;
  }

  void _invalidateConnectionWork() {
    _lifecycle++;
    _pendingEvents.clear();
    _needEvents = false;
    _needContract = true;
    _contractApproved = false;
    _syncing = null;
    _historyRequest = null;
    _loading = false;
  }

  Future<void> refresh() {
    _needSnapshot = true;
    return _updateConnection();
  }

  Future<void> _updateConnection() {
    if (!_active) return Future.value();
    if (!_backend.isConnected) {
      _error = '与后台的连接已断开，正在重新连接。';
      _watchReconnect();
      notifyListeners();
      return Future.value();
    }
    final connection = _backend.disconnected;
    if (!identical(_connection, connection)) {
      if (_connection != null) _invalidateConnectionWork();
      if (!identical(_restoreConnection, connection)) _restoreConnection = null;
      _connection = connection;
      _needEvents = true;
      unawaited(_disconnect?.cancel());
      _disconnect = connection.asStream().listen((_) {
        if (!_active || !identical(_connection, connection)) return;
        _connection = null;
        _invalidateConnectionWork();
        unawaited(_updateConnection());
      });
    }
    _reconnect?.cancel();
    _reconnect = null;
    return _scheduleSync();
  }

  void _watchReconnect() {
    _reconnect ??= Timer.periodic(const Duration(milliseconds: 300), (_) {
      if (_backend.isConnected) unawaited(_updateConnection());
    });
  }

  void _onPush(Json push) {
    final event = push['event'];
    if (event == 'backup.restarting') {
      _restoreConnection = _backend.disconnected;
      _invalidateConnectionWork();
      _forgetArchive();
      _needSnapshot = true;
      _error = '正在切换到备份的数据。';
      notifyListeners();
      return;
    }
    if (_restoreConnection != null &&
        identical(_restoreConnection, _backend.disconnected)) {
      return;
    }
    if (event == 'settings.changed' || event == 'plugins.changed') {
      _needContract = true;
      unawaited(_scheduleSync());
      return;
    }
    if (event != 'modules.team.event' || push['id'] != superAgentTeamId) return;
    final record = asJsonMap(push['record']);
    final seq = record['seq'];
    if (seq is! int || seq < 1) {
      _needSnapshot = true;
    } else if (seq > _cursor) {
      _pendingEvents[seq] = record;
    } else {
      return;
    }
    unawaited(_scheduleSync());
  }

  Future<void> _scheduleSync() {
    if (!connected) return Future.value();
    final running = _syncing;
    if (running != null) return running;
    final lifecycle = _lifecycle;
    return _syncing = Future<void>.microtask(() => _synchronize(lifecycle));
  }

  bool _isCurrent(int lifecycle) => connected && lifecycle == _lifecycle;

  Future<void> _synchronize(int lifecycle) async {
    if (!_isCurrent(lifecycle)) {
      if (lifecycle == _lifecycle) _syncing = null;
      return;
    }
    var recovered = false;
    if (!initialized || _needSnapshot) {
      _loading = true;
      notifyListeners();
    }
    try {
      while (_isCurrent(lifecycle)) {
        if (_needContract) {
          _needContract = false;
          _contractApproved = false;
          final contracts = _versioned(
            await _backend.call('modules.contracts'),
          );
          if (!_isCurrent(lifecycle)) return;
          _verifyContract(contracts);
          _contractApproved = true;
        }
        if (_needSnapshot || !initialized) {
          _needSnapshot = false;
          _needEvents = false;
          if (!_loading) {
            _loading = true;
            notifyListeners();
          }
          final _TeamRecords snapshot;
          try {
            snapshot = _TeamRecords.fromSnapshot(
              _versioned(
                await _backend.call('modules.state', {'id': superAgentTeamId}),
              ),
            );
          } catch (_) {
            if (_isCurrent(lifecycle)) _needSnapshot = true;
            rethrow;
          }
          if (!_isCurrent(lifecycle)) return;
          if (snapshot.cursor < _cursor) {
            _forgetArchive();
            _pendingEvents.clear();
            _needEvents = true;
          }
          _records = snapshot;
          _cursor = snapshot.cursor;
          _snapshotRevision++;
          _historyRequest = null;
          _orderedMessages = null;
          _historyBefore =
              snapshot.rows['messages']!.length == _snapshotMessageLimit
              ? _createdSeq(messages.first)
              : null;
          _pendingEvents.removeWhere((seq, _) => seq <= _cursor);
          _loading = false;
          _error = null;
          notifyListeners();
        }

        try {
          while (_pendingEvents.containsKey(_cursor + 1)) {
            final seq = _cursor + 1;
            await _apply(_pendingEvents[seq]!, lifecycle);
            if (!_isCurrent(lifecycle)) return;
            _pendingEvents.remove(seq);
            _cursor = seq;
          }
          if (!_needEvents &&
              _pendingEvents.isEmpty &&
              !_needSnapshot &&
              !_needContract) {
            break;
          }
          if (_needSnapshot || _needContract) continue;
          await _readEventPage(lifecycle);
        } on _TeamReplayChanged catch (problem) {
          // The current connection can no longer prove continuity. Only try
          // one replacement per sync so incompatible streams cannot spin.
          if (recovered) throw FormatException(problem.message);
          recovered = true;
          if (problem.archiveChanged) _forgetArchive();
          _pendingEvents.clear();
          _needSnapshot = true;
        }
      }
      if (_isCurrent(lifecycle)) _error = null;
    } catch (error) {
      if (_isCurrent(lifecycle)) {
        _error = teamErrorText(error);
        if (!_contractApproved) _needContract = true;
      }
    } finally {
      if (lifecycle == _lifecycle) {
        _loading = false;
        _syncing = null;
        if (_active) notifyListeners();
      }
    }
  }

  void _verifyContract(Json catalog) {
    final team = _jsonRows(catalog['modules'])
        .where((module) => module['id'] == superAgentTeamId)
        .firstOrNull;
    if (team == null || asJsonMap(team['lifecycle'])['active'] != true) {
      throw CoreException('unavailable', '团队模块尚未启用，请检查模块管理。');
    }
    if (team['contractVersion'] != 1) {
      throw const FormatException('团队模块契约与当前窗口不兼容。');
    }
  }

  Future<void> _readEventPage(int lifecycle) async {
    final after = _cursor;
    final highestBeforeRead = _pendingEvents.lastKey();
    final Json page;
    try {
      page = await _action('events', {'after': after, 'limit': _eventPageSize});
    } on CoreException catch (error) {
      if (error.code != 'conflict') rethrow;
      throw const _TeamReplayChanged('团队档案已切换。', archiveChanged: true);
    } on FormatException {
      throw const _TeamReplayChanged('无法读取当前版本的团队事件。');
    }
    if (!_isCurrent(lifecycle)) return;
    final head = page['cursor'];
    if (head is! int || head < after) {
      throw const _TeamReplayChanged('团队事件位置已改变。', archiveChanged: true);
    }
    final List<Json> events;
    try {
      events = _jsonRows(page['events']);
    } on FormatException {
      throw const _TeamReplayChanged('后台未返回完整的团队事件。');
    }
    var last = after;
    for (final record in events) {
      final seq = record['seq'];
      if (seq != last + 1 || last + 1 > head) {
        throw const _TeamReplayChanged('团队事件不连续。');
      }
      _pendingEvents[last = seq as int] = record;
    }
    if (last == after &&
        (head != after ||
            (highestBeforeRead != null && highestBeforeRead > head))) {
      throw const _TeamReplayChanged('团队事件缺少记录。');
    }
    _needEvents = last < head;
  }

  Future<void> _apply(Json record, int lifecycle) async {
    final data = asJsonMap(record['data']);
    try {
      if (record['version'] != 1 || record['data'] is! Map) {
        throw const FormatException();
      }
      switch (record['type']) {
        case 'task.created' || 'task.status' || 'task.control':
          _put('tasks', data['task']);
        case 'attempt.started' || 'attempt.activity' || 'attempt.finished':
          final attempt = _entity(data['attempt']);
          final task = data['task'] == null ? null : _entity(data['task']);
          _put('attempts', attempt);
          if (task != null) _put('tasks', task);
        case 'message.updated':
          _put('messages', data['message']);
        case 'edge.added':
          _put('edges', data['edge']);
        case 'artifact.published':
          _put('artifacts', data['artifact']);
        case 'watchdog.alert':
          _put('alerts', data['alert']);
        case 'operation.intent' || 'operation.receipt':
          _put('operations', data['operation']);
        case 'source.changed':
          final id = data['sourceId'];
          if (id is! String || id.isEmpty) throw const FormatException();
          if (_records!.rows['sources']!.containsKey(id)) break;
          final result = await source(id);
          if (_isCurrent(lifecycle)) _put('sources', result['source']);
        case 'team.availability':
          _records!.availability = _availability(data['availability']);
        case 'settings.changed':
          // The settings view reads its own model catalog.
          break;
        default:
          throw const FormatException();
      }
    } on FormatException {
      throw const _TeamReplayChanged('团队记录有更新，需重新读取全貌。');
    }
  }

  void _put(String collection, Object? value) {
    final row = _entity(value);
    if (collection == 'messages') {
      _createdSeq(row);
      _orderedMessages = null;
    }
    _records!.rows[collection]![row['id'] as String] = row;
  }

  void _forgetArchive() {
    _records = null;
    _cursor = 0;
    _orderedMessages = null;
    _historyBefore = null;
    _historyRequest = null;
    _archive++;
    _snapshotRevision++;
    _commands.clear();
    _busyTargets.clear();
  }

  Future<void> loadOlderMessages() {
    final running = _historyRequest;
    if (running != null) return running;
    final before = _historyBefore;
    if (before == null) return Future.value();
    final lifecycle = _lifecycle;
    final revision = _snapshotRevision;
    final request = Future<void>.microtask(() async {
      final page = await _readHistoryPage(before);
      if (!_isCurrent(lifecycle) || revision != _snapshotRevision) return;
      final messages = _records!.rows['messages']!;
      for (final row in page.messages) {
        // A live update can arrive while this read is in flight.
        messages.putIfAbsent(row['id'] as String, () => row);
      }
      _historyBefore = page.nextBefore;
      _orderedMessages = null;
    });
    late final Future<void> history;
    history = request.whenComplete(() {
      if (identical(_historyRequest, history)) {
        _historyRequest = null;
        if (_active) notifyListeners();
      }
    });
    _historyRequest = history;
    notifyListeners();
    return history;
  }

  Future<({List<Json> messages, int? nextBefore})> taskHistory(
    String taskId, {
    required int before,
  }) async {
    final lifecycle = _lifecycle;
    final revision = _snapshotRevision;
    final page = await _readHistoryPage(before, taskId: taskId);
    if (!_isCurrent(lifecycle) || revision != _snapshotRevision) {
      throw CoreException('stale', '团队资料已切换，请重新打开。');
    }
    return page;
  }

  Future<({List<Json> messages, int? nextBefore})> _readHistoryPage(
    int before, {
    String? taskId,
  }) async {
    final result = await _action('history', {
      'before': before,
      'limit': _historyPageSize,
      'taskId': ?taskId,
    });
    final rows = _jsonRows(result['messages']).map(_entity).toList();
    var oldest = before;
    for (final row in rows) {
      final seq = _createdSeq(row);
      if (seq >= oldest || (taskId != null && row['taskId'] != taskId)) {
        throw const FormatException('对话历史顺序或归属有误，请刷新。');
      }
      oldest = seq;
    }
    return (
      messages: rows,
      nextBefore: rows.length == _historyPageSize ? oldest : null,
    );
  }

  Future<Json> message(String id) async => _entity(
    (await _read('message', 'messageId', id))['message'],
    expectedId: id,
  );

  Future<Json> task(String id) => _read('task', 'taskId', id);
  Future<Json> source(String id) => _read('source', 'sourceId', id);
  Future<Json> artifact(String id) => _read('artifact', 'artifactId', id);

  Future<Json> _read(String action, String idKey, String id) async {
    final lifecycle = _lifecycle;
    final archive = _archive;
    final result = await _action(action, {idKey: id});
    if (!_isCurrent(lifecycle) || archive != _archive) {
      throw CoreException('stale', '团队资料已切换，请重新打开。');
    }
    return {...result, action: _entity(result[action], expectedId: id)};
  }

  Future<Json> send(String text, {List<String> sourceIds = const []}) {
    return _command(
      'send',
      {'text': text, 'sourceIds': List<String>.of(sourceIds)},
      (reply) {
        if (reply['sessionId'] != sessionId ||
            reply['turnId'] is! String ||
            reply['messageId'] is! String) {
          throw const FormatException('后台未返回固定对话的收件回执。');
        }
        return reply;
      },
    );
  }

  Future<Json> addSource(String name, String content) {
    final archive = _archive;
    return _command('source.add', {'name': name, 'content': content}, (reply) {
      final row = _entity(reply['source']);
      if (_records != null && connected && archive == _archive) {
        _put('sources', row);
      }
      return row;
    });
  }

  Future<Json> addImageSource(
    String name,
    String base64Data,
    String mimeType,
  ) {
    final archive = _archive;
    return _command(
      'source.add',
      {
        'kind': 'image',
        'name': name,
        'mimeType': mimeType,
        'content': base64Data,
      },
      (reply) {
        final row = _entity(reply['source']);
        if (_records != null && connected && archive == _archive) {
          _put('sources', row);
        }
        return row;
      },
    );
  }

  Future<Json> cancelRouter({String? turnId}) => _command(
    'router.cancel',
    {'turnId': ?turnId},
    (reply) => Map.unmodifiable(asJsonMap(reply)),
    useCommandId: false,
  );

  Future<Json> convertDocument(String path) async {
    if (!connected) throw CoreDisconnectedException();
    final reply = asJsonMap(
      await _backend.call(
        'files.convert',
        {'path': path, 'full': true},
        const Duration(minutes: 3),
      ),
    );
    return Map.unmodifiable(reply);
  }

  Future<Json?> fetchSettings() async {
    if (!connected) return null;
    try {
      final reply = asJsonMap(
        await _backend.call('modules.settings', {'id': superAgentTeamId}),
      );
      if (reply['version'] != 1 || reply['models'] is! List) return null;
      return Map.unmodifiable(reply);
    } catch (_) {
      return null;
    }
  }

  bool isTaskBusy(String id) => _busyTargets.containsKey('task:$id');
  bool isOperationBusy(String id) => _busyTargets.containsKey('operation:$id');

  Future<Json> pauseTask(String id) => _taskControl(id, 'pause');
  Future<Json> resumeTask(String id) => _taskControl(id, 'resume');
  Future<Json> cancelTask(String id) => _taskControl(id, 'cancel');
  Future<Json> setTaskPriority(String id, int priority) =>
      _taskControl(id, 'priority', priority);

  Future<Json> _taskControl(String id, String action, [int? priority]) =>
      _command(
        'task.$action',
        {'taskId': id, 'priority': ?priority},
        (reply) => _entity(reply['task'], expectedId: id),
        target: 'task:$id',
      );

  Future<Json> resolveRecovery(String id, String outcome, String evidence) =>
      _command(
        'recovery.resolve',
        {'operationId': id, 'outcome': outcome, 'evidence': evidence},
        (reply) => _entity(reply['operation'], expectedId: id),
        target: 'operation:$id',
        useCommandId: false,
      );

  Future<Json> _command(
    String action,
    Json params,
    Json Function(Json) receipt, {
    String? target,
    bool useCommandId = true,
  }) {
    final key = jsonEncode([action, params]);
    final pending = _commands[key];
    if (pending?.inFlight case final running?) return running;
    if (target != null && _busyTargets.containsKey(target)) {
      return Future.error(CoreException('busy', '正在处理此项操作，请稍候。'));
    }
    final command = _commands[key] =
        pending ?? _TeamCommand(useCommandId ? _newCommandId() : null);
    if (target != null) _busyTargets[target] = key;
    final archive = _archive;
    command.inFlight = Future<Json>.microtask(() async {
      try {
        if (archive != _archive || _disposed) {
          throw CoreException('stale', '团队档案已切换，请查看当前状态。');
        }
        final reply = await _action(action, {
          ...params,
          'commandId': ?command.id,
        });
        if (archive != _archive || _disposed) {
          throw CoreException('stale', '团队档案已切换，请查看当前状态。');
        }
        final result = receipt(reply);
        _commands.remove(key);
        return result;
      } catch (error) {
        if (identical(_commands[key], command) &&
            (!useCommandId ||
                (error is CoreException &&
                    _definitiveErrors.contains(error.code)))) {
          _commands.remove(key);
        }
        rethrow;
      } finally {
        command.inFlight = null;
        if (target != null &&
            _busyTargets[target] == key &&
            archive == _archive) {
          _busyTargets.remove(target);
        }
        if (_active) notifyListeners();
      }
    });
    if (_active) notifyListeners();
    return command.inFlight!;
  }

  Future<Json> _action(String action, Json params) async {
    if (!connected) throw CoreDisconnectedException();
    if (!_contractApproved) {
      throw CoreException('unavailable', _error ?? '正在确认团队模块是否可用，请稍候。');
    }
    return _versioned(
      await _backend.call('modules.action', {
        'id': superAgentTeamId,
        'action': action,
        ...params,
      }),
    );
  }

  @override
  void dispose() {
    stop();
    _disposed = true;
    _commands.clear();
    _busyTargets.clear();
    focusedNode.dispose();
    super.dispose();
  }
}

const _definitiveErrors = {
  'bad_request',
  'not_found',
  'conflict',
  'scope',
  'dependency',
  'budget',
};

class _TeamCommand {
  _TeamCommand(this.id);

  final String? id;
  Future<Json>? inFlight;
}

String _newCommandId() {
  final random = Random.secure();
  final bytes = List.generate(16, (_) => random.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
  return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-'
      '${hex.substring(16, 20)}-${hex.substring(20)}';
}

class _TeamReplayChanged implements Exception {
  const _TeamReplayChanged(this.message, {this.archiveChanged = false});

  final String message;
  final bool archiveChanged;
}

class _TeamRecords {
  _TeamRecords(this.cursor, this.availability, this.rows, this.routerUsage);

  factory _TeamRecords.fromSnapshot(Json snapshot) {
    final cursor = snapshot['cursor'];
    if (snapshot['sessionId'] != _routerSessionId ||
        cursor is! int ||
        cursor < 0) {
      throw const FormatException('后台未提供固定团队对话的有效快照。');
    }
    final rows = <String, Map<String, Json>>{};
    for (final name in _collections) {
      final entities = _jsonRows(snapshot[name]).map(_entity);
      rows[name] = {for (final row in entities) row['id'] as String: row};
    }
    for (final row in rows['messages']!.values) {
      if (_createdSeq(row) > cursor) throw const FormatException('团队对话位置无效。');
    }
    final Json? usage = snapshot['routerUsage'] is Map
        ? Map<String, dynamic>.unmodifiable(asJsonMap(snapshot['routerUsage']))
        : null;
    return _TeamRecords(
      cursor,
      _availability(snapshot['availability']),
      rows,
      usage,
    );
  }

  static const _collections = [
    'tasks',
    'attempts',
    'messages',
    'sources',
    'artifacts',
    'operations',
    'edges',
    'alerts',
  ];

  final int cursor;
  Json availability;
  final Map<String, Map<String, Json>> rows;
  final Json? routerUsage;
}

Json _versioned(Object? value) {
  final record = asJsonMap(value);
  if (record['version'] != 1) {
    throw const FormatException('团队接口版本与当前窗口不兼容，请刷新。');
  }
  return record;
}

List<Json> _jsonRows(Object? value) {
  if (value is! List || value.any((row) => row is! Map)) {
    throw const FormatException('后台未提供完整的团队记录。');
  }
  return value.map(asJsonMap).toList();
}

Json _entity(Object? value, {String? expectedId}) {
  final row = asJsonMap(value);
  final id = row['id'];
  if (id is! String || id.isEmpty || (expectedId != null && id != expectedId)) {
    throw const FormatException('后台返回的团队记录编号无效。');
  }
  return Map.unmodifiable(row);
}

Json _availability(Object? value) {
  final row = asJsonMap(value);
  if (row['available'] is! bool) {
    throw const FormatException('后台未提供团队可用状态。');
  }
  return Map.unmodifiable(row);
}

int _createdSeq(Json row) {
  final seq = row['createdSeq'];
  if (seq is int && seq > 0) return seq;
  throw const FormatException('团队消息缺少历史位置。');
}
