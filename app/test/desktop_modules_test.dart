import 'dart:async';
import 'dart:io';

import 'package:dreamflutter/state/agent_controller.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/agent_scope.dart';
import 'package:dreamflutter/ui/home_page.dart';
// Substitute the native picker in this widget test.
// ignore: depend_on_referenced_packages
import 'package:file_selector_platform_interface/file_selector_platform_interface.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 't87_fixture.dart';

const _learning = 'learning-assistant';
const _timer = 'pomodoro';

Finder key(String value) => find.byKey(ValueKey(value));

Finder pluginAction(String id, String action) =>
    find.descendant(of: key('plugin-$id'), matching: find.text(action));

class _FilePicker extends FileSelectorPlatform {
  _FilePicker(this.file);
  final XFile file;

  @override
  Future<XFile?> openFile({
    List<XTypeGroup>? acceptedTypeGroups,
    String? initialDirectory,
    String? confirmButtonText,
  }) async {
    expect(acceptedTypeGroups!.single.extensions, ['txt', 'md']);
    return file;
  }
}

class _ModulesFixture {
  _ModulesFixture(this.app) {
    app.backend.handlers.addAll({
      'plugins.list': (_) => {'plugins': [
        {
          'id': 'memory', 'title': '记忆', 'description': '', 'version': '1',
          'kind': 'system', 'installed': true, 'enabled': memory, 'active': memory,
        },
        _plugin(_timer, '番茄钟'),
        _plugin(_learning, '学习助手'),
      ]},
      'plugins.install': (params) {
        installed.add(params['id'] as String);
        enabled.add(params['id'] as String);
        return null;
      },
      'plugins.disable': (params) {
        enabled.remove(params['id']);
        return null;
      },
      'plugins.enable': (params) {
        enabled.add(params['id'] as String);
        return null;
      },
      'modules.state': (params) => params['id'] == _timer
          ? {
              'status': 'idle', 'phase': 'focus', 'remainingMs': 1500000,
              'completedFocus': 0, 'focusMinutes': 25, 'breakMinutes': 5,
            }
          : _state(),
      'modules.settings': (params) {
        difficulty = params['difficulty'] as String;
        return _state();
      },
      'modules.action': (params) {
        switch (params['action']) {
          case 'add':
            record = {
              'id': 'one', 'title': params['title'], 'content': params['content'],
              'status': 'material', 'createdAt': 1, 'updatedAt': 1,
              'explanation': null, 'questions': [], 'answers': [], 'feedback': null,
            };
          case 'cancel':
            pending?.completeError(CoreException('cancelled', '操作已取消'));
            return {'cancelled': true};
        }
        return {'record': {...record!}};
      },
      'modules.learn': (params) async {
        if (params['action'] == 'explain') {
          if (pending case final gate?) {
            try {
              await gate.future;
            } finally {
              pending = null;
            }
          }
          record!.addAll({
            'status': 'questions', 'updatedAt': 2, 'explanation': '用排队的例子理解平均等待时间。',
            'questions': ['何时需要排队？', '如何缩短等待？', '如何测量效果？'],
          });
        } else {
          record!.addAll({
            'status': 'answered', 'updatedAt': 3, 'answers': params['answers'],
          });
          if (failFeedback) throw CoreException('learning_failed', '反馈生成失败，请重试');
          record!.addAll({
            'status': 'reviewed', 'updatedAt': 4, 'feedback': '比较改造前后的平均等待时间。',
          });
        }
        return {'record': {...record!}};
      },
    });
  }

  final T87Fixture app;
  final installed = <String>{};
  final enabled = <String>{};
  bool memory = true;
  bool failFeedback = false;
  Json? record;
  String difficulty = 'standard';
  Completer<void>? pending;

  Json _plugin(String id, String title) => {
    'id': id, 'title': title, 'description': '', 'version': '1', 'kind': 'catalog',
    'installed': installed.contains(id), 'enabled': enabled.contains(id),
    'active': enabled.contains(id),
    'module': {'id': id, 'view': id, 'settings': id},
  };

  Json _state() => {
    'difficulty': difficulty,
    'records': [?record],
    'activeRequest': null,
  };

  Future<void> mount(WidgetTester t, {Brightness brightness = Brightness.light}) async {
    await t.pumpWidget(AgentScope(
      controller: app.agent,
      child: MaterialApp(
        theme: buildTheme(brightness),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(disableAnimations: true),
          child: child!,
        ),
        home: const HomePage(),
      ),
    ));
    await t.pumpAndSettle();
  }
}

Future<_ModulesFixture> _fixture(WidgetTester t, Size size) async {
  await t.binding.setSurfaceSize(size);
  final f = _ModulesFixture((await t.runAsync(T87Fixture.create))!);
  addTearDown(() async {
    await t.pumpWidget(const SizedBox());
    await t.runAsync(f.app.dispose);
    await t.binding.setSurfaceSize(null);
  });
  return f;
}

Future<void> tap(WidgetTester t, Finder finder) async {
  await t.ensureVisible(finder);
  await t.pump();
  await t.tap(finder);
  await t.pumpAndSettle();
}

void main() {
  testWidgets('installed modules get sidebar entries and lower settings; disabling returns to the workspace',
    (t) async {
      final f = await _fixture(t, const Size(1500, 920));
      final agent = f.app.agent;
      await agent.desktopPlugins.refresh();
      await f.mount(t);
      expect(key('desktop-module-nav-$_timer'), findsNothing);
      expect(key('desktop-module-nav-$_learning'), findsNothing);

      await tap(t, find.byTooltip('设置'));
      await tap(t, key('settings-nav-插件'));
      await tap(t, pluginAction(_timer, '安装'));
      await tap(t, pluginAction(_learning, '安装'));
      expect(key('desktop-module-nav-$_timer'), findsOneWidget);
      expect(key('desktop-module-nav-$_learning'), findsOneWidget);
      expect(t.getTopLeft(key('settings-nav-开发者选项')).dy,
        lessThan(t.getTopLeft(key('settings-nav-番茄钟')).dy));

      await tap(t, key('settings-nav-番茄钟'));
      expect(key('desktop-module-settings-$_timer'), findsOneWidget);
      expect(find.text('专注时长'), findsOneWidget);
      await tap(t, key('settings-nav-学习助手'));
      expect(key('desktop-module-settings-$_learning'), findsOneWidget);
      await tap(t, find.text('进阶'));
      expect(f.difficulty, 'advanced');

      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(agent.section, AppSection.chat);
      await tap(t, key('desktop-module-nav-$_timer'));
      expect(key('desktop-module-view-$_timer'), findsOneWidget);
      expect(find.text('25:00'), findsOneWidget);
      await tap(t, key('desktop-module-nav-$_learning'));
      expect(key('desktop-module-view-$_timer'), findsNothing);
      expect(key('desktop-module-view-$_learning'), findsOneWidget);
      await t.enterText(key('learning-title'), '草稿');
      await tap(t, find.byTooltip('设置'));
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(t.widget<TextField>(key('learning-title')).controller!.text, '草稿');

      agent.openSettings('插件');
      await t.pumpAndSettle();
      await tap(t, pluginAction(_learning, '停用'));
      expect(key('desktop-module-nav-$_learning'), findsNothing);
      expect(key('settings-nav-学习助手'), findsNothing);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(agent.section, AppSection.chat);
      expect(key('desktop-module-view-$_learning'), findsNothing);
      expect(t.takeException(), isNull);
    }, skip: !Platform.isWindows);

  testWidgets('learning opens from the narrow sidebar, reads a UTF-8 file and resumes a recorded practice',
    (t) async {
      final f = await _fixture(t, const Size(690, 690));
      f.installed.add(_learning);
      f.enabled.add(_learning);
      await f.app.agent.desktopPlugins.refresh();
      const source = '# 排队\n记录进入和离开的时刻。';
      final file = File('${f.app.root.path}/排队笔记.md')..writeAsStringSync(source);
      final originalPicker = FileSelectorPlatform.instance;
      FileSelectorPlatform.instance = _FilePicker(XFile(file.path));
      addTearDown(() => FileSelectorPlatform.instance = originalPicker);

      Future<void> openLearning() async {
        await tap(t, find.byTooltip('打开侧栏'));
        await tap(t, key('desktop-module-nav-$_learning'));
      }

      await f.mount(t, brightness: Brightness.dark);
      await openLearning();
      expect(f.app.backend.callsTo('modules.learn'), isEmpty);
      final title = t.widget<TextField>(key('learning-title')).controller!;
      await t.runAsync(() async {
        final received = Completer<void>();
        void imported() {
          if (title.text.isNotEmpty && !received.isCompleted) received.complete();
        }
        title.addListener(imported);
        try {
          await t.tap(key('learning-import'));
          await received.future.timeout(const Duration(seconds: 5));
        } finally {
          title.removeListener(imported);
        }
      });
      await t.pumpAndSettle();
      expect(t.widget<TextField>(key('learning-material')).controller!.text, source);
      await tap(t, key('learning-add'));
      expect(f.app.backend.callsTo('modules.action').single, {
        'id': _learning, 'action': 'add', 'title': '排队笔记', 'content': source,
      });
      expect(f.app.backend.callsTo('modules.learn'), isEmpty);

      f.pending = Completer<void>();
      await t.tap(key('learning-explain'));
      await t.pump();
      expect(find.text('正在讲解和出题'), findsOneWidget);
      await tap(t, key('learning-cancel'));
      expect(find.text('已取消'), findsOneWidget);
      await tap(t, key('learning-explain'));
      expect(find.text('用排队的例子理解平均等待时间。', findRichText: true), findsOneWidget);
      expect(f.app.backend.callsTo('memory.save'), isEmpty);

      const answers = ['超过服务容量', '调整服务人数', '比较平均等待时间'];
      for (final (i, answer) in answers.indexed) {
        await t.ensureVisible(key('learning-answer-$i'));
        await t.enterText(key('learning-answer-$i'), answer);
      }
      f.failFeedback = true;
      await tap(t, key('learning-feedback'));
      expect(find.text('反馈生成失败，请重试'), findsOneWidget);
      expect(find.text('重新生成反馈'), findsOneWidget);
      f.failFeedback = false;
      await tap(t, key('learning-feedback'));
      expect(f.app.backend.callsTo('modules.learn').last['answers'], answers);
      expect(find.text('比较改造前后的平均等待时间。', findRichText: true), findsOneWidget);
      expect(f.app.backend.callsTo('memory.save'), isEmpty);

      await tap(t, key('learning-save-memory'));
      await t.enterText(key('add-memory-content'), '关注改造前后的平均等待时间');
      await tap(t, key('add-memory-confirm'));
      expect(f.app.backend.callsTo('memory.save').single, {
        'scope': 'global', 'kind': 'background', 'content': '关注改造前后的平均等待时间',
      });
      f.memory = false;
      await f.app.agent.desktopPlugins.refresh();
      await t.pumpAndSettle();
      expect(key('learning-save-memory'), findsNothing);

      await t.pumpWidget(const SizedBox());
      f.app.agent.showSection(AppSection.chat);
      await f.mount(t, brightness: Brightness.dark);
      await openLearning();
      await tap(t, key('learning-history'));
      await tap(t, key('learning-record-one'));
      expect(t.widget<TextField>(key('learning-answer-2')).controller!.text, answers.last);
      expect(find.text('比较改造前后的平均等待时间。', findRichText: true), findsOneWidget);
      expect(key('learning-save-memory'), findsNothing);
      expect(t.takeException(), isNull);
    }, skip: !Platform.isWindows);
}
