import 'package:dreamflutter/state/super_agent_team.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/agent_scope.dart';
import 'package:dreamflutter/ui/sidebar_nav_row.dart';
import 'package:dreamflutter/ui/super_agent_team_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 't87_fixture.dart';

const _teamId = 'super-agent-team';

void main() {
  test('uses the task state while the new attempt phase is unavailable', () {
    const task = {'id': 't1', 'status': 'running', 'generation': 2};
    const older = {
      'id': 'run-1',
      'taskId': 't1',
      'status': 'running',
      'generation': 1,
      'phase': 'tool',
      'tool': 'read_source',
    };
    final attempt = teamActiveTaskAttempt(task, [older]);
    expect(attempt, isNull);
    expect(teamTaskActivityLabel(task['status'], attempt), '工作中');
    expect(teamTaskActivityLabel('needs_recovery', older), '待核实');
  });

  testWidgets(
    'unifies sand-table and docked chat, switches right/bottom dock and syncs sidebar focus',
    (tester) async {
      final app = (await tester.runAsync(T87Fixture.create))!;
      final sidebarHeight = ValueNotifier<double?>(null);
      addTearDown(() async {
        await tester.pumpWidget(const SizedBox());
        sidebarHeight.dispose();
        await tester.runAsync(app.dispose);
        await tester.binding.setSurfaceSize(null);
      });
      await tester.binding.setSurfaceSize(const Size(1400, 900));

      app.backend.handlers['modules.contracts'] = (_) => {
        'version': 1,
        'modules': [
          {
            'id': _teamId,
            'contractVersion': 1,
            'lifecycle': {'active': true},
          },
        ],
      };
      final task1 = <String, Object?>{
        'id': 't1',
        'title': '检索资料',
        'status': 'running',
        'generation': 2,
        'createdAt': 1789990000000,
        'updatedAt': 1789998000000,
      };
      final activeAttempt = <String, Object?>{
        'id': 'run-1',
        'taskId': 't1',
        'generation': 2,
        'status': 'running',
        'phase': 'model',
        'startedAt': 1789990100000,
      };
      final task2 = <String, Object?>{
        'id': 't2',
        'title': '检索资料',
        'status': 'needs_recovery',
        'generation': 1,
        'createdAt': 1789991000000,
        'updatedAt': 1789999000000,
        'parentTaskId': 't1',
        'parentAttemptId': 'run-1',
      };
      final task3 = <String, Object?>{
        'id': 't3',
        'title': '撰写纪要',
        'status': 'completed',
        'generation': 1,
        'updatedAt': 1789997000000,
      };
      final artifact = {
        'id': 'a1',
        'taskId': 't3',
        'attemptId': 'run-3',
        'name': 'summary.md',
        'version': 1,
      };
      final source = {'id': 's1', 'name': 'brief.txt', 'digest': 'd1'};
      app.backend.handlers['modules.state'] = (_) => {
        'version': 1,
        'sessionId': 'team-router',
        'cursor': 1,
        'availability': {'available': true},
        'tasks': [task2, task3, task1],
        'attempts': [
          activeAttempt,
          {
            ...activeAttempt,
            'id': 'older-run',
            'generation': 1,
            'phase': 'tool',
            'tool': 'read_source',
            // A timestamp alone is insufficient to identify the active run.
            'startedAt': 1789990200000,
          },
          {
            'id': 'run-3',
            'taskId': 't3',
            'generation': 1,
            'status': 'completed',
          },
        ],
        'messages': <Json>[],
        'artifacts': [artifact],
        'sources': [source],
        'operations': <Json>[],
        'alerts': <Json>[],
        'edges': [
          {'id': 'e1', 'kind': 'assigned', 'from': 'router', 'to': 't1'},
          {'id': 'e2', 'kind': 'delegated', 'from': 'run-1', 'to': 't2'},
          {'id': 'e3', 'kind': 'assigned', 'from': 'router', 'to': 't3'},
        ],
      };
      app.backend.handlers['modules.action'] = (request) =>
          switch (request['action']) {
            'events' => {'version': 1, 'cursor': 1, 'events': <Json>[]},
            'task' => {
              'version': 1,
              'task': [
                task1,
                task2,
                task3,
              ].singleWhere((task) => task['id'] == request['taskId']),
              'messages': <Json>[],
            },
            _ => {'version': 1},
          };
      app.backend.handlers['modules.settings'] = (_) => {
        'version': 1,
        'profiles': {
          'router': {'model': 'local/a', 'reasoningEffort': 'high'},
          'worker': {'model': 'local/a'},
          'research': <String, Object?>{},
          'coding': <String, Object?>{},
        },
        'defaults': {'router': 'local/a', 'worker': 'local/a'},
        'models': [
          {
            'id': 'local/a',
            'label': '雅致大模型',
            'reasoningEfforts': ['high'],
            'contextWindow': 65536,
            'supportsImages': true,
          },
        ],
      };

      await tester.pumpWidget(
        AgentScope(
          controller: app.agent,
          child: MaterialApp(
            theme: buildTheme(Brightness.light),
            home: Scaffold(
              body: Row(
                children: [
                  Align(
                    alignment: Alignment.topCenter,
                    child: ValueListenableBuilder(
                      valueListenable: sidebarHeight,
                      builder: (context, height, child) => MediaQuery(
                        data: MediaQuery.of(context).copyWith(
                          textScaler: TextScaler.linear(
                            height == null ? 1 : 1.5,
                          ),
                        ),
                        child: SizedBox(
                          width: height == null ? 220 : 180,
                          height: height,
                          child: child,
                        ),
                      ),
                      child: Builder(builder: buildTeamSidebar),
                    ),
                  ),
                  const Expanded(child: SuperAgentTeamPage()),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey('team-chat-dock-right')),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey('team-chat-dock-bottom')), findsNothing);
      Finder row(String id) => find.byKey(ValueKey('team-sidebar-task-$id'));
      SidebarNavRow nav(Finder row) => tester.widget<SidebarNavRow>(row);
      final parent = row('t1');
      final child = row('t2');
      final completed = row('t3');
      final overview = find.byKey(
        const ValueKey('desktop-module-destination-super-agent-team-graph'),
      );
      final close = find.byKey(const ValueKey('team-graph-close-inspector'));
      expect(nav(parent).label, '第 1 项 · 检索资料');
      expect(nav(child).label, '第 2 项 · 检索资料');
      expect(nav(parent).count, '等模型回应');
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('t1')),
          matching: find.text('等模型回应'),
        ),
        findsOneWidget,
      );
      expect(nav(child).count, '待核实');
      expect(nav(completed).count, '已完成');
      expect(
        tester.getTopLeft(child).dx,
        greaterThan(tester.getTopLeft(parent).dx),
      );
      expect(
        tester.getTopLeft(child).dy,
        greaterThan(tester.getTopLeft(parent).dy),
      );
      expect(
        tester.getTopLeft(completed).dy,
        greaterThan(tester.getTopLeft(child).dy),
      );
      expect(find.text('近期结束'), findsOneWidget);
      expect(
        find.byKey(const ValueKey('team-sidebar-artifact-a1')),
        findsOneWidget,
      );
      expect(
        find.byKey(const ValueKey('team-sidebar-source-s1')),
        findsOneWidget,
      );

      await tester.tap(find.byKey(const ValueKey('team-chat-toggle-dock')));
      await tester.pumpAndSettle();
      expect(app.agent.teamChatDock, 'bottom');
      expect(
        find.byKey(const ValueKey('team-chat-dock-bottom')),
        findsOneWidget,
      );
      expect(find.byKey(const ValueKey('team-chat-dock-right')), findsNothing);

      await tester.runAsync(() => app.agent.setTeamChatDock('right'));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('team-chat-dock-right')),
        findsOneWidget,
      );

      // Narrow width adaptively moves dock to bottom without overwriting preference.
      await tester.binding.setSurfaceSize(const Size(820, 820));
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('team-chat-dock-bottom')),
        findsOneWidget,
      );
      expect(app.agent.teamChatDock, 'right');

      await tester.binding.setSurfaceSize(const Size(1400, 900));
      await tester.pumpAndSettle();
      expect(close, findsNothing);
      expect(nav(overview).selected, isTrue);

      await tester.tap(find.byKey(const ValueKey('t2')).hitTestable());
      await tester.pumpAndSettle();
      expect(close, findsOneWidget);
      expect(nav(child).selected, isTrue);
      expect(nav(parent).selected, isFalse);

      await tester.tap(parent);
      await tester.pumpAndSettle();
      final team = SuperAgentTeamController.forBackend(app.backend);
      expect(team.focusedNode.value, 't1');
      expect(nav(parent).selected, isTrue);
      expect(nav(child).selected, isFalse);
      final parentInspector = find.byKey(
        const PageStorageKey('team-graph-inspector-t1'),
      );
      expect(
        find.descendant(of: parentInspector, matching: find.text('等模型回应')),
        findsOneWidget,
      );

      app.backend.push({
        'event': 'modules.team.event',
        'id': _teamId,
        'record': {
          'version': 1,
          'seq': 2,
          'type': 'attempt.activity',
          'data': {
            'attempt': {
              ...activeAttempt,
              'phase': 'tool',
              'tool': 'write_artifact',
            },
          },
        },
      });
      await tester.pumpAndSettle();
      expect(nav(parent).count, '写入成果');
      expect(
        find.descendant(of: parentInspector, matching: find.text('写入成果')),
        findsOneWidget,
      );

      team.focusNode('run-1');
      await tester.pumpAndSettle();
      expect(nav(parent).selected, isTrue);
      await tester.tap(close);
      await tester.pumpAndSettle();
      expect(close, findsNothing);
      expect(team.focusedNode.value, isNull);
      expect(nav(parent).selected, isFalse);
      expect(nav(overview).selected, isTrue);
      expect(
        find.descendant(
          of: find.byKey(const ValueKey('t1')),
          matching: find.text('写入成果'),
        ),
        findsOneWidget,
      );

      await tester.tap(completed);
      await tester.pumpAndSettle();
      expect(close, findsOneWidget);
      expect(team.focusedNode.value, 't3');
      expect(nav(completed).selected, isTrue);
      await tester.tap(overview);
      await tester.pumpAndSettle();
      expect(close, findsNothing);
      expect(nav(overview).selected, isTrue);

      sidebarHeight.value = 142;
      await tester.pumpAndSettle();
      expect(nav(parent).countBelowLabel, isTrue);
      expect(nav(parent).count, '写入成果');
      final sourceRow = find.byKey(const ValueKey('team-sidebar-source-s1'));
      expect(sourceRow.hitTestable(), findsNothing);
      team.focusNode('s1');
      await tester.pumpAndSettle();
      expect(sourceRow.hitTestable(), findsOneWidget);
      expect(nav(sourceRow).selected, isTrue);
      expect(overview.hitTestable(), findsOneWidget);
      team.focusNode('t1');
      await tester.pumpAndSettle();
      expect(parent.hitTestable(), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
