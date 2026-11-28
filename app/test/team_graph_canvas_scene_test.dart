import 'package:dreamflutter/state/super_agent_team.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/team_graph_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'fake_backend.dart';

const _reply = '我逐行比对了登录信息，下面是完整的核对经过。';
const _model = 'fixture/hidden-from-plan';
const _parent = '分析登录边界';
const _child = '追查令牌过期规则';
const _dependency = '收集复现条件';

Finder _graph(String key) => find.byKey(ValueKey('team-graph-$key'));

Json _edge(String kind, String from, String to) => {
  'id': '$kind-$from-$to',
  'kind': kind,
  'from': from,
  'to': to,
};

void main() {
  late FakeBackend backend;
  late SuperAgentTeamController controller;
  late List<Json> tasks;
  late List<Json> attempts;
  late List<Json> edges;
  late List<String> selection;
  late Json stored;

  setUp(() async {
    backend = FakeBackend();
    await backend.connect();
    controller = SuperAgentTeamController(backend);
    selection = [];
    tasks = [
      {'id': 'root', 'title': _parent, 'status': 'running'},
      {
        'id': 'child',
        'title': _child,
        'status': 'running',
        'parentTaskId': 'root',
        'dependencies': ['precheck'],
      },
      {'id': 'precheck', 'title': _dependency, 'status': 'queued'},
    ];
    attempts = [
      {
        'id': 'attempt-root',
        'taskId': 'root',
        'status': 'running',
        'phase': 'model',
        'model': _model,
      },
      {
        'id': 'attempt-child',
        'taskId': 'child',
        'status': 'running',
        'phase': 'tool',
        'tool': 'read_workspace_text',
      },
      {
        'id': 'attempt-earlier',
        'taskId': 'precheck',
        'status': 'running',
        'phase': 'model',
      },
    ];
    edges = [
      _edge('assigned', 'router', 'root'),
      _edge('assigned', 'router', 'precheck'),
      _edge('delegated', 'attempt-root', 'child'),
      _edge('produced', 'attempt-child', 'deliverable'),
      _edge('consumes', 'source', 'attempt-child'),
    ];
    stored = {
      'version': 1,
      'sessionId': 'team-router',
      'cursor': 12,
      'availability': {'available': true},
      'tasks': tasks,
      'attempts': attempts,
      'messages': [
        {
          'id': 'answer',
          'taskId': 'root',
          'attemptId': 'attempt-root',
          'createdSeq': 11,
          'role': 'worker',
          'state': 'streaming',
          'text': _reply,
        },
        {
          'id': 'router-reply',
          'createdSeq': 12,
          'role': 'router',
          'state': 'streaming',
          'text': '',
          'progress': {'phase': 'queued'},
        },
      ],
      'sources': [
        {'id': 'source', 'name': '测试记录.txt', 'digest': 'test-source-digest'},
      ],
      'artifacts': [
        {
          'id': 'deliverable',
          'name': '边界结论.md',
          'version': 2,
          'taskId': 'child',
          'attemptId': 'attempt-child',
          'consumes': ['source'],
        },
      ],
      'operations': [],
      'alerts': [],
      'edges': edges,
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
    backend.handlers['modules.state'] = (_) => stored;
    backend.handlers['modules.action'] = (request) => {
      'version': 1,
      'task': tasks.firstWhere((task) => task['id'] == request['taskId']),
    };
  });

  tearDown(() async {
    controller.dispose();
    await backend.dispose();
  });

  Future<void> open(
    WidgetTester tester, {
    required Size size,
    double scale = 1,
    Brightness brightness = Brightness.light,
  }) async {
    await tester.binding.setSurfaceSize(size);
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.binding.setSurfaceSize(null);
    });
    await controller.start();
    await tester.pumpWidget(
      MaterialApp(
        theme: buildTheme(brightness),
        home: Builder(
          builder: (context) => MediaQuery(
            data: MediaQuery.of(context)
                .copyWith(textScaler: TextScaler.linear(scale)),
            child: Scaffold(
              body: TeamGraphView(
                model: controller,
                autoSelectFirst: false,
                onSelectNode: selection.add,
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
  }

  Iterable<({String kind, String from, String to})> paths(WidgetTester tester) {
    final dynamic painter = tester
        .widget<CustomPaint>(_graph('floorplan'))
        .painter;
    return painter.edges as Iterable<({String kind, String from, String to})>;
  }

  testWidgets(
    'draws registered production and delegation and keeps phases concise',
    (tester) async {
      await open(tester, size: const Size(1240, 820));

      final root = tester.getRect(_graph('node-root'));
      final child = tester.getRect(_graph('node-child'));
      final file = tester.getRect(_graph('folio-deliverable'));
      expect(child.top, greaterThan(root.bottom));
      expect(child.left, greaterThan(root.left));
      expect(file.top, greaterThan(child.bottom));
      expect(file.left, greaterThan(child.left));
      expect(
        paths(tester),
        containsAll([
          (kind: 'assigned', from: 'router', to: 'root'),
          (kind: 'delegated', from: 'root', to: 'child'),
          (kind: 'produced', from: 'child', to: 'deliverable'),
        ]),
      );
      expect(paths(tester).where((edge) => edge.kind == 'inspected'), isEmpty);
      expect(
        find.descendant(
          of: _graph('node-router'),
          matching: find.text('已收件，排队中'),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(of: _graph('node-root'), matching: find.text('等模型回应')),
        findsOneWidget,
      );
      expect(
        find.descendant(of: _graph('node-child'), matching: find.text('读取资料')),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: _graph('node-precheck'),
          matching: find.text('等待开工'),
        ),
        findsOneWidget,
      );
      expect(find.text(_reply), findsNothing);
      expect(find.textContaining(_model), findsNothing);

      await tester.tap(_graph('node-child'));
      await tester.pumpAndSettle();
      expect(selection, ['child']);
      expect(find.text('依赖 · $_dependency'), findsOneWidget);
      expect(find.text('实际使用 · 测试记录.txt'), findsOneWidget);

      backend.push({
        'event': 'modules.team.event',
        'id': superAgentTeamId,
        'record': {
          'version': 1,
          'type': 'task.status',
          'seq': 13,
          'at': 1795420800000,
          'data': {
            'task': {...tasks[1], 'status': 'completed'},
          },
        },
      });
      await tester.pumpAndSettle();
      expect(
        find.descendant(of: _graph('node-child'), matching: find.text('已完成')),
        findsOneWidget,
      );
      expect(_graph('folio-deliverable'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'routes recorded inspections to the matching desk in a narrow dark window',
    (tester) async {
      await open(
        tester,
        size: const Size(420, 780),
        scale: 2.5,
        brightness: Brightness.dark,
      );
      expect(find.text('巡检记录'), findsNothing);

      final edge = _edge('inspected', 'watchdog', 'attempt-child');
      backend.push({
        'event': 'modules.team.event',
        'id': superAgentTeamId,
        'record': {
          'version': 1,
          'type': 'edge.added',
          'seq': 13,
          'at': 1795420800000,
          'data': {'edge': edge},
        },
      });
      await tester.pumpAndSettle();

      expect(paths(tester).where((edge) => edge.kind == 'inspected'), [
        (kind: 'inspected', from: 'watchdog', to: 'child'),
      ]);
      expect(find.text('巡检记录'), findsOneWidget);
      final child = tester.getRect(_graph('node-child'));
      final file = tester.getRect(_graph('folio-deliverable'));
      expect(file.top, greaterThan(child.bottom));
      expect(file.right, lessThan(child.right));
      expect(tester.takeException(), isNull);
    },
  );
}
