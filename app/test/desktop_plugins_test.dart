import 'package:dreamflutter/state/desktop_plugins.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/agent_scope.dart';
import 'package:dreamflutter/ui/desktop_plugins_panel.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'fake_backend.dart';
import 't87_fixture.dart';

Json _entry(String id, String view, {bool active = true, bool system = false}) => {
  'id': id,
  'title': id,
  'description': '',
  'version': '1',
  'kind': system ? 'system' : 'catalog',
  'active': active,
  'enabled': active,
  'installed': true,
  'module': {'id': id, 'view': view, 'settings': '$view-settings'},
};

void main() {
  test('active catalog entries require a registered native view to navigate', () async {
    final backend = FakeBackend();
    addTearDown(backend.dispose);
    var entries = [
      _entry('workbench', 'workbench', system: true),
      _entry('known', 'supported'),
      _entry('unknown', 'unavailable'),
      _entry('paused', 'supported', active: false),
    ];
    backend.handlers['plugins.list'] = (_) => {'builtinLifecycleVersion': 1, 'plugins': entries};
    final plugins = DesktopPlugins(backend, registeredModuleViews: {'supported', 'workbench'});
    addTearDown(plugins.dispose);

    await plugins.refresh();
    expect(plugins.entries.map((entry) => entry.id), ['workbench', 'known', 'unknown', 'paused']);
    expect(plugins.activeModules.map((entry) => entry.id), ['known']);
    expect(plugins.module('known')!.module!.settings, 'supported-settings');
    expect(plugins.builtinAvailable('workbench'), isTrue);
    expect(plugins.builtinAvailable('butterfly'), isFalse);

    entries = [
      _entry('workbench', 'workbench', system: true),
      _entry('known', 'supported', active: false),
    ];
    await plugins.refresh();
    expect(plugins.module('known'), isNull);
  });

  testWidgets('resource sync appears only when the catalog offers managed resources', (tester) async {
    final app = (await tester.runAsync(T87Fixture.create))!;
    addTearDown(() async {
      await tester.pumpWidget(const SizedBox());
      await tester.runAsync(app.dispose);
    });
    var managedCatalog = false;
    String? availableVersion;
    app.backend.handlers['plugins.list'] = (_) => {'plugins': [
      if (managedCatalog) {
        ..._entry('fixture-module', 'fixture-module', active: false),
        'installed': false,
        'curated': {'availableVersion': availableVersion, 'updateAvailable': false},
      },
    ]};
    app.backend.handlers['plugins.sync'] = (_) {
      availableVersion = '1.0.1';
      return {'availableVersion': availableVersion};
    };
    final plugins = app.agent.desktopPlugins;
    await plugins.refresh();
    await tester.pumpWidget(AgentScope(
      controller: app.agent,
      child: MaterialApp(
        theme: buildTheme(Brightness.light),
        home: const Scaffold(body: DesktopPluginsPanel()),
      ),
    ));
    expect(find.text('暂无可安装模块'), findsOneWidget);
    expect(find.text('同步目录'), findsNothing);

    managedCatalog = true;
    await plugins.refresh();
    await tester.pumpAndSettle();
    expect(find.text('暂无可安装模块'), findsNothing);
    expect(find.text('下载并安装'), findsNothing);
    await tester.tap(find.text('同步目录'));
    await tester.pumpAndSettle();
    expect(app.backend.callsTo('plugins.sync').single, isEmpty);
    expect(find.text('目录已同步'), findsOneWidget);
    expect(find.text('下载并安装'), findsOneWidget);
  });
}
