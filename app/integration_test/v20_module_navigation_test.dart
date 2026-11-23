import 'dart:ffi' hide Size;
import 'dart:io';

import 'package:dreamflutter/state/agent_controller.dart';
import 'package:dreamflutter/ui/attention_page.dart';
import 'package:dreamflutter/ui/desktop_plugins_panel.dart';
import 'package:dreamflutter/ui/library_page.dart';
import 'package:dreamflutter/ui/memory_page.dart';
import 'package:dreamflutter/ui/onboarding_tour.dart';
import 'package:dreamflutter/ui/schedule_page.dart';
import 'package:dreamflutter/ui/settings_workspace.dart';
import 'package:dreamflutter/ui/spending_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;
import 'package:window_manager/window_manager.dart';

import 'support/t91_harness.dart';

const _manage = 'manage';
const _workbench = 'workbench';
const _butterfly = 'butterfly';
const _timer = 'pomodoro';
const _learning = 'learning-assistant';
const _research = 'research-dossier';
const _experiment = 'experiment-compare';
const _plugins = [_timer, _learning, _research, _experiment];
const _activeModules = [_workbench, _butterfly, ..._plugins];
const _order = [_manage, ..._activeModules];
const _moduleActions = {
  _timer: {'timer': '计时', 'review': '专注回顾'},
  _learning: {'material': '学习资料', 'records': '学习记录'},
  _experiment: {'compare': '新对照', 'records': '对照记录'},
};

Finder _key(String id) => find.byKey(ValueKey(id));
Finder _nav(String id) => _key('desktop-module-nav-$id');
Finder _sidebar(String id) => _key('desktop-module-sidebar-$id');
Finder _view(String id) => _key('desktop-module-view-$id');
Finder _destination(String id, String destination) =>
    _key('desktop-module-destination-$id-$destination');
Finder _within(Finder scope, Finder target) =>
    find.descendant(of: scope, matching: target);

void _expectVerticalOrder(WidgetTester tester, List<String> ids) {
  final navigation = _key('desktop-module-navigation');
  final footer = _key('desktop-sidebar-footer');
  expect(navigation, findsOneWidget);
  expect(footer, findsOneWidget);
  expect(_within(_nav(_manage), find.text('模块管理')), findsOneWidget);
  Rect? previous;
  for (final id in ids) {
    final row = _within(navigation, _nav(id));
    expect(row.hitTestable(), findsOneWidget);
    final current = tester.getRect(row);
    if (previous != null) {
      expect(current.top, greaterThanOrEqualTo(previous.bottom));
      expect(current.left, closeTo(previous.left, 1));
      expect(current.width, closeTo(previous.width, 1));
    }
    previous = current;
  }
  expect(tester.getRect(footer).top, greaterThan(previous!.bottom));
  expect(
    _within(footer, _key('desktop-sidebar-settings')).hitTestable(),
    findsOneWidget,
  );
  expect(
    _within(footer, _key('desktop-sidebar-spending')).hitTestable(),
    findsOneWidget,
  );
}

void _expectSidebar(WidgetTester tester, String id) {
  expect(_sidebar(id), findsOneWidget);
  for (final other in _activeModules.where((other) => other != id)) {
    expect(_sidebar(other), findsNothing);
  }
  for (final module in _activeModules.where(
    (module) => _nav(module).evaluate().isNotEmpty,
  )) {
    final control = _within(_nav(module), find.byType(Semantics)).first;
    expect(tester.widget<Semantics>(control).properties.selected, module == id);
  }
  expect(
    find.byType(TourProgressCard),
    id == _workbench || id == _butterfly ? findsOneWidget : findsNothing,
  );
  final middle = _sidebar(id);
  if (id != _workbench && id != _butterfly) {
    for (final label in ['新对话', '等你处理', '日程', '记忆', '技能']) {
      expect(_within(middle, find.byTooltip(label)), findsNothing);
    }
    expect(_within(middle, _key('sidebar-search')), findsNothing);
    for (final action
        in (_moduleActions[id] ?? const <String, String>{}).entries) {
      final row = _within(middle, _destination(id, action.key));
      expect(row.hitTestable(), findsOneWidget);
      expect(_within(row, find.text(action.value)), findsOneWidget);
    }
    return;
  }
  for (final label in ['新对话', '等你处理', '记忆', '技能']) {
    expect(
      _within(middle, find.byTooltip(label)).hitTestable(),
      findsOneWidget,
    );
  }
  expect(
    _within(middle, find.byTooltip('日程')),
    id == _butterfly ? findsOneWidget : findsNothing,
  );
  expect(_within(middle, _key('sidebar-search')), findsOneWidget);
}

Future<void> _prepareCuratedFeed(T91Harness harness, Directory root) async {
  final feed = p.join(root.path, 'DreamFlutter-module-feed');
  final package = await Process.run('node', [
    p.absolute('..', 'scripts', 'package-curated-modules.mjs'),
    '1.6.1',
    feed,
  ]);
  expect(package.exitCode, 0, reason: '${package.stderr} ${package.stdout}');
  await harness.rpc('plugins.sync', {'directory': feed});
}

Future<void> _resizeWindowsRunner(Size size) async {
  await windowManager.ensureInitialized();
  await windowManager.show(inactive: true);
  if (await windowManager.isMaximized()) await windowManager.unmaximize();
  // Resize the native HWND directly. The plugin's setSize returned the
  // minimum caption width from this Windows integration runner.
  final setWindowPos = DynamicLibrary.open('user32.dll')
      .lookupFunction<
        Int32 Function(IntPtr, IntPtr, Int32, Int32, Int32, Int32, Uint32),
        int Function(int, int, int, int, int, int, int)
      >('SetWindowPos');
  final handle = await windowManager.getId();
  final scale = windowManager.getDevicePixelRatio();
  const keepPositionOrderAndFocus = 0x0002 | 0x0004 | 0x0010;
  expect(
    setWindowPos(
      handle,
      0,
      0,
      0,
      (size.width * scale).round(),
      (size.height * scale).round(),
      keepPositionOrderAndFocus,
    ),
    isNot(0),
  );
  final actual = await windowManager.getSize();
  expect(
    actual.width,
    closeTo(size.width, 2),
    reason: 'native outer size $actual',
  );
  expect(
    actual.height,
    closeTo(size.height, 2),
    reason: 'native outer size $actual',
  );
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'Windows module rail, independent sidebars and shared overlays',
    (tester) async {
      final root = Directory.systemTemp.createTempSync('df-module-navigation-');
      try {
        final h = (await tester.runAsync(
          () => T91Harness.start(persistentRoot: root.path),
        ))!;
        final agent = h.agent;
        final settings = find.byType(SettingsOverlay);
        final spending = find.byType(SpendingOverlay);
        final pluginGroup = _within(settings, _key('settings-插件'));
        final pluginList = _within(
          pluginGroup,
          find.byType(DesktopPluginsPanel),
        );
        Finder installedAction(String id, String title) =>
            _within(_within(pluginList, _key('plugin-$id')), find.text(title));
        Future<void> tap(Finder finder) => h.tap(tester, finder);
        Future<void> shot(String name) => h.shot(tester, name);
        Future<void> close(Finder overlay) =>
            tap(_within(overlay, find.byTooltip('关闭（Esc）')));
        Future<void> manage(String id, String action) async {
          await tap(_within(_key('plugin-$id'), find.text(action)));
          await h.wait(
            tester,
            () => agent.desktopPlugins.active(id) == (action != '停用'),
          );
          expect(settings, findsOneWidget);
        }

        Future<void> openPlugins() async {
          await tap(_key('desktop-sidebar-settings'));
          expect(agent.section, AppSection.settings);
          await tap(_key('settings-nav-插件'));
        }

        Future<void> openModuleManagement() async {
          await tap(_nav(_manage));
          expect(agent.section, AppSection.settings);
          expect(settings, findsOneWidget);
          expect(pluginList, findsOneWidget);
        }

        Future<void> openModule(String id) async {
          await tap(_nav(id));
          expect(agent.desktopModuleId, id);
          expect(_view(id), findsOneWidget);
          _expectSidebar(tester, id);
          for (final destination
              in _moduleActions[id]?.keys ?? const <String>[]) {
            await tap(_within(_sidebar(id), _destination(id, destination)));
            expect(agent.desktopModuleDestination, destination);
            expect(_view(id), findsOneWidget);
          }
        }

        Future<void> disableAndRestore(String id, AppSection fallback) async {
          await openModuleManagement();
          await manage(id, '停用');
          expect(installedAction(id, '启用'), findsOneWidget);
          expect(agent.desktopModuleId, isNull);
          expect(agent.section, AppSection.settings);
          expect(_nav(id), findsNothing);
          await close(settings);
          expect(agent.section, fallback);
          _expectSidebar(
            tester,
            fallback == AppSection.schedules ? _butterfly : _workbench,
          );
          expect(_view(id), findsNothing);
          _expectVerticalOrder(
            tester,
            _order.where((row) => row != id).toList(),
          );

          await openModuleManagement();
          await manage(id, '启用');
          expect(installedAction(id, '停用'), findsOneWidget);
          await close(settings);
          expect(agent.section, fallback);
          _expectVerticalOrder(tester, _order);
        }

        try {
          const narrow = Size(690, 682);
          await tester.runAsync(() => _resizeWindowsRunner(narrow));
          await tester.runAsync(
            () => _resizeWindowsRunner(const Size(1400, 950)),
          );
          await h.mount(tester);
          await h.wait(tester, () => agent.desktopPlugins.loaded);
          _expectVerticalOrder(tester, [_manage, _workbench, _butterfly]);
          for (final id in _plugins) {
            expect(_nav(id), findsNothing);
          }
          await tester.runAsync(() => _prepareCuratedFeed(h, root));
          await openPlugins();
          for (final id in [_timer, _learning, _research]) {
            await manage(id, '安装');
          }
          await manage(_experiment, '下载并安装');
          await close(settings);

          _expectVerticalOrder(tester, _order);
          _expectSidebar(tester, _workbench);
          await shot('01-workbench');
          final workbench = _sidebar(_workbench);
          await tap(_within(workbench, find.byTooltip('新对话')));
          expect(h.composer, findsOneWidget);
          await tap(_within(workbench, find.byTooltip('记忆')));
          await close(find.byType(MemoryOverlay));
          await tap(_within(workbench, find.byTooltip('技能')));
          await close(find.byType(LibraryOverlay));
          await tap(_within(workbench, find.byTooltip('等你处理')));
          expect(find.byType(AttentionPage), findsOneWidget);

          await openModule(_experiment);
          await shot('02-experiment');
          await disableAndRestore(_experiment, AppSection.tasks);
          expect(find.byType(AttentionPage), findsOneWidget);

          await tap(_nav(_butterfly));
          _expectSidebar(tester, _butterfly);
          await shot('03-butterfly');
          await tap(_within(_sidebar(_butterfly), find.byTooltip('日程')));
          expect(find.byType(SchedulePage), findsOneWidget);
          await openModule(_timer);
          await shot('04-pomodoro');
          await openModule(_learning);
          await shot('05-learning');

          // Seed readable sources in the real isolated Core, then create the
          // local report through the same visible form as a user.
          const firstSource = '高温循环甲组.md';
          const olderQuestion = '甲乙两组的高温循环次数相同吗？';
          const question = '两组阀门经历高温循环后的泄漏量有何区别？';
          final imported = await h.rpc('modules.action', {
            'id': _research,
            'action': 'import',
            'files': [
              {'name': firstSource, 'text': '在 80 摄氏度循环五十次后，甲组阀门未发现泄漏。'},
              {'name': '高温循环乙组.txt', 'text': '在 80 摄氏度循环五十次后，乙组阀门泄漏量为 2 毫升。'},
            ],
          }) as Map;
          final firstOverview = await h.rpc('modules.research', {
            'id': _research,
            'question': olderQuestion,
            'sourceIds': [
              for (final row in imported['sources'] as List) row['id'],
            ],
            'useModel': false,
          }) as Map;
          final olderId =
              (firstOverview['reports'] as List).single['id'] as String;
          final olderView = _key('research-report-$olderId');
          await openModule(_research);
          final researchSidebar = _sidebar(_research);
          final sources = _within(
            researchSidebar,
            _destination(_research, 'sources'),
          );
          final reports = _within(
            researchSidebar,
            _destination(_research, 'reports'),
          );
          await tap(sources);
          await h.wait(
            tester,
            () => find.text(firstSource).evaluate().isNotEmpty,
          );
          expect(_key('research-sources-section'), findsOneWidget);
          final questionInput = _key('research-question');
          await tester.ensureVisible(questionInput);
          await tester.enterText(questionInput, question);
          await tester.pump();
          await tap(_key('research-summarize'));
          await h.wait(
            tester,
            () =>
                olderView.evaluate().isEmpty &&
                _key('research-citation-0-0').evaluate().isNotEmpty,
          );
          final overview =
              await h.rpc('modules.state', {'id': _research}) as Map;
          final reportsFromCore = overview['reports'] as List;
          expect(reportsFromCore, hasLength(2));
          final report = reportsFromCore.singleWhere(
            (row) => row['question'] == question,
          ) as Map;
          expect(report['mode'], 'local');
          final reportView = _key('research-report-${report['id']}');
          await tap(reports);
          expect(_key('research-reports-section'), findsOneWidget);
          expect(reportView, findsOneWidget);
          final olderRow = _within(
            researchSidebar,
            _destination(_research, 'report:$olderId'),
          );
          expect(_within(olderRow, find.text(olderQuestion)), findsOneWidget);
          await tap(olderRow);
          expect(olderView, findsOneWidget);
          expect(reportView, findsNothing);
          await shot('06-research');
          await tap(sources);
          expect(
            tester.widget<TextField>(questionInput).controller!.text,
            question,
          );
          await tap(reports);
          await tap(olderRow);
          expect(olderView, findsOneWidget);

          await tap(_key('desktop-sidebar-spending'));
          expect(spending, findsOneWidget);
          expect(agent.desktopModuleId, _research);
          _expectSidebar(tester, _research);
          await shot('07-shared-spending');
          await close(spending);
          expect(olderView, findsOneWidget);
          await tap(_key('desktop-sidebar-settings'));
          expect(settings, findsOneWidget);
          expect(agent.desktopModuleId, _research);
          _expectSidebar(tester, _research);
          await close(settings);
          expect(olderView, findsOneWidget);
          await openModuleManagement();
          for (final id in _plugins) {
            expect(installedAction(id, '停用'), findsOneWidget);
            expect(installedAction(id, '卸载'), findsOneWidget);
          }
          expect(agent.desktopModuleId, _research);
          expect(agent.desktopModuleDestination, 'report:$olderId');
          _expectSidebar(tester, _research);
          await shot('09-module-management');
          await close(settings);
          expect(olderView, findsOneWidget);
          expect(reportView, findsNothing);
          await disableAndRestore(_research, AppSection.schedules);
          expect(find.byType(SchedulePage), findsOneWidget);
          await openModule(_research);
          await h.wait(tester, () => reportView.evaluate().isNotEmpty);
          await tap(reports);
          await tap(olderRow);
          expect(olderView, findsOneWidget);
          expect((await h.rpc('test.inspect') as Map)['context'], isEmpty);

          // Use a real Windows window resize and the corresponding Flutter
          // test surface to exercise the workspace drawer at narrow width.
          await tester.runAsync(() => _resizeWindowsRunner(narrow));
          await tester.binding.setSurfaceSize(narrow);
          await h.settle(tester);
          final drawer = find.byTooltip('打开侧栏');
          await tap(drawer);
          _expectVerticalOrder(tester, _order);
          _expectSidebar(tester, _research);
          await shot('08-narrow-research-drawer');
          await openModuleManagement();
          expect(_key('desktop-module-navigation').hitTestable(), findsNothing);
          expect(
            tester
                .state<FormFieldState<String>>(_within(settings, _key('插件')))
                .value,
            '插件',
          );
          expect(agent.desktopModuleId, _research);
          expect(agent.desktopModuleDestination, 'report:$olderId');
          await shot('10-narrow-module-management');
          await close(settings);
          expect(olderView, findsOneWidget);
          expect(_key('desktop-module-navigation').hitTestable(), findsNothing);
          await tap(drawer);
          await tap(_nav(_workbench));
          expect(agent.section, AppSection.chat);
          expect(_key('desktop-module-navigation').hitTestable(), findsNothing);
          await tap(drawer);
          _expectSidebar(tester, _workbench);
          await tap(_key('desktop-sidebar-settings'));
          expect(settings, findsOneWidget);
          await close(settings);
          expect(agent.section, AppSection.chat);
          expect(tester.takeException(), isNull);
        } finally {
          await h.close(tester);
          await tester.binding.setSurfaceSize(null);
        }
      } finally {
        root.deleteSync(recursive: true);
      }
    },
    skip: !Platform.isWindows,
    timeout: const Timeout(Duration(minutes: 5)),
  );
}
