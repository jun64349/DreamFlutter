import 'dart:convert';
import 'dart:io';

import 'package:dreamflutter/state/agent_controller.dart';
import 'package:dreamflutter/ui/overlay_panel.dart' show OverlayCloseButton;
import 'package:dreamflutter/ui/settings_page.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;

import 'support/t91_harness.dart';

const _demos = [
  'pomodoro', 'learning-assistant', 'research-dossier', 'experiment-compare',
  'usage-dashboard', 'window-shortcuts',
];

Finder _key(String value) => find.byKey(ValueKey(value));
Finder _nav(String id) => _key('desktop-module-nav-$id');
Finder _plugin(String id) => _key('plugin-$id');
Finder _prefs(String group) => _key('settings-nav-$group');
Finder _action(String id, String label) => find.descendant(of: _plugin(id), matching: find.text(label));
Finder _reply(String text) => find.textContaining(text, findRichText: true);

Directory _oldProfile({bool enableBuiltins = true}) {
  final root = Directory.systemTemp.createTempSync('df-window-clean-platform-');
  final data = Directory(p.join(root.path, 'data'))..createSync();
  File(p.join(data.path, 'system-plugins.json')).writeAsStringSync(jsonEncode({
    'dfMemory': true,
    'builtins': {'workbench': enableBuiltins, 'butterfly': enableBuiltins},
    'bundles': {for (final id in _demos) id: {'version': '1.0.0', 'enabled': true}},
  }));
  return root;
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const packageRoot = String.fromEnvironment('DREAMFLUTTER_NATIVE_PACKAGE');

  testWidgets('the clean native window opens management, chats in both modules and keeps shared spending',
    (tester) async {
      final root = _oldProfile();
      try {
        final h = (await tester.runAsync(() => T91Harness.start(
          nativePackage: packageRoot, persistentRoot: root.path,
          recentModules: const ['research-dossier', 'workbench'],
        )))!;
        try {
          await h.mount(tester);
          final agent = h.agent;
          final sandbox = await h.rpc('sandbox.status') as Map;
          expect(sandbox['kind'], 'appcontainer');
          expect(sandbox['online'], isFalse);
          expect(agent.section, AppSection.chat);
          expect(agent.desktopModuleId, isNull);
          expect(_nav('workbench'), findsOneWidget);
          expect(_nav('butterfly'), findsOneWidget);
          for (final id in _demos) {
            expect(_nav(id), findsNothing);
          }

          final close = find.byType(OverlayCloseButton);
          await h.tap(tester, _nav('manage'));
          expect(_key('settings-模块管理'), findsOneWidget);
          expect(agent.desktopPlugins.entries.where((entry) => entry.system).map((entry) => entry.id),
            unorderedEquals(['workbench', 'butterfly', 'memory']));
          const teamId = 'super-agent-team';
          final includesTeam = File(p.join(packageRoot, 'core', 'src', 'dsh', 'plugins', 'packages', teamId, 'manifest.ts')).existsSync();
          expect(agent.desktopPlugins.entries.where((entry) => !entry.system).map((entry) => entry.id),
            orderedEquals(includesTeam ? [teamId] : <String>[]));
          expect(find.text('暂无可安装模块'), includesTeam ? findsNothing : findsOneWidget);
          if (includesTeam) expect(_action(teamId, '安装'), findsOneWidget);
          expect(_nav(teamId), findsNothing);
          expect(find.text('同步目录'), findsNothing);
          expect(find.text('本地发行目录'), findsNothing);
          for (final id in ['workbench', 'butterfly', 'memory']) {
            expect(_action(id, '停用'), findsOneWidget);
            expect(_action(id, '卸载'), findsNothing);
          }
          for (final id in _demos) {
            expect(_plugin(id), findsNothing);
          }
          final labels = [
            _key('settings-section-一般'),
            for (final group in ['通用', '记忆', '模型', '外观', '窗口与通知', '数据与安全']) _prefs(group),
            _key('settings-section-模块'),
            for (final group in ['工作台', '蝶君', '模块管理']) _prefs(group),
            _key('settings-section-更多'),
            for (final group in ['归档与回收', '关于与更新', '开发者选项']) _prefs(group),
          ];
          for (final (index, label) in labels.indexed) {
            expect(label, findsOneWidget);
            if (index > 0) expect(tester.getTopLeft(label).dy, greaterThan(tester.getTopLeft(labels[index - 1]).dy));
          }
          await h.shot(tester, '01-module-management');

          final search = find.descendant(of: find.byType(SettingsPage),
            matching: find.byWidgetPredicate((widget) => widget is TextField &&
              widget.decoration?.hintText == '搜索设置'));
          await tester.enterText(search, '模块管理');
          await h.settle(tester);
          expect(_key('settings-search'), findsOneWidget);
          expect(_plugin('workbench'), findsOneWidget);
          await h.shot(tester, '02-settings-search');
          await h.tap(tester, _prefs('模块管理'));
          expect(_key('settings-模块管理'), findsOneWidget);
          expect(tester.widget<TextField>(search).controller!.text, isEmpty);
          await h.tap(tester, _prefs('关于与更新'));
          await h.wait(tester, () => find.text('v2.0.0-internal.clean.1').evaluate().isNotEmpty);
          expect(find.text('检查更新'), findsNothing);
          expect(find.text('自动检查更新'), findsNothing);
          await h.tap(tester, close);

          await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
          await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
          await tester.sendKeyEvent(LogicalKeyboardKey.keyU);
          await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
          await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
          expect(agent.section, AppSection.chat);
          const workbenchPrompt = '工作台收到以后，请回我一份窗口验收回执。';
          const workbenchReply = '工作台已收到这条窗口验收消息。';
          await h.rpc('test.reply', {'text': workbenchReply});
          await h.send(tester, workbenchPrompt);
          expect(_reply(workbenchReply), findsWidgets);
          expect((await h.rpc('test.inspect') as Map)['lastPrompt'], contains(workbenchPrompt));
          final workbenchSession = agent.currentSessionPath;
          expect(workbenchSession, isNotNull);
          await h.shot(tester, '03-workbench');

          await h.tap(tester, _nav('butterfly'));
          await h.wait(tester, () => agent.butterfly?.isReady == true && h.composer.evaluate().isNotEmpty);
          expect(agent.section, AppSection.butterfly);
          expect(_key('desktop-module-sidebar-butterfly'), findsOneWidget);
          const butterflyPrompt = '你好蝶君，请打个招呼。';
          const butterflyReply = '你好，这里是蝶君。';
          await h.rpc('test.reply', {'text': butterflyReply});
          await h.send(tester, butterflyPrompt, owner: agent.butterfly);
          expect(_reply(butterflyReply), findsWidgets);
          expect((await h.rpc('test.inspect') as Map)['lastPrompt'], contains(butterflyPrompt));
          expect(agent.butterfly!.currentSessionPath, isNotNull);
          expect(agent.butterfly!.currentSessionPath, isNot(workbenchSession));
          await h.shot(tester, '04-butterfly');

          await h.tap(tester, _key('desktop-sidebar-spending'));
          expect(agent.section, AppSection.spending);
          expect(find.text('明细'), findsOneWidget);
          expect(find.text('近 7 天用量'), findsNothing);
          await h.shot(tester, '05-spending');
          await h.tap(tester, close);
          expect(agent.section, AppSection.butterfly);
          expect(_reply(butterflyReply), findsWidgets);
          await h.tap(tester, _nav('workbench'));
          expect(agent.currentSessionPath, workbenchSession);
          expect(_reply(workbenchReply), findsWidgets);
          expect(tester.takeException(), isNull);
        } finally {
          await h.close(tester);
          await tester.binding.setSurfaceSize(null);
        }
      } finally {
        root.deleteSync(recursive: true);
      }
    },
    skip: !Platform.isWindows || packageRoot.isEmpty,
    timeout: const Timeout(Duration(minutes: 4)),
  );

  testWidgets('an old demo location opens management when both built-ins are disabled',
    (tester) async {
      final root = _oldProfile(enableBuiltins: false);
      try {
        final h = (await tester.runAsync(() => T91Harness.start(
          persistentRoot: root.path, recentModules: _demos,
        )))!;
        try {
          await h.mount(tester);
          expect(h.agent.section, AppSection.settings);
          expect(h.agent.hasAvailableModule, isFalse);
          expect(_key('settings-模块管理'), findsOneWidget);
          expect(_nav('workbench'), findsNothing);
          expect(_nav('butterfly'), findsNothing);
          expect(_action('workbench', '启用'), findsOneWidget);
          expect(_action('butterfly', '启用'), findsOneWidget);
          expect(_action('memory', '停用'), findsOneWidget);
          await h.tap(tester, _action('workbench', '启用'));
          await h.wait(tester, () => h.agent.hasAvailableModule && h.agent.isReady);
          await h.tap(tester, find.byType(OverlayCloseButton));
          expect(h.agent.section, AppSection.chat);
          expect(_nav('workbench'), findsOneWidget);
          expect(_nav('butterfly'), findsNothing);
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
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
