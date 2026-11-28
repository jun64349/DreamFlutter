import 'dart:async';
import 'dart:convert';
import 'dart:ui' as ui;

import 'package:dreamflutter/state/super_agent_team.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/common.dart' show memoryImageOf;
import 'package:dreamflutter/ui/team_graph_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'fake_backend.dart';

const _now = 1795420800000;

Future<String> _png(Color color) async {
  final recorder = ui.PictureRecorder();
  Canvas(recorder).drawColor(color, BlendMode.src);
  final picture = recorder.endRecording();
  final image = await picture.toImage(80, 55);
  final bytes = (await image.toByteData(format: ui.ImageByteFormat.png))!;
  picture.dispose();
  image.dispose();
  return base64Encode(
    bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes),
  );
}

Json _task(
  String id,
  String title,
  String status, {
  List<String> sourceIds = const [],
  String? parentTaskId,
}) => {
  'id': id,
  'title': title,
  'instructions': '检查资料并登记结论。',
  'status': status,
  'updatedAt': _now,
  'sourceIds': sourceIds,
  'parentTaskId': ?parentTaskId,
  'profile': {'model': 'fixture/configured', 'contextTokens': 32768},
};

Json _attempt(
  String id,
  String taskId,
  int generation,
  String status, {
  String? tool,
}) => {
  'id': id,
  'attemptId': id,
  'taskId': taskId,
  'generation': generation,
  'status': status,
  'phase': tool == null ? 'model' : 'tool',
  'workspace': 'workspaces/$id',
  'startedAt': _now + generation,
  'lastActivityAt': _now,
  'lastProgressAt': _now,
  'model': 'fixture/actual',
  'tool': ?tool,
};

Json _message(
  String id,
  String taskId,
  String attemptId,
  int createdSeq,
  String text,
) => {
  'id': id,
  'taskId': taskId,
  'attemptId': attemptId,
  'createdSeq': createdSeq,
  'role': 'worker',
  'state': 'streaming',
  'updatedAt': _now,
  'text': text,
};

Json _edge(String kind, String from, String to) => {
  'id': '$kind-$from-$to',
  'kind': kind,
  'from': from,
  'to': to,
};

Finder _key(String id) => find.byKey(ValueKey('team-graph-$id'));

Finder _panel(String id) =>
    find.byKey(PageStorageKey('team-graph-inspector-$id'));

Finder _in(Finder parent, Finder matching) =>
    find.descendant(of: parent, matching: matching);

Future<void> _tap(WidgetTester tester, Finder target) async {
  await tester.ensureVisible(target);
  await tester.pump();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

void main() {
  late FakeBackend backend;
  late SuperAgentTeamController model;
  late Json snapshot;
  late int sequence;
  late Json first;
  late Json second;
  late Json original;
  late Json source;
  late Json deliverable;

  void push(String type, Json data) => backend.push({
    'event': 'modules.team.event',
    'id': superAgentTeamId,
    'record': {
      'version': 1,
      'type': type,
      'seq': ++sequence,
      'at': _now,
      'data': data,
    },
  });

  Iterable<Json> actions(String action) =>
      backend.callsTo('modules.action').where((row) => row['action'] == action);

  Future<void> open(
    WidgetTester tester, {
    String? taskId,
    Size size = const Size(1320, 855),
    Brightness brightness = Brightness.light,
    double scale = 1,
    ValueChanged<String>? onAskRouter,
    ValueNotifier<bool>? visible,
    bool autoSelectFirst = true,
    bool dismissibleInspector = false,
    Map<String, String> modelLabels = const {},
  }) async {
    await tester.binding.setSurfaceSize(size);
    await model.start();
    await tester.pumpWidget(
      MaterialApp(
        theme: buildTheme(brightness),
        home: Builder(
          builder: (context) => MediaQuery(
            data: MediaQuery.of(context)
                .copyWith(textScaler: TextScaler.linear(scale)),
            child: Scaffold(
              body: visible == null
                  ? TeamGraphView(
                      model: model,
                      taskId: taskId,
                      onAskRouter: onAskRouter,
                      autoSelectFirst: autoSelectFirst,
                      dismissibleInspector: dismissibleInspector,
                      modelLabels: modelLabels,
                    )
                  : ValueListenableBuilder(
                      valueListenable: visible,
                      builder: (context, value, _) => TeamGraphView(
                        model: model,
                        taskId: taskId,
                        visible: value,
                        autoSelectFirst: autoSelectFirst,
                        dismissibleInspector: dismissibleInspector,
                        modelLabels: modelLabels,
                      ),
                    ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox());
      await tester.binding.setSurfaceSize(null);
    });
  }

  setUp(() async {
    backend = FakeBackend();
    await backend.connect();
    model = SuperAgentTeamController(backend);
    sequence = 20;
    first = _task('a', '资料核对', 'running', sourceIds: ['input']);
    second = _task('b', '兼容检查', 'running');
    original = _message('first', 'a', 'run-a', 11, '已读第一段。');
    source = {'id': 'input', 'name': '原始记录.txt', 'digest': 'source-digest'};
    deliverable = {
      'id': 'delivery-v2',
      'name': '结论.md',
      'version': 2,
      'taskId': 'b',
      'attemptId': 'run-b',
      'digest': 'artifact-digest',
      'path': 'artifacts/结论.md',
      'consumes': ['input'],
    };
    snapshot = {
      'version': 1,
      'sessionId': 'team-router',
      'cursor': sequence,
      'availability': {'available': true},
      'tasks': [first, second],
      'attempts': [
        _attempt('run-a', 'a', 1, 'running', tool: 'read_source'),
        _attempt('run-b', 'b', 1, 'running'),
      ],
      'messages': [
        original,
        _message('second', 'b', 'run-b', 12, '正在核对 Windows 支持。'),
      ],
      'sources': [source],
      'artifacts': [deliverable],
      'operations': [],
      'alerts': [],
      'edges': [
        _edge('assigned', 'router', 'a'),
        _edge('assigned', 'router', 'b'),
        _edge('assigned', 'a', 'run-a'),
        _edge('assigned', 'b', 'run-b'),
        _edge('workspace', 'run-a', 'workspaces/run-a'),
        _edge('provided', 'input', 'a'),
        _edge('consumes', 'input', 'run-a'),
        _edge('produced', 'run-b', 'delivery-v2'),
      ],
    };
    backend.handlers['modules.contracts'] = (_) => {
      'version': 1,
      'modules': [
        {
          'id': superAgentTeamId,
          'contractVersion': 1,
          'lifecycle': {'active': true},
        },
      ],
    };
    backend.handlers['modules.state'] = (_) => snapshot;
    backend.handlers['modules.action'] = (request) =>
        switch (request['action']) {
          'task' => {
            'version': 1,
            'task': (snapshot['tasks'] as List).whereType<Json>().firstWhere(
              (task) => task['id'] == request['taskId'],
            ),
            'messages': request['taskId'] == 'a' ? [original] : [],
          },
          'message' => {
            'version': 1,
            'message': {...original, 'text': '后端能回查的完整原话。'},
          },
          'source' => {'version': 1, 'source': source, 'content': '原始文件正文'},
          'artifact' => {
            'version': 1,
            'artifact': deliverable,
            'content': '登记保存的第二版正文',
          },
          'task.pause' => {
            'version': 1,
            'task': {...first, 'status': 'pausing'},
          },
          'task.resume' => {
            'version': 1,
            'task': {...first, 'status': 'queued'},
          },
          _ => throw StateError('Unexpected action ${request['action']}'),
        };
  });

  tearDown(() async {
    model.dispose();
    await backend.dispose();
  });

  testWidgets(
    'shows current stage and keeps exact work order records behind their read actions',
    (tester) async {
      String? draft;
      await open(tester, onAskRouter: (text) => draft = text);
      expect(find.text('协作关系'), findsOneWidget);
      final panel = _panel('a');
      expect(_in(panel, find.text('读取资料')).hitTestable(), findsOneWidget);
      expect(_in(_key('node-a'), find.text('读取资料')), findsOneWidget);
      expect(_in(panel, find.text('最近活动')).hitTestable(), findsOneWidget);
      expect(_in(panel, _key('pause-a')).hitTestable(), findsOneWidget);
      expect(_in(panel, find.text('已读第一段。')), findsOneWidget);
      expect(find.text('正在核对 Windows 支持。'), findsNothing);
      expect(find.text('检查资料并登记结论。'), findsNothing);
      for (final value in [
        'workspaces/run-a',
        'read_source',
        'fixture/configured',
        'fixture/actual',
      ]) {
        expect(find.textContaining(value, findRichText: true), findsNothing);
      }
      expect(actions('message'), isEmpty);
      expect(actions('source'), isEmpty);

      await _tap(tester, find.text('工单要求'));
      expect(_in(panel, find.text('检查资料并登记结论。')), findsOneWidget);
      await _tap(tester, find.text('工单要求'));
      await _tap(tester, find.text('运行记录'));
      expect(
        find.textContaining('workspaces/run-a', findRichText: true),
        findsNothing,
      );
      expect(
        find.textContaining('fixture/actual', findRichText: true),
        findsNothing,
      );
      await _tap(tester, find.text('技术信息'));
      for (final value in [
        'workspaces/run-a',
        'read_source',
        'fixture/configured',
        'fixture/actual',
      ]) {
        expect(
          _in(panel, find.textContaining(value, findRichText: true)),
          findsOneWidget,
        );
      }

      push('attempt.activity', {
        'attempt': _attempt('run-a', 'a', 1, 'running'),
      });
      push('message.updated', {
        'message': {...original, 'text': '已读完整份原始记录。'},
      });
      await tester.pumpAndSettle();
      expect(find.text('已读第一段。'), findsNothing);
      expect(_in(_key('node-a'), find.text('等模型回应')), findsOneWidget);
      expect(_in(panel, find.text('等模型回应')), findsOneWidget);
      expect(_in(panel, find.text('已读完整份原始记录。')), findsOneWidget);
      await _tap(tester, _key('message-first'));
      expect(actions('message').single['messageId'], 'first');
      expect(find.text('后端能回查的完整原话。'), findsOneWidget);
      await _tap(tester, find.text('关闭'));

      expect(_key('source-input'), findsNothing);
      await _tap(tester, find.text('资料与子工单'));
      await _tap(tester, _key('source-input'));
      expect(actions('source').single['sourceId'], 'input');
      expect(find.text('原始文件正文'), findsOneWidget);
      await _tap(tester, find.text('关闭'));

      await _tap(tester, _key('node-b'));
      expect(actions('task').last['taskId'], 'b');
      expect(_in(_panel('b'), find.text('正在核对 Windows 支持。')), findsOneWidget);
      await _tap(tester, _key('ask-router'));
      expect(draft, '「兼容检查」进展如何？请引用执行者的原话。');
      expect(actions('send'), isEmpty);
      await _tap(tester, _key('artifact-delivery-v2'));
      expect(actions('artifact').single['artifactId'], 'delivery-v2');
      expect(find.text('SHA-256 · artifact-digest'), findsNothing);
      expect(find.textContaining('artifacts/结论.md'), findsNothing);
      expect(find.text('登记保存的第二版正文'), findsOneWidget);
      await _tap(tester, _key('consumed-input'));
      expect(actions('source').last['sourceId'], 'input');
      expect(find.text('原始文件正文'), findsOneWidget);
      await _tap(tester, find.text('关闭').hitTestable());
      await _tap(tester, find.text('文件信息'));
      expect(find.text('SHA-256 · artifact-digest'), findsOneWidget);
      expect(find.text('登记路径 · artifacts/结论.md'), findsOneWidget);
      expect(_in(find.byType(AlertDialog), find.text('版本 2')), findsOneWidget);
      expect(find.text('登记保存的第二版正文'), findsOneWidget);
    },
  );

  testWidgets(
    'cleans Markdown in the activity preview and keeps the original',
    (tester) async {
      const markdown =
          '## 样本编号复核\n\n已核对 **编号** 和 [登记表](https://example.test/rows)。';
      original['text'] = markdown;
      final fallback = backend.handlers['modules.action']!;
      backend.handlers['modules.action'] = (request) =>
          request['action'] == 'message'
          ? {'version': 1, 'message': original}
          : fallback(request);

      await open(tester);
      final panel = _panel('a');
      final preview = _in(panel, find.text('样本编号复核\n已核对 编号 和 登记表。'));
      expect(tester.widget<Text>(preview).maxLines, 2);
      expect(find.textContaining('## 样本编号复核'), findsNothing);
      expect(find.textContaining('example.test'), findsNothing);
      expect(actions('message'), isEmpty);

      await _tap(tester, _key('message-first'));
      expect(actions('message').single['messageId'], 'first');
      final record = _in(find.byType(AlertDialog), find.byType(SelectableText));
      expect(tester.widget<SelectableText>(record).data, markdown);
    },
  );

  testWidgets(
    'waits for pause and resume events and preserves prior attempts',
    (tester) async {
      await open(tester);
      await _tap(tester, _key('pause-a'));
      expect(actions('task.pause').single['taskId'], 'a');
      push('task.control', {
        'task': {...first, 'status': 'pausing'},
        'action': 'pause',
      });
      await tester.pumpAndSettle();
      expect(find.text('正在暂停'), findsWidgets);
      expect(_key('resume-a'), findsNothing);
      expect(_in(_panel('a'), find.text('已读第一段。')), findsOneWidget);
      expect(_in(_key('node-b'), find.text('等模型回应')), findsOneWidget);

      push('attempt.finished', {
        'attempt': _attempt('run-a', 'a', 1, 'paused'),
        'task': {...first, 'status': 'paused'},
      });
      await tester.pumpAndSettle();
      expect(find.text('已暂停'), findsWidgets);
      await _tap(tester, _key('resume-a'));
      expect(actions('task.resume').single['taskId'], 'a');
      push('attempt.started', {
        'attempt': _attempt('run-a-2', 'a', 2, 'running'),
        'task': first,
      });
      await tester.pumpAndSettle();
      await _tap(tester, find.text('全部关系'));
      expect(_key('node-run-a'), findsOneWidget);
      expect(_key('node-run-a-2'), findsOneWidget);
      await _tap(tester, find.text('运行记录'));
      expect(find.text('执行者 · 第 2 次'), findsOneWidget);
      await _tap(tester, _key('history-run-a'));
      expect(_in(_panel('run-a'), find.text('执行者 · 第 1 次')), findsOneWidget);
      expect(_in(_panel('run-a'), _key('message-first')), findsOneWidget);
      expect(_key('pause-a'), findsNothing);
      await _tap(tester, find.text('查看当前工单'));
      expect(_in(_panel('a'), _key('pause-a')), findsOneWidget);
    },
  );

  testWidgets(
    'confirms one unknown receipt and waits for paused status before offering resume',
    (tester) async {
      final operation = <String, dynamic>{
        'id': 'write-a',
        'taskId': 'a',
        'attemptId': 'run-a',
        'kind': 'artifact.write',
        'target': '结论.md',
        'status': 'unknown',
        'evidence': '重启前没有收到写入回执。',
      };
      snapshot['tasks'] = [
        {...first, 'status': 'needs_recovery'},
        second,
      ];
      snapshot['attempts'] = [
        _attempt('run-a', 'a', 1, 'interrupted'),
        _attempt('run-b', 'b', 1, 'running'),
      ];
      snapshot['operations'] = [
        operation,
        {...operation, 'id': 'write-b', 'taskId': 'b'},
      ];
      final fallback = backend.handlers['modules.action']!;
      backend.handlers['modules.action'] = (request) {
        if (request['action'] != 'recovery.resolve') return fallback(request);
        return {
          'version': 1,
          'operation': {
            ...operation,
            'status': request['outcome'],
            'evidence': request['evidence'],
          },
        };
      };
      await open(tester);
      expect(_key('resume-a'), findsNothing);
      expect(_key('recovery-write-b'), findsNothing);
      await _tap(tester, _key('recovery-write-a'));
      await _tap(tester, _key('recovery-not-applied'));
      expect(find.text('请填写核实依据'), findsOneWidget);
      expect(actions('recovery.resolve'), isEmpty);
      await tester.enterText(_key('recovery-evidence'), '核对后没有找到这份成果。');
      await _tap(tester, _key('recovery-not-applied'));
      final request = actions('recovery.resolve').single;
      expect(request['operationId'], 'write-a');
      expect(request['outcome'], 'not_applied');
      expect(request['evidence'], '核对后没有找到这份成果。');
      push('operation.receipt', {
        'operation': {
          ...operation,
          'status': 'not_applied',
          'evidence': request['evidence'],
        },
      });
      push('task.status', {
        'task': {...first, 'status': 'paused'},
      });
      await tester.pumpAndSettle();
      expect(_key('recovery-write-a'), findsNothing);
      expect(_key('resume-a'), findsOneWidget);
      expect(actions('task.resume'), isEmpty);
    },
  );

  testWidgets(
    'supports a narrow dark window with enlarged text and keyboard selection',
    (tester) async {
      await open(
        tester,
        taskId: 'b',
        size: const Size(420, 660),
        brightness: Brightness.dark,
        scale: 1.5,
      );
      expect(actions('task').single['taskId'], 'b');
      final semantics = tester.ensureSemantics();
      try {
        expect(tester.getSemantics(_key('node-b')).label, contains('兼容检查'));
      } finally {
        semantics.dispose();
      }
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(find.text('派工至 · 资料核对'), findsOneWidget);
      final back = _key('back-to-overview');
      expect(back.hitTestable(), findsOneWidget);
      expect(tester.widget<TextButton>(back).focusNode!.hasFocus, isTrue);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(find.text('协作关系').hitTestable(), findsOneWidget);
      await _tap(tester, _key('node-a'));
      expect(actions('task').last['taskId'], 'a');
      expect(tester.takeException(), isNull);
    },
  );

  for (final (label, size, scale) in [
    ('wide', const Size(1420, 800), 1.25),
    ('stacked', const Size(720, 700), 1.25),
    ('short', const Size(720, 330), 1.25),
  ]) {
    testWidgets('opens a $label inspector without covering the diagram', (
      tester,
    ) async {
      await open(
        tester,
        size: size,
        scale: scale,
        autoSelectFirst: false,
        dismissibleInspector: true,
      );
      final overview = find.byKey(const PageStorageKey('team-graph-overview'));
      final pane = find.byKey(const ValueKey('team-inspector'));
      final close = _key('close-inspector');
      expect(pane, findsNothing);
      await _tap(tester, _key('node-b'));
      expect(actions('task').single['taskId'], 'b');
      expect(close.hitTestable(), findsOneWidget);
      expect(_in(_panel('b'), find.text('兼容检查')), findsOneWidget);
      if (label == 'short') {
        expect(overview, findsNothing);
      } else {
        final details = tester.getRect(pane);
        final diagram = tester.getRect(overview);
        expect(diagram.overlaps(details), isFalse);
        expect(
          label == 'wide' ? details.left : details.top,
          greaterThanOrEqualTo(
            label == 'wide' ? diagram.right : diagram.bottom,
          ),
        );
        expect(_key('node-b').hitTestable(), findsOneWidget);
      }
      await _tap(tester, close);
      expect(pane, findsNothing);
      expect(overview.hitTestable(), findsOneWidget);
      expect(_key('node-b').hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets(
    'keeps current families above history and all tasks in relations',
    (tester) async {
      second['status'] = 'needs_recovery';
      final archivedParent = _task('old', '已完成的任务', 'completed');
      final parkedChild = _task(
        'old-child',
        '已完成的子任务',
        'completed',
        parentTaskId: 'a',
      );
      final archivedChild = _task(
        'archived-child',
        '已结束工位中的子任务',
        'completed',
        parentTaskId: 'old',
      );
      final activeParent = _task('anchor', '活跃子任务的父工单', 'completed');
      final activeChild = _task(
        'sub',
        '还在运行的子任务',
        'running',
        parentTaskId: 'anchor',
      );
      snapshot['tasks'] = [
        archivedParent,
        archivedChild,
        parkedChild,
        second,
        first,
        activeParent,
        activeChild,
      ];
      (snapshot['edges'] as List<Json>).addAll([
        _edge('delegated', 'run-a', 'old-child'),
        _edge('delegated', 'anchor', 'sub'),
      ]);
      await open(tester, size: const Size(450, 800));
      final current = _key('node-a');
      final pending = _key('node-b');
      final anchor = _key('node-anchor');
      final sub = _key('node-sub');
      final history = _key('node-old');
      final parked = _key('node-old-child');
      final historyChild = _key('node-archived-child');
      final toggle = _key('toggle-history');
      double top(Finder finder) => tester.getTopLeft(finder).dy;

      expect(actions('task').single['taskId'], 'b');
      expect(top(anchor), greaterThan(top(current)));
      expect(top(sub), greaterThan(tester.getBottomLeft(anchor).dy));
      expect(top(pending), greaterThan(top(sub)));
      expect(parked, findsOneWidget);
      expect(top(parked), greaterThan(tester.getBottomLeft(current).dy));
      expect(history, findsNothing);
      expect(historyChild, findsNothing);

      await _tap(tester, toggle);
      expect(top(history), greaterThan(top(pending)));
      expect(top(historyChild), greaterThan(tester.getBottomLeft(history).dy));
      await _tap(tester, historyChild);
      expect(actions('task').last['taskId'], 'archived-child');

      await _tap(tester, toggle);
      expect(historyChild, findsNothing);
      await _tap(tester, find.text('全部关系'));
      expect(_key('expanded-node-old'), findsOneWidget);
      expect(_key('expanded-node-old-child'), findsOneWidget);
      expect(_key('expanded-node-archived-child'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  for (final (size, scale) in [
    (const Size(740, 660), 1.25),
    (const Size(360, 660), 2.5),
    (const Size(1100, 660), 2.5),
  ]) {
    testWidgets('keeps subtask layout readable at $size and $scale×', (
      tester,
    ) async {
      second['parentTaskId'] = 'a';
      const reply = '子工单已核对原始资料和上一版报告。\n发现适用范围不同，需要标注区别。';
      snapshot['messages'] = [
        original,
        _message('second', 'b', 'run-b', 12, reply),
      ];
      (snapshot['edges'] as List).add(_edge('delegated', 'run-a', 'b'));
      await open(
        tester,
        size: size,
        scale: scale,
        autoSelectFirst: false,
        dismissibleInspector: true,
      );
      final parent = tester.getRect(_key('node-a'));
      final child = tester.getRect(_key('node-b'));
      expect(child.top, greaterThan(parent.bottom));
      expect(_in(_key('node-b'), find.text('等模型回应')), findsOneWidget);
      expect(find.text(reply), findsNothing);
      await _tap(tester, _key('node-b'));
      final preview = _in(_panel('b'), find.text(reply));
      expect(tester.widget<Text>(preview).maxLines, 2);
      expect(tester.widget<Text>(preview).overflow, TextOverflow.ellipsis);
      await tester.ensureVisible(preview);
      await tester.pump();
      final viewport = tester.getRect(_panel('b'));
      final excerpt = tester.getRect(preview);
      expect(excerpt.top, greaterThanOrEqualTo(viewport.top));
      expect(excerpt.bottom, lessThanOrEqualTo(viewport.bottom));
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('opens a consumed subtask as a work order and files as files', (
    tester,
  ) async {
    second['status'] = 'completed';
    second['parentTaskId'] = 'a';
    second['summary'] = '子工单的检查结论。';
    snapshot['messages'] = [original];
    snapshot['attempts'] = [
      _attempt('run-a', 'a', 1, 'running'),
      _attempt('run-b', 'b', 1, 'completed'),
    ];
    (snapshot['edges'] as List<Json>).addAll([
      _edge('delegated', 'run-a', 'b'),
      _edge('consumes', 'b', 'run-a'),
      _edge('consumes', 'delivery-v2', 'run-a'),
    ]);
    await open(tester);

    final results = find.text('子工单结果');
    expect(results, findsNothing);
    await _tap(tester, find.text('资料与子工单'));
    expect(results, findsOneWidget);
    expect(find.text('来源文件'), findsOneWidget);
    expect(_key('source-b'), findsNothing);

    await _tap(tester, _key('source-input'));
    expect(actions('source').single['sourceId'], 'input');
    expect(find.text('原始文件正文'), findsOneWidget);
    await _tap(tester, find.text('关闭'));

    await _tap(tester, _key('artifact-delivery-v2'));
    expect(actions('artifact').single['artifactId'], 'delivery-v2');
    await _tap(tester, find.text('关闭'));

    await _tap(tester, _key('child-result-b'));
    expect(actions('task').last['taskId'], 'b');
    expect(find.text('子工单的检查结论。'), findsOneWidget);
    expect(actions('source'), hasLength(1));
    expect(tester.takeException(), isNull);
  });

  testWidgets('opens the specified completed result before other files', (
    tester,
  ) async {
    second.addAll({'status': 'completed', 'outputName': '结论.md'});
    final extra = {
      ...deliverable,
      'id': 'run-log',
      'name': '执行日志.txt',
      'version': 1,
      'createdAt': _now + 1,
    };
    deliverable['createdAt'] = _now;
    snapshot['artifacts'] = [deliverable, extra];
    snapshot['attempts'] = [
      _attempt('run-a', 'a', 1, 'running'),
      _attempt('run-b', 'b', 1, 'completed'),
    ];
    final fallback = backend.handlers['modules.action']!;
    backend.handlers['modules.action'] = (request) =>
        request['action'] == 'artifact' && request['artifactId'] == 'run-log'
        ? {'version': 1, 'artifact': extra, 'content': '另存的执行日志'}
        : fallback(request);

    await open(tester, taskId: 'b', dismissibleInspector: true);
    final panel = _panel('b');
    final result = _in(panel, _key('artifact-delivery-v2'));
    expect(_in(panel, find.text('已完成')).hitTestable(), findsOneWidget);
    expect(result.hitTestable(), findsOneWidget);
    expect(_in(result, find.text('打开 结论.md · 版本 2')), findsOneWidget);
    expect(_in(panel, _key('artifact-run-log')), findsNothing);
    expect(actions('artifact'), isEmpty);
    await _tap(tester, result);
    expect(actions('artifact').single['artifactId'], 'delivery-v2');
    expect(find.text('登记保存的第二版正文'), findsOneWidget);
    await _tap(tester, find.text('关闭'));
    await _tap(tester, find.text('其他成果（1）'));
    await _tap(tester, _in(panel, _key('artifact-run-log')));
    expect(actions('artifact').last['artifactId'], 'run-log');
    expect(find.text('另存的执行日志'), findsOneWidget);
  });

  testWidgets(
    'defers graph reads while hidden and retains task selection when returning',
    (tester) async {
      final visible = ValueNotifier(false);
      addTearDown(visible.dispose);
      await open(tester, visible: visible);
      expect(find.text('协作关系'), findsNothing);
      expect(actions('task'), isEmpty);

      visible.value = true;
      await tester.pumpAndSettle();
      await _tap(tester, _key('node-b'));
      expect(actions('task').last['taskId'], 'b');
      final count = actions('task').length;

      visible.value = false;
      await tester.pumpAndSettle();
      push('message.updated', {
        'message': _message('second', 'b', 'run-b', 12, '新版公开回复。'),
      });
      await tester.pumpAndSettle();
      expect(actions('task'), hasLength(count));
      expect(find.text('新版公开回复。'), findsNothing);

      visible.value = true;
      await tester.pumpAndSettle();
      expect(actions('task').last['taskId'], 'b');
      expect(find.text('新版公开回复。'), findsWidgets);
    },
  );

  testWidgets('summarizes archived provider failure once in the work order', (
    tester,
  ) async {
    const page =
        'HTTP 513\n<!DOCTYPE html><html><style>.raw-proxy{}</style></html>';
    const friendly = '模型服务返回 HTTP 513，请稍后重试。';
    final failedTask = {..._task('a', '上下文窗口1', 'failed'), 'error': page};
    final failedAttempt = {
      ..._attempt('run-a', 'a', 1, 'failed'),
      'error': page,
    };
    final failedReply = {
      ..._message('failed', 'a', 'run-a', 13, page),
      'state': 'failed',
    };
    snapshot['tasks'] = [failedTask, second];
    snapshot['attempts'] = [failedAttempt];
    snapshot['messages'] = [original, failedReply];
    backend.handlers['modules.action'] = (request) =>
        switch (request['action']) {
          'task' => {
            'version': 1,
            'task': failedTask,
            'messages': [failedReply, original],
          },
          'message' => {
            'version': 1,
            'message': request['messageId'] == 'failed'
                ? failedReply
                : original,
          },
          _ => throw StateError('Unexpected action ${request['action']}'),
        };
    await open(tester, taskId: 'a');
    final inspector = _panel('a');
    expect(_in(inspector, find.text(friendly)).hitTestable(), findsOneWidget);
    expect(_in(inspector, _key('resume-a')).hitTestable(), findsOneWidget);
    await _tap(tester, find.text('运行记录'));
    expect(
      find.descendant(of: inspector, matching: find.text(friendly)),
      findsOneWidget,
    );
    expect(find.textContaining('raw-proxy', findRichText: true), findsNothing);
    await _tap(tester, _key('message-failed'));
    expect(find.text(friendly), findsWidgets);
    expect(
      tester.widget<SelectableText>(find.byType(SelectableText)).data,
      friendly,
    );
    await _tap(tester, find.text('关闭'));
    await _tap(tester, find.text('较早的公开回复'));
    await _tap(tester, _key('message-first'));
    expect(find.text('已读第一段。'), findsWidgets);
  });

  testWidgets(
    'pages work order replies independently and discards a late page after switching',
    (tester) async {
      final detailMessages = [
        for (var i = 60; i >= 31; i--)
          _message('work-$i', 'a', 'run-a', i, '工作记录 $i'),
      ];
      final live = _message('work-30', 'a', 'run-a', 30, '更新后的较早记录');
      final archived = _message('work-30', 'a', 'run-a', 30, '过时的较早记录');
      final lateRead = Completer<Json>();
      final other = _message('work-other', 'a', 'run-a', 20, '应丢弃的较早记录');
      final older = _message('work-19', 'a', 'run-a', 19, '新读出的巡检原话')
        ..['role'] = 'watchdog';
      snapshot['cursor'] = 60;
      snapshot['messages'] = [live, detailMessages.first];
      var historyCalls = 0;
      backend.handlers['modules.action'] = (request) =>
          switch (request['action']) {
            'task' when request['taskId'] == 'a' => {
              'version': 1,
              'task': first,
              'messages': detailMessages,
            },
            'task' => {'version': 1, 'task': second, 'messages': <Json>[]},
            'history' => switch (++historyCalls) {
              1 => lateRead.future,
              _ => {
                'version': 1,
                'messages': [archived, older],
              },
            },
            _ => throw StateError('Unexpected action ${request['action']}'),
          };
      await open(tester);
      await _tap(tester, find.text('较早的公开回复'));
      final history = _key('task-history-a');
      await _tap(tester, history);
      expect(actions('history').single['taskId'], 'a');
      expect(actions('history').single['before'], 31);
      expect(find.text('正在读取较早回复…'), findsOneWidget);
      await _tap(tester, _key('node-b'));
      lateRead.complete({
        'version': 1,
        'messages': [other],
      });
      await tester.pumpAndSettle();
      expect(find.text('应丢弃的较早记录'), findsNothing);

      await _tap(tester, _key('node-a'));
      if (history.evaluate().isEmpty) await _tap(tester, find.text('较早的公开回复'));
      await _tap(tester, history);
      expect(actions('history').map((request) => request['before']), [31, 31]);
      expect(find.text('应丢弃的较早记录'), findsNothing);
      expect(find.text('过时的较早记录'), findsNothing);
      expect(_key('message-work-30'), findsOneWidget);
      expect(find.text('更新后的较早记录'), findsOneWidget);
      expect(_key('message-work-19'), findsOneWidget);
      expect(find.text('新读出的巡检原话'), findsOneWidget);
      expect(history, findsNothing);
      expect(model.messages.map((message) => message['id']), [
        'work-30',
        'work-60',
      ]);
    },
  );

  testWidgets('opens and returns to distinct work orders with the same title', (
    tester,
  ) async {
    String? draft;
    second['title'] = first['title'];
    await open(
      tester,
      autoSelectFirst: false,
      dismissibleInspector: true,
      onAskRouter: (text) => draft = text,
    );
    expect(_in(_key('node-a'), find.text('第 1 项 · 资料核对')), findsOneWidget);
    expect(_in(_key('node-b'), find.text('第 2 项 · 资料核对')), findsOneWidget);

    await _tap(tester, _key('node-b'));
    expect(actions('task').single['taskId'], 'b');
    expect(_in(_panel('b'), find.text('第 2 项 · 资料核对')), findsOneWidget);
    await _tap(tester, _key('ask-router'));
    expect(draft, '「资料核对」（任务编号 b）进展如何？请引用执行者的原话。');
    await _tap(tester, _key('close-inspector'));
    expect(_panel('b'), findsNothing);

    await _tap(tester, _key('node-a'));
    expect(actions('task').last['taskId'], 'a');
    expect(_in(_panel('a'), find.text('第 1 项 · 资料核对')), findsOneWidget);
    await _tap(tester, _key('ask-router'));
    expect(draft, '「资料核对」（任务编号 a）进展如何？请引用执行者的原话。');
    expect(actions('send'), isEmpty);
  });

  testWidgets('shows short local time and keeps the exact timestamp on hover', (
    tester,
  ) async {
    await open(tester);
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day, 9, 5, 7, 123);
    push('message.updated', {
      'message': {...original, 'updatedAt': today.millisecondsSinceEpoch},
    });
    await tester.pumpAndSettle();
    expect(find.text('正在输出 · 09:05'), findsOneWidget);
    expect(
      find.byTooltip('${today.year}年${today.month}月${today.day}日 09:05:07.123'),
      findsOneWidget,
    );
    final otherDay = DateTime(
      now.year,
      1,
      now.month == 1 && now.day == 1 ? 2 : 1,
      9,
      5,
    );
    push('message.updated', {
      'message': {...original, 'updatedAt': otherDay.millisecondsSinceEpoch},
    });
    await tester.pumpAndSettle();
    expect(find.text('正在输出 · 1月${otherDay.day}日 09:05'), findsOneWidget);
    final older = DateTime(now.year - 1, 11, 8, 9, 5);
    push('message.updated', {
      'message': {...original, 'updatedAt': older.millisecondsSinceEpoch},
    });
    await tester.pumpAndSettle();
    expect(find.text('正在输出 · ${older.year}年11月8日 09:05'), findsOneWidget);
  });

  testWidgets(
    'opens friendly model settings, watchdog records and the folio from the inspector',
    (tester) async {
      first['profile'] = {'model': 'local/friendly'};
      snapshot['attempts'] = [
        {..._attempt('run-a', 'a', 1, 'running'), 'model': 'local/friendly'},
        _attempt('run-b', 'b', 1, 'running'),
      ];
      snapshot['alerts'] = [
        {
          'id': 'al-1',
          'kind': 'no_progress',
          'taskId': 'a',
          'evidence': '资料核对超过 30 秒无新进展',
        },
      ];
      await open(
        tester,
        autoSelectFirst: false,
        dismissibleInspector: true,
        modelLabels: const {'local/friendly': '雅致大模型'},
      );

      expect(_key('close-inspector'), findsNothing);
      expect(
        find.textContaining('local/friendly', findRichText: true),
        findsNothing,
      );
      await _tap(tester, _key('node-a'));
      expect(
        find.textContaining('local/friendly', findRichText: true),
        findsNothing,
      );
      await _tap(tester, find.text('运行记录'));
      await _tap(tester, find.text('技术信息'));
      expect(find.textContaining('雅致大模型', findRichText: true), findsOneWidget);
      expect(
        find.textContaining('local/friendly', findRichText: true),
        findsOneWidget,
      );

      await _tap(tester, _key('node-b'));
      expect(_key('close-inspector'), findsOneWidget);
      await _tap(tester, _key('close-inspector'));
      expect(_key('close-inspector'), findsNothing);

      await _tap(tester, _key('node-watchdog'));
      expect(_key('close-inspector'), findsOneWidget);
      expect(find.textContaining('资料核对超过 30 秒'), findsOneWidget);
      expect(_in(_panel('watchdog'), find.text('巡检')), findsOneWidget);

      await _tap(tester, _key('folio-delivery-v2'));
      expect(_key('artifact-delivery-v2'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'lists failed and recovery tasks separately from watchdog alerts',
    (tester) async {
      const title = '同名核对';
      first.addAll({'title': title, 'status': 'failed'});
      second.addAll({'title': title, 'status': 'failed'});
      final recovery = _task('c', '待核实的工单', 'needs_recovery');
      snapshot['tasks'] = [first, second, recovery];
      await open(tester, autoSelectFirst: false, dismissibleInspector: true);

      await _tap(tester, _key('node-watchdog'));
      expect(find.text('需要关注的工单'), findsOneWidget);
      expect(find.text('暂无巡检提醒'), findsNothing);
      expect(find.text('巡检提醒'), findsNothing);
      expect(find.text('第 1 项 · $title · 失败'), findsOneWidget);
      expect(find.text('第 2 项 · $title · 失败'), findsOneWidget);
      expect(find.text('待核实的工单 · 待核实'), findsOneWidget);
      for (final id in ['a', 'b']) {
        await _tap(tester, _key('watchdog-task-$id'));
        expect(actions('task').last['taskId'], id);
        expect(_key('resume-$id'), findsOneWidget);
        await _tap(tester, _key('close-inspector'));
        await _tap(tester, _key('node-watchdog'));
      }

      push('watchdog.alert', {
        'alert': {
          'id': 'real-alert',
          'taskId': 'a',
          'kind': 'no_progress',
          'evidence': '第一份工单有后台巡检记录。',
        },
      });
      await tester.pumpAndSettle();
      expect(find.text('巡检提醒'), findsOneWidget);
      expect(find.text('第一份工单有后台巡检记录。'), findsOneWidget);
      expect(_key('watchdog-task-a'), findsNothing);
      expect(_key('watchdog-task-b'), findsOneWidget);
      expect(_key('watchdog-task-c'), findsOneWidget);
      await _tap(tester, find.text('查看第 1 项 · $title'));
      expect(actions('task').last['taskId'], 'a');
    },
  );

  testWidgets('shows the selected same-name image and ignores a late read', (
    tester,
  ) async {
    const photo = '同名截图.png';
    final older = {
      'id': 'image-a',
      'name': photo,
      'kind': 'image',
      'createdAt': _now,
    };
    final newer = {...older, 'id': 'image-b', 'createdAt': _now + 1};
    deliverable['consumes'] = ['image-a'];
    snapshot['sources'] = [newer, older];
    await open(tester, autoSelectFirst: false, dismissibleInspector: true);
    final context = tester.element(find.byType(TeamGraphView));
    final (firstImage, secondImage) = (await tester.runAsync(() async {
      final firstImage = await _png(Colors.red);
      final secondImage = await _png(Colors.blue);
      await precacheImage(memoryImageOf(firstImage), context);
      await precacheImage(memoryImageOf(secondImage), context);
      return (firstImage, secondImage);
    }))!;
    final pending = Completer<Json>();
    final previousHandler = backend.handlers['modules.action']!;
    backend.handlers['modules.action'] = (request) {
      if (request['action'] != 'source') return previousHandler(request);
      return request['sourceId'] == 'image-a'
          ? pending.future
          : {'version': 1, 'source': newer, 'content': secondImage};
    };

    expect(find.text('第 1 份 · $photo'), findsOneWidget);
    expect(find.text('第 2 份 · $photo'), findsOneWidget);
    await tester.ensureVisible(_key('folio-image-a'));
    await tester.pump();
    await tester.tap(_key('folio-image-a'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    await _tap(tester, _key('folio-image-b'));
    expect(actions('source').map((row) => row['sourceId']), [
      'image-a',
      'image-b',
    ]);
    final preview = _key('image-image-b');
    final picture = find.descendant(of: preview, matching: find.byType(Image));
    expect(tester.widget<Image>(picture).image, memoryImageOf(secondImage));
    pending.complete({'version': 1, 'source': older, 'content': firstImage});
    await tester.pumpAndSettle();
    expect(_key('image-image-a'), findsNothing);
    expect(tester.widget<Image>(picture).image, memoryImageOf(secondImage));

    await _tap(tester, preview);
    final reader = find.byType(InteractiveViewer);
    final fullImage = find.descendant(of: reader, matching: find.byType(Image));
    expect(tester.widget<Image>(fullImage).image, memoryImageOf(secondImage));
    expect(tester.widget<InteractiveViewer>(reader).maxScale, greaterThan(1));
    await _tap(tester, find.byTooltip('关闭'));
    await _tap(tester, _key('folio-delivery-v2'));
    await _tap(tester, _key('artifact-delivery-v2'));
    await _tap(tester, _key('consumed-image-a'));
    expect(actions('source').last['sourceId'], 'image-a');
    final original = _in(
      find.byType(AlertDialog).last,
      find.byType(Image),
    ).hitTestable();
    expect(tester.widget<Image>(original).image, memoryImageOf(firstImage));
    await _tap(tester, original);
    expect(tester.widget<Image>(fullImage).image, memoryImageOf(firstImage));
  });
}
