import 'dart:convert';
import 'dart:io';

import 'package:dreamflutter/state/agent_controller.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'support/t91_harness.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'Windows modules keep a timer and a completed lesson across restart',
    (tester) async {
      final root = Directory.systemTemp.createTempSync('df-window-study-');
      const id = 'learning-assistant';
      const title = '服务恢复记录';
      const material = '三次服务恢复分别用了 20、30 和 40 分钟。平均恢复耗时等于总恢复时间除以恢复次数。';
      const explanation = '先把三次恢复用时相加，再除以三。平均恢复耗时为 30 分钟。';
      const questions = ['这三次恢复共用了多少分钟？', '平均值的分母是多少？', '平均恢复耗时是多少？'];
      const answers = ['90 分钟', '3 次', '30 分钟'];
      const feedback = '第 1 题的总时长 90 分钟正确。第 2 题分母 3 正确。第 3 题的平均值 30 分钟正确。';
      Finder key(String name) => find.byKey(ValueKey(name));
      String? recordId;
      try {
        for (var launch = 0; launch < 2; launch++) {
          final h = (await tester.runAsync(
            () => T91Harness.start(persistentRoot: root.path),
          ))!;
          Future<void> manage(String plugin, String action) async {
            h.agent.openSettings('插件');
            await h.tap(
              tester,
              find.descendant(
                of: key('plugin-$plugin'),
                matching: find.text(action),
              ),
            );
          }

          Future<void> openModule(String plugin) async {
            h.agent.showSection(AppSection.chat);
            await h.tap(tester, key('desktop-module-nav-$plugin'));
            await h.wait(
              tester,
              () => key('desktop-module-view-$plugin').evaluate().isNotEmpty,
            );
          }

          Future<Map> readState(String plugin) async =>
              await h.rpc('modules.state', {'id': plugin}) as Map;
          Future<void> enter(String name, String value) async {
            final field = key(name);
            await tester.ensureVisible(field);
            await tester.enterText(field, value);
            await tester.pump();
          }

          try {
            await h.mount(tester);
            await h.wait(tester, () => h.agent.desktopPlugins.loaded);
            if (launch == 0) {
              await manage('pomodoro', '安装');
              await manage(id, '安装');
              await openModule('pomodoro');
              await h.tap(tester, key('pomodoro-primary'));
              expect((await readState('pomodoro'))['status'], 'running');
              await h.shot(tester, '01-pomodoro-running');
              const review = '下一轮专注先安排一项阅读任务。';
              await h.rpc('test.reply', {'text': review});
              await h.tap(tester, key('pomodoro-review'));
              await h.wait(
                tester,
                () => find.text(review).evaluate().isNotEmpty,
              );
              await h.tap(tester, find.text('存为全局记忆'));
              await h.wait(
                tester,
                () => find.text('已存为记忆').evaluate().isNotEmpty,
              );
              h.agent.openSettings('学习助手');
              await h.tap(
                tester,
                find.descendant(
                  of: key('learning-difficulty'),
                  matching: find.text('进阶'),
                ),
              );
              expect((await readState(id))['difficulty'], 'advanced');
              await openModule(id);
              await h.wait(
                tester,
                () => key('learning-title').evaluate().isNotEmpty,
              );
              await enter('learning-title', title);
              await enter('learning-material', material);
              await h.tap(tester, key('learning-add'));
              await h.rpc('test.reply', {
                'text': jsonEncode({
                  'explanation': explanation,
                  'questions': questions,
                }),
              });
              await h.tap(tester, key('learning-explain'));
              await h.wait(
                tester,
                () => key('learning-answer-0').evaluate().isNotEmpty,
              );
              final guideInput =
                  (await h.rpc('test.inspect') as Map)['context'] as String;
              expect(guideInput, contains(material));
              expect(guideInput, contains('进阶'));
              await h.shot(tester, '02-learning-questions');
              for (final (index, value) in answers.indexed) {
                await enter('learning-answer-$index', value);
              }
              await h.rpc('test.reply', {
                'text': jsonEncode({'feedback': feedback}),
              });
              await h.tap(tester, key('learning-feedback'));
              await h.wait(
                tester,
                () => find.text(feedback).evaluate().isNotEmpty,
              );
              final gradingInput =
                  (await h.rpc('test.inspect') as Map)['context'] as String;
              for (final value in [...questions, ...answers]) {
                expect(gradingInput, contains(value));
              }
              final records = (await readState(id))['records'] as List;
              recordId = records.single['id'] as String;
              await h.shot(tester, '03-learning-feedback');
              await h.tap(tester, key('learning-save-memory'));
              await h.tap(tester, key('add-memory-confirm'));
              await h.wait(
                tester,
                () => find.text('已存为记忆').evaluate().isNotEmpty,
              );
            } else {
              await openModule('pomodoro');
              await h.tap(tester, key('pomodoro-primary'));
              expect((await readState('pomodoro'))['status'], 'paused');
              await openModule(id);
              await h.tap(tester, key('learning-history'));
              await h.tap(tester, key('learning-record-$recordId'));
              await h.wait(
                tester,
                () => find.text(feedback).evaluate().isNotEmpty,
              );
              await h.tap(tester, find.text('资料正文'));
              expect(find.text(material), findsOneWidget);
              for (final (index, value) in answers.indexed) {
                expect(
                  tester
                      .widget<TextField>(key('learning-answer-$index'))
                      .controller!
                      .text,
                  value,
                );
              }
              expect((await readState(id))['difficulty'], 'advanced');
              expect((await h.rpc('test.inspect') as Map)['context'], isEmpty);
              await manage(id, '停用');
              h.agent.showSection(AppSection.chat);
              await h.settle(tester);
              expect(key('desktop-module-nav-$id'), findsNothing);
              await manage(id, '启用');
              await openModule(id);
              await h.tap(tester, key('learning-history'));
              await h.tap(tester, key('learning-record-$recordId'));
              await h.wait(
                tester,
                () => find.text(feedback).evaluate().isNotEmpty,
              );
              await manage('pomodoro', '卸载');
              h.agent.showSection(AppSection.chat);
              await h.settle(tester);
              expect(key('desktop-module-nav-pomodoro'), findsNothing);
            }
          } finally {
            await h.close(tester);
          }
        }
      } finally {
        if (root.existsSync()) root.deleteSync(recursive: true);
      }
    },
    timeout: const Timeout(Duration(minutes: 4)),
  );
}
