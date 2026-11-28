import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dreamflutter/state/backend.dart';
import 'package:dreamflutter/state/super_agent_team.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'fake_backend.dart';

Json _contract({bool active = true, int version = 1}) => {
  'version': 1,
  'modules': [
    {
      'id': superAgentTeamId,
      'contractVersion': version,
      'lifecycle': {'active': active},
    },
  ],
};

Json _snapshot(int cursor, {List<Json> messages = const []}) => {
  'version': 1,
  'sessionId': 'team-router',
  'cursor': cursor,
  'availability': {'available': true},
  'tasks': [],
  'attempts': [],
  'messages': messages,
  'sources': [],
  'artifacts': [],
  'operations': [],
  'edges': [],
  'alerts': [],
};

Json _message(int seq, {String? text}) => {
  'id': 'message-$seq',
  'role': 'router',
  'state': 'completed',
  'text': text ?? '对话 $seq',
  'createdSeq': seq,
};

Json _record(int seq, String type, Json data) => {
  'version': 1,
  'seq': seq,
  'type': type,
  'data': data,
};

Json _push(Json record) => {
  'event': 'modules.team.event',
  'id': superAgentTeamId,
  'record': record,
};

Json _page(int cursor, Iterable<Json> events) => {
  'version': 1,
  'cursor': cursor,
  'events': events.toList(),
};

List<Json> _fixtureRows(Object? value) =>
    (value as List).map(asJsonMap).toList();

Json _fixture(String name) => asJsonMap(
  jsonDecode(File('../docs/api/examples/$name.json').readAsStringSync()),
);

Future<void> _until(
  SuperAgentTeamController model,
  bool Function() check,
) async {
  if (check()) return;
  final done = Completer<void>();
  void listener() {
    if (!done.isCompleted && check()) done.complete();
  }

  model.addListener(listener);
  try {
    await done.future.timeout(const Duration(seconds: 3));
  } finally {
    model.removeListener(listener);
  }
}

void main() {
  late FakeBackend backend;
  late SuperAgentTeamController model;
  Iterable<Json> actions(String action) => backend
      .callsTo('modules.action')
      .where((params) => params['action'] == action);
  setUp(() async {
    backend = FakeBackend();
    await backend.connect();
    backend.handlers['modules.contracts'] = (_) => _contract();
    backend.handlers['modules.state'] = (_) => _snapshot(0);
    model = SuperAgentTeamController(backend);
  });
  tearDown(() async {
    model.dispose();
    await backend.dispose();
  });

  test('replays coordinator progress and stops only the active turn', () async {
    Json turn(int n, String phase, {String? tool, String text = ''}) => {
      ..._message(n, text: text),
      'turnId': 'turn-$n',
      'state': 'streaming',
      'progress': {'phase': phase, 'tool': ?tool},
    };
    final queued = turn(2, 'queued');
    final reading = turn(1, 'tool', tool: 'team_status', text: '公开正文');
    backend.handlers['modules.state'] = (_) => _snapshot(2, messages: [reading, queued]);
    backend.handlers['modules.action'] = (params) {
      expect(params['action'], 'router.cancel');
      expect(params['turnId'], 'turn-1');
      return {'version': 1, 'cancelled': true};
    };
    await model.start();
    expect(model.activeRouterTurnId, 'turn-1');
    expect(model.routerStopping, isFalse);
    expect(teamRouterProgressText(reading), '正在查询团队进度…');
    expect(teamMessageBody(reading), '公开正文');
    expect(teamRouterProgressText(queued), '已收件，排队中…');
    expect(teamRouterProgressText({...reading, 'role': 'worker'}), isNull);
    await model.cancelRouter(turnId: model.activeRouterTurnId);

    backend.push(_push(_record(3, 'message.updated', {
      'message': turn(1, 'stopping', text: '公开正文'),
    })));
    await _until(model, () => model.cursor == 3);
    expect(model.routerStopping, isTrue);
    expect(teamRouterProgressText(model.messages.first), '正在停止…');

    backend.push(_push(_record(4, 'message.updated', {
      'message': {..._message(1, text: '公开正文'), 'state': 'interrupted'},
    })));
    await _until(model, () => model.cursor == 4);
    expect(model.activeRouterTurnId, isNull);
    expect(model.routerStopping, isFalse);
    expect(teamRouterProgressText(model.messages.first), isNull);
    expect(teamMessageBody(model.messages.first), '公开正文');
  });

  test(
    'buffers pushes during snapshot and fills gaps from multiple event pages',
    () async {
      final fixture = _fixture('super-agent-team');
      final snapshot = asJsonMap(fixture['snapshot']);
      final pushes = _fixtureRows(fixture['pushes']);
      final records = pushes.map((push) => asJsonMap(push['record'])).toList();
      final expected = asJsonMap(fixture['expected']);
      final pending = Completer<Json>();
      final requested = Completer<void>();
      backend.handlers['modules.state'] = (_) {
        requested.complete();
        return pending.future;
      };
      backend.handlers['modules.action'] = (params) {
        expect(params['id'], superAgentTeamId);
        expect(params['action'], 'events');
        return _page(
          expected['cursor'] as int,
          records
              .where((row) => (row['seq'] as int) > (params['after'] as int))
              .take(3),
        );
      };

      final opened = model.start();
      await requested.future;
      backend.push(
        _push(_record(999, 'ignored', const {}))..['id'] = 'another-module',
      );
      backend.push(
        _push(_record(snapshot['cursor'] as int, 'obsolete', const {})),
      );
      backend.push(pushes.last);
      backend.push(pushes.last);
      await Future<void>.delayed(Duration.zero);
      pending.complete(snapshot);
      await opened;

      expect(model.error, isNull);
      expect(model.cursor, expected['cursor']);
      expect(model.sessionId, 'team-router');
      expect(
        model.tasks.where((row) => row['status'] == 'completed').length,
        expected['completedTasks'],
      );
      expect(model.artifacts, hasLength(expected['deliverables'] as int));
      expect(
        model.attempts.every((row) => row['status'] == 'completed'),
        isTrue,
      );
      expect(
        model.operations.every((row) => row['status'] == 'applied'),
        isTrue,
      );
      expect(
        model.messages.where((row) => row['role'] == 'worker'),
        hasLength(2),
      );
      expect(
        model.messages.every((row) => row['state'] == 'completed'),
        isTrue,
      );
      expect(actions('events').take(3).map((row) => row['after']), [
        33,
        36,
        39,
      ]);
      expect(backend.callsTo('modules.state').single, {'id': superAgentTeamId});
      expect(
        backend.calls.where(
          (row) => row.method.startsWith('modules.conversation'),
        ),
        isEmpty,
      );
    },
  );

  test(
    'reads each changed source once and keeps only its public metadata',
    () async {
      final metadata = {
        'id': 'source-a',
        'name': '记录.md',
        'digest': 'digest',
        'bytes': 4,
      };
      backend.handlers['modules.action'] = (params) {
        expect(params['sourceId'], 'source-a');
        return {'version': 1, 'source': metadata, 'content': '原文'};
      };
      await model.start();
      final change = _push(
        _record(1, 'source.changed', {'sourceId': 'source-a'}),
      );
      backend.push(change);
      backend.push(change);
      await _until(model, () => model.cursor == 1);

      expect(model.sources.single, metadata);
      expect(actions('source'), hasLength(1));
      expect((await model.source('source-a'))['content'], '原文');
    },
  );

  test('reconnects through the host, retaining cursor until a different archive is found', () async {
    backend.handlers['modules.state'] = (_) =>
        _snapshot(4, messages: [_message(3)]);
    var switched = false;
    backend.handlers['modules.action'] = (params) {
      if (switched) throw CoreException('conflict', '本地记录已改变，请重新取全貌。');
      return _page(5, [
        _record(5, 'message.updated', {'message': _message(5)}),
      ]);
    };
    await model.start();
    backend.dropConnection();
    await _until(model, () => !model.connected);
    await backend.connect();
    await _until(model, () => model.cursor == 5);
    expect(model.messages.map((row) => row['id']), ['message-3', 'message-5']);
    expect(actions('events').single['after'], 4);
    expect(backend.callsTo('modules.state'), hasLength(1));
    expect(backend.callsTo('modules.contracts'), hasLength(2));

    switched = true;
    backend.handlers['modules.state'] = (_) =>
        _snapshot(1, messages: [_message(1)]);
    backend.dropConnection();
    await _until(model, () => !model.connected);
    await backend.connect();
    await _until(model, () => model.cursor == 1);
    expect(model.messages.single['id'], 'message-1');
    expect(actions('events').last['after'], 5);
    expect(model.error, isNull);
  });

  test('resnapshots unknown events and ignores earlier replies when the page leaves', () async {
    final pending = Completer<Json>();
    final requested = Completer<void>();
    var stateReads = 0;
    backend.handlers['modules.state'] = (_) {
      stateReads++;
      return switch (stateReads) {
        1 => _snapshot(0),
        2 => _restartSnapshot(pending, requested),
        _ => _snapshot(3, messages: [_message(3)]),
      };
    };
    await model.start();
    backend.push(
      _push({..._record(1, 'future.update', const {}), 'version': 2}),
    );
    await requested.future.timeout(const Duration(seconds: 3));
    model.stop();
    await model.start();
    pending.complete(_snapshot(1, messages: [_message(1)]));
    await Future<void>.delayed(Duration.zero);
    expect(model.cursor, 3);
    expect(model.messages.single['id'], 'message-3');
    expect(model.error, isNull);
  });

  test(
    'uses the real pause and recovery sequence without reporting early success',
    () async {
      final fixture = _fixture('super-agent-team-recovery');
      backend.handlers['modules.state'] = (_) => fixture['open'];
      await model.start();
      for (final step in _fixtureRows(fixture['steps'])) {
        final replay = asJsonMap(step['replay']);
        for (final event in _fixtureRows(replay['events'])) {
          backend.push(_push(event));
        }
        await _until(model, () => model.cursor == replay['cursor']);
        expect(model.tasks.single['status'], step['status']);
      }
      expect(model.operations.single['status'], 'not_applied');
      expect(model.error, isNull);
    },
  );

  test(
    'pages history by creation sequence and keeps concurrent live text',
    () async {
      final pending = Completer<Json>();
      final newerMessage = _message(70, text: '实时原话');
      backend.handlers['modules.state'] = (_) => _snapshot(
        150,
        messages: [for (var seq = 71; seq <= 150; seq++) _message(seq)],
      );
      backend.handlers['modules.action'] = (params) =>
          switch (params['before']) {
            71 => pending.future,
            21 => {
              'version': 1,
              'messages': [_message(20)],
            },
            _ => throw StateError(
              'Unexpected history cursor: ${params['before']}',
            ),
          };
      await model.start();
      final before = model.loadOlderMessages();
      expect(model.loadOlderMessages(), same(before));
      expect(model.loadingHistory, isTrue);
      backend.push(
        _push(_record(151, 'message.updated', {'message': newerMessage})),
      );
      await _until(model, () => model.cursor == 151);
      pending.complete({
        'version': 1,
        'messages': [for (var seq = 70; seq >= 21; seq--) _message(seq)],
      });
      await before;
      expect(model.messages.first['createdSeq'], 21);
      expect(
        model.messages.singleWhere((row) => row['id'] == 'message-70'),
        newerMessage,
      );
      expect(model.hasMoreHistory, isTrue);
      await model.loadOlderMessages();
      expect(model.messages.first['createdSeq'], 20);
      expect(model.hasMoreHistory, isFalse);
      expect(actions('history').map((row) => row['before']), [71, 21]);
    },
  );

  test('keeps command IDs through ambiguous failures and creates new IDs for new intents', () async {
    final pending = Completer<Json>();
    backend.handlers['modules.action'] = (params) {
      if (params['action'] == 'events') return _page(0, []);
      expect(params['action'], 'send');
      if (actions('send').length == 1) return pending.future;
      return {
        'version': 1,
        'sessionId': 'team-router',
        'messageId': 'accepted',
        'turnId': 'accepted',
      };
    };
    await model.start();
    final failed = model.send('请派工', sourceIds: ['source-a']);
    expect(model.send('请派工', sourceIds: ['source-a']), same(failed));
    final failure = expectLater(
      failed,
      throwsA(isA<CoreDisconnectedException>()),
    );
    await Future<void>.delayed(Duration.zero);
    pending.completeError(CoreDisconnectedException());
    backend.dropConnection();
    await failure;
    await backend.connect();
    await _until(
      model,
      () => model.connected && model.error == null && model.available,
    );

    expect(
      (await model.send('请派工', sourceIds: ['source-a']))['messageId'],
      'accepted',
    );
    expect(model.tasks, isEmpty);
    expect(model.messages, isEmpty);
    await model.send('请派工', sourceIds: ['source-a']);
    final ids = actions('send').map((row) => row['commandId']).toList();
    expect(ids, hasLength(3));
    expect(ids[0], ids[1]);
    expect(ids[2], isNot(ids[0]));
    expect(
      actions('send').every((row) => !row.containsKey('sessionId')),
      isTrue,
    );
  });

  test('task commands serialize per target; recovery identifies just one operation', () async {
    final pause = Completer<Json>();
    backend.handlers['modules.action'] = (params) => switch (params['action']) {
      'task.pause' => pause.future,
      'task.priority' => {
        'version': 1,
        'task': {'id': params['taskId'], 'priority': params['priority']},
      },
      'recovery.resolve' => {
        'version': 1,
        'operation': {'id': params['operationId'], 'status': params['outcome']},
      },
      _ => throw StateError('Unexpected action'),
    };
    await model.start();
    final pausing = model.pauseTask('a');
    expect(model.isTaskBusy('a'), isTrue);
    expect(model.pauseTask('a'), same(pausing));
    await expectLater(model.cancelTask('a'), throwsA(isA<CoreException>()));
    expect((await model.setTaskPriority('b', 100))['priority'], 100);
    pause.complete({
      'version': 1,
      'task': {'id': 'a', 'status': 'pausing'},
    });
    expect((await pausing)['status'], 'pausing');
    expect(model.isTaskBusy('a'), isFalse);
    expect(actions('task.pause').single['commandId'], isA<String>());
    expect(actions('task.cancel'), isEmpty);

    final resolution = model.resolveRecovery(
      'operation-a',
      'applied',
      '已核对交付文件',
    );
    expect(model.isOperationBusy('operation-a'), isTrue);
    expect((await resolution)['status'], 'applied');
    expect(actions('recovery.resolve').single, {
      'id': superAgentTeamId,
      'action': 'recovery.resolve',
      'operationId': 'operation-a',
      'outcome': 'applied',
      'evidence': '已核对交付文件',
    });
  });

  test(
    'checks current lifecycle before exposing the fixed team data',
    () async {
      backend.handlers['modules.contracts'] = (_) => _contract(active: false);
      await model.start();
      expect(model.initialized, isFalse);
      expect(model.error, contains('尚未启用'));
      expect(backend.callsTo('modules.state'), isEmpty);

      backend.handlers['modules.contracts'] = (_) => _contract(version: 2);
      await model.refresh();
      expect(model.error, contains('不兼容'));
      expect(model.available, isFalse);
      expect(backend.callsTo('modules.state'), isEmpty);

      backend.handlers['modules.contracts'] = (_) => _contract();
      backend.handlers['modules.state'] = (_) => {
        ..._snapshot(0),
        'sessionId': 'another-conversation',
      };
      await model.refresh();
      expect(model.error, contains('固定团队对话'));
      expect(model.initialized, isFalse);

      backend.handlers['modules.state'] = (_) => _snapshot(0);
      await model.refresh();
      expect(model.available, isTrue);
      backend.push(
        _push(
          _record(1, 'team.availability', {
            'availability': {
              'available': false,
              'reason': 'memory_unavailable',
            },
          }),
        ),
      );
      await _until(model, () => model.cursor == 1);
      expect(model.available, isFalse);
      expect(model.connected, isTrue);
      expect(model.initialized, isTrue);
      expect(model.availability['reason'], 'memory_unavailable');
    },
  );
}

Future<Json> _restartSnapshot(
  Completer<Json> pending,
  Completer<void> requested,
) {
  requested.complete();
  return pending.future;
}
