import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/agent_scope.dart';
import 'package:dreamflutter/ui/settings_workspace.dart';
import 'package:dreamflutter/ui/zoom.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 't87_fixture.dart';

const _id = 'super-agent-team';
const _save = ValueKey('team-settings-save');
const _budget = ValueKey('team-context-budget');

void main() {
  testWidgets('active module settings save model policy without a main view', (
    tester,
  ) async {
    final app = (await tester.runAsync(T87Fixture.create))!;
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(app.dispose);
      await tester.binding.setSurfaceSize(null);
    });
    await tester.binding.setSurfaceSize(const Size(1080, 780));
    var active = false;
    app.backend.handlers['plugins.list'] = (_) => {
      'plugins': [
        {
          'id': _id,
          'title': '超级 Agent 团队',
          'description': '',
          'version': '1',
          'kind': 'catalog',
          'installed': active,
          'enabled': active,
          'active': active,
          'module': {'id': _id, 'view': 'no-team-main-view', 'settings': _id},
        },
      ],
    };
    final profiles = <String, Json>{
      'router': {
        'model': 'local/a',
        'reasoningEffort': 'high',
        'contextTokens': 48000,
      },
      'worker': {'model': 'local/b', 'reasoningEffort': 'low'},
      'research': {},
      'coding': {},
    };
    var failSave = false;
    app.backend.handlers['modules.settings'] = (request) {
      expect(request['id'], _id);
      if (request['profile'] case final String role) {
        if (failSave) throw CoreException('conflict', '设置暂时不可写');
        final profile = profiles[role]!;
        final patch = request['patch'] as Json;
        for (final entry in patch.entries) {
          if (entry.value == null) {
            profile.remove(entry.key);
          } else {
            profile[entry.key] = entry.value;
          }
        }
      }
      return {
        'version': 1,
        'profiles': {
          for (final e in profiles.entries) e.key: {...e.value},
        },
        'defaults': {'router': 'local/a', 'worker': 'local/a'},
        'models': [
          {
            'id': 'local/a',
            'label': '模型 A',
            'reasoningEfforts': ['off', 'high'],
            'contextWindow': 64000,
          },
          {
            'id': 'local/b',
            'label': '模型 B',
            'reasoningEfforts': ['off', 'low'],
            'contextWindow': 32000,
          },
        ],
        'items': [],
      };
    };
    final plugins = app.agent.desktopPlugins;
    await plugins.refresh();
    await tester.pumpWidget(
      AgentScope(
        controller: app.agent,
        child: MaterialApp(
          theme: buildTheme(Brightness.light),
          home: const Scaffold(body: SettingsPage()),
        ),
      ),
    );
    final nav = find.byKey(const ValueKey('settings-nav-module:$_id'));
    expect(nav, findsNothing);

    active = true;
    await plugins.refresh();
    await tester.pumpAndSettle();
    expect(plugins.activeModules, isEmpty);
    expect(nav, findsOneWidget);
    await tester.tap(nav);
    await tester.pumpAndSettle();
    expect(app.backend.callsTo('modules.settings').single, {'id': _id});

    Future<void> choose(String field, String label) async {
      await tester.tap(find.byKey(ValueKey('team-$field')));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(MenuItemButton, label));
      await tester.pumpAndSettle();
    }

    Future<void> save() async {
      await tester.pump();
      await tester.ensureVisible(find.byKey(_save));
      await tester.tap(find.byKey(_save));
      await tester.pumpAndSettle();
    }

    await choose('model', '模型 B');
    expect(find.text('当前模型不支持此思考深度，请重新选择'), findsOneWidget);
    await choose('effort', '低');
    await save();
    expect(find.text('当前模型最多支持 32000 token'), findsOneWidget);
    expect(app.backend.callsTo('modules.settings'), hasLength(1));
    await tester.enterText(find.byKey(_budget), '1.25');
    await save();
    expect(find.text('请输入正整数，或留空以继承'), findsOneWidget);
    expect(app.backend.callsTo('modules.settings'), hasLength(1));

    await tester.enterText(find.byKey(_budget), '1');
    await save();
    expect(find.text('预算至少为 2 token，留空可沿用设置'), findsOneWidget);
    expect(app.backend.callsTo('modules.settings'), hasLength(1));

    await tester.enterText(find.byKey(_budget), '16000');
    failSave = true;
    await save();
    expect(find.text('未保存：设置暂时不可写'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byKey(_budget)).controller!.text,
      '16000',
    );
    failSave = false;
    await save();
    expect(find.text('已保存'), findsOneWidget);
    expect(app.backend.callsTo('modules.settings').last, {
      'id': _id,
      'profile': 'router',
      'patch': {
        'model': 'local/b',
        'reasoningEffort': 'low',
        'contextTokens': 16000,
      },
    });

    await choose('role', '研究任务');
    expect(find.text('继承执行者 · 模型 B'), findsOneWidget);
    expect(find.text('继承执行者 · 低'), findsOneWidget);
    await tester.enterText(find.byKey(_budget), '12000');
    profiles['worker'] = {'model': 'local/a', 'reasoningEffort': 'high'};
    app.backend.push({
      'event': 'modules.team.event',
      'id': _id,
      'record': {
        'type': 'settings.changed',
        'data': {'profile': 'worker'},
      },
    });
    await tester.pumpAndSettle();
    expect(find.text('继承执行者 · 模型 A'), findsOneWidget);
    expect(find.text('继承执行者 · 高'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byKey(_budget)).controller!.text,
      '12000',
    );
    await save();
    expect(app.backend.callsTo('modules.settings').last, {
      'id': _id,
      'profile': 'research',
      'patch': {'contextTokens': 12000},
    });
    await tester.enterText(find.byKey(_budget), '');
    await save();
    expect(app.backend.callsTo('modules.settings').last, {
      'id': _id,
      'profile': 'research',
      'patch': {'contextTokens': null},
    });

    profiles['worker']!['model'] = 'local/removed';
    app.backend.push({
      'event': 'modules.team.event',
      'id': _id,
      'record': {
        'type': 'settings.changed',
        'data': {'profile': 'worker'},
      },
    });
    await tester.pumpAndSettle();
    expect(find.text('继承执行者 · 暂不可用'), findsOneWidget);
    expect(find.text('继承的执行者模型已不可用，请更换模型'), findsOneWidget);
    final callsBeforeInvalidSave = app.backend
        .callsTo('modules.settings')
        .length;
    await tester.enterText(find.byKey(_budget), '12000');
    await save();
    expect(
      app.backend.callsTo('modules.settings'),
      hasLength(callsBeforeInvalidSave),
    );
    await choose('model', '模型 A');
    await save();
    expect(app.backend.callsTo('modules.settings').last, {
      'id': _id,
      'profile': 'research',
      'patch': {'model': 'local/a', 'contextTokens': 12000},
    });

    await tester.pumpWidget(const SizedBox());
    await tester.binding.setSurfaceSize(const Size(820, 620));
    await tester.pumpWidget(
      AgentScope(
        controller: app.agent,
        child: MaterialApp(
          theme: buildTheme(Brightness.dark),
          home: const Scaffold(
            body: AppZoom(
              zoom: 1.65,
              textScale: 1,
              child: SettingsPage(category: 'module:$_id'),
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byType(DropdownButtonFormField<String>), findsOneWidget);
    await tester.ensureVisible(find.byKey(_budget));
    await tester.enterText(find.byKey(_budget), '8192');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(app.backend.callsTo('modules.settings').last, {
      'id': _id,
      'profile': 'router',
      'patch': {'contextTokens': 8192},
    });
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'saves layout dock preference, applies budget preset and execution limits',
    (tester) async {
      final app = (await tester.runAsync(T87Fixture.create))!;
      addTearDown(() async {
        await tester.pumpWidget(const SizedBox());
        await tester.runAsync(app.dispose);
        await tester.binding.setSurfaceSize(null);
      });
      await tester.binding.setSurfaceSize(const Size(1080, 780));
      app.backend.handlers['plugins.list'] = (_) => {
        'plugins': [
          {
            'id': _id,
            'title': '超级 Agent 团队',
            'description': '',
            'version': '1',
            'kind': 'catalog',
            'installed': true,
            'enabled': true,
            'active': true,
            'module': {'id': _id, 'view': 'no-team-main-view', 'settings': _id},
          },
        ],
      };
      final limits = <String, int>{'workerMaxRounds': 24, 'maxParallel': 2};
      final profiles = <String, Json>{
        'router': {'model': 'local/a'},
        'worker': {'model': 'local/a'},
        'research': {},
        'coding': {},
      };
      app.backend.handlers['modules.settings'] = (request) {
        if (request['profile'] case final String role) {
          final patch = request['patch'] as Json;
          for (final e in patch.entries) {
            if (e.value == null) {
              profiles[role]!.remove(e.key);
            } else {
              profiles[role]![e.key] = e.value;
            }
          }
        }
        if (request['limits'] case final Json nextLimits) {
          if (nextLimits['workerMaxRounds'] case final int rounds) {
            limits['workerMaxRounds'] = rounds;
          }
          if (nextLimits['maxParallel'] case final int parallel) {
            limits['maxParallel'] = parallel;
          }
        }
        return {
          'version': 1,
          'profiles': {for (final e in profiles.entries) e.key: {...e.value}},
          'defaults': {'router': 'local/a', 'worker': 'local/a'},
          'limits': {...limits},
          'models': [
            {
              'id': 'local/a',
              'label': '模型 A',
              'reasoningEfforts': ['off', 'high'],
              'contextWindow': 65536,
              'supportsImages': true,
            },
          ],
          'items': [],
        };
      };
      await app.agent.desktopPlugins.refresh();
      await tester.pumpWidget(
        AgentScope(
          controller: app.agent,
          child: MaterialApp(
            theme: buildTheme(Brightness.light),
            home: const Scaffold(body: SettingsPage(category: 'module:$_id')),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(app.agent.teamChatDock, 'right');
      await tester.tap(
        find.descendant(
          of: find.byKey(const ValueKey('team-dock-seg')),
          matching: find.text('下方停靠'),
        ),
      );
      await tester.pumpAndSettle();
      expect(app.agent.teamChatDock, 'bottom');

      await tester.ensureVisible(
        find.byKey(const ValueKey('team-budget-preset-32k')),
      );
      await tester.tap(find.byKey(const ValueKey('team-budget-preset-32k')));
      await tester.pumpAndSettle();
      expect(
        tester.widget<TextField>(find.byKey(_budget)).controller!.text,
        '32768',
      );

      await tester.ensureVisible(find.byKey(const ValueKey('team-limit-rounds')));
      await tester.tap(find.byKey(const ValueKey('team-limit-rounds')));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(MenuItemButton, '36 轮'));
      await tester.pumpAndSettle();

      await tester.ensureVisible(
        find.byKey(const ValueKey('team-limit-parallel')),
      );
      await tester.tap(find.byKey(const ValueKey('team-limit-parallel')));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(MenuItemButton, '3 个'));
      await tester.pumpAndSettle();

      await tester.ensureVisible(find.byKey(_save));
      await tester.tap(find.byKey(_save));
      await tester.pumpAndSettle();
      expect(find.text('已保存'), findsOneWidget);
      expect(app.backend.callsTo('modules.settings').last, {
        'id': _id,
        'profile': 'router',
        'patch': {'contextTokens': 32768},
        'limits': {'workerMaxRounds': 36, 'maxParallel': 3},
      });
      expect(tester.takeException(), isNull);
    },
  );
}
