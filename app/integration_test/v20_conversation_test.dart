import 'dart:io';

import 'package:dreamflutter/main.dart';
import 'package:dreamflutter/state/backend.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'support/t91_harness.dart';

Finder key(String id) => find.byKey(ValueKey(id));
const research = 'research-dossier';
const learning = 'learning-assistant';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'research follow-ups, citations, module memory, disabled built-ins and recovery after restart',
    (t) async {
      final root = Directory.systemTemp.createTempSync('df-module-followup-');
      late String reportId, readingId;
      const firstAnswer = '第一组的测量结果来自这段原文 [1.1]';
      const nextAnswer = '两组结果不同，前面的引用仍可核对 [1.1]';
      final memoryDraft = '科研私记：这组样本只在本项目中比较。';
      const shared = '阅读资料时先给一个例子。';
      try {
        for (var launch = 0; launch < 2; launch++) {
          final h = (await t.runAsync(
            () => T91Harness.start(persistentRoot: root.path),
          ))!;
          Future<void> manage(String id, String action) async {
            final control = find.descendant(
              of: key('plugin-$id'),
              matching: find.text(action),
            );
            await h.tap(t, control);
            await h.wait(
              t,
              () => h.agent.desktopPlugins.entries.any(
                (e) =>
                    e.id == id &&
                    (action == '停用'
                        ? !e.enabled
                        : action == '安装'
                        ? e.installed
                        : e.enabled),
              ),
            );
          }

          Future<void> ask(
            String text,
            String answer, {
            bool withTool = false,
          }) async {
            await h.rpc(withTool ? 'test.researchReply' : 'test.reply', {
              'text': answer,
            });
            final field = key('$research-followup-input');
            await t.ensureVisible(field);
            await t.enterText(field, text);
            await t.pump();
            await h.tap(t, key('$research-followup-send'));
            await h.wait(t, () => find.text(answer).evaluate().isNotEmpty);
          }

          try {
            if (launch == 0) {
              await h.mount(t);
              await h.tap(t, key('desktop-module-nav-manage'));
              await manage(research, '安装');
              await manage(learning, '安装');
              await h.tap(t, find.byTooltip('关闭（Esc）'));
              final sources = asJsonMap(
                await h.rpc('modules.action', {
                  'id': research,
                  'action': 'import',
                  'files': [
                    {'name': '甲组记录.txt', 'text': '在压力循环中，样品甲的读数为 16 MPa。'},
                    {'name': '乙组记录.txt', 'text': '在压力循环中，样品乙的读数为 22 MPa。'},
                  ],
                }),
              );
              final result = asJsonMap(
                await h.rpc('modules.research', {
                  'id': research,
                  'question': '压力循环中两组读数是否相同？',
                  'sourceIds': (sources['sources'] as List)
                      .map((s) => s['id'])
                      .toList(),
                }),
              );
              reportId =
                  asJsonMap((result['reports'] as List).first)['id'] as String;
              final material = asJsonMap(
                await h.rpc('modules.action', {
                  'id': learning,
                  'action': 'add',
                  'title': '可靠性读书笔记',
                  'content': '并联元件可以分担负载。',
                }),
              );
              readingId = asJsonMap(material['record'])['id'] as String;
              await h.tap(t, key('desktop-module-nav-$research'));
              await h.tap(t, key('$research-followup-open'));
              await ask('第一条结论来自哪份资料？', firstAnswer, withTool: true);
              final reference = key('followup-citation-[1.1]').first;
              await h.tap(t, reference);
              await h.wait(
                t,
                () => key('research-source-text').evaluate().isNotEmpty,
              );
              final excerpt = t
                  .widget<SelectableText>(key('research-source-text'))
                  .data!;
              expect(excerpt, contains('压力循环'));
              await h.tap(t, find.text('关闭'));
              await h.tap(t, find.text('记住…'));
              final dialog = find.byType(AlertDialog);
              await t.enterText(
                find.descendant(of: dialog, matching: find.byType(TextField)),
                memoryDraft,
              );
              await h.tap(t, find.text('保存记忆'));
              await h.wait(t, () => dialog.evaluate().isEmpty);
              await h.tap(t, find.text('记住…'));
              await h.tap(t, find.byType(DropdownButton<String>));
              await h.tap(t, find.text('个人偏好 · 全平台共享').last);
              await t.enterText(
                find.descendant(of: dialog, matching: find.byType(TextField)),
                shared,
              );
              await h.tap(t, find.text('保存记忆'));
              await h.wait(t, () => dialog.evaluate().isEmpty);
              await h.tap(t, key('share-report-with-learning'));
              expect(find.byType(AlertDialog), findsOneWidget);
              expect(find.textContaining(memoryDraft), findsNothing);
              await h.tap(t, key('confirm-report-transfer'));
              await h.wait(
                t,
                () => key('$learning-followup-open').evaluate().isNotEmpty,
              );
              await h.tap(t, key('$learning-followup-open'));
              await h.rpc('test.reply', {'text': '我会先举例说明。'});
              await t.enterText(key('$learning-followup-input'), '我喜欢怎样看资料？');
              await t.pump();
              await h.tap(t, key('$learning-followup-send'));
              await h.wait(
                t,
                () => find.text('我会先举例说明。').evaluate().isNotEmpty,
              );
              final otherPrompt =
                  asJsonMap(await h.rpc('test.inspect'))['context'] as String;
              expect(otherPrompt, contains(shared));
              expect(otherPrompt, isNot(contains(memoryDraft)));
              await h.shot(t, '03-report-as-learning-material');
              final readingInput = key('$learning-followup-input');
              await h.rpc('settings.update', {'memoryEnabled': false});
              await h.wait(t, () => t.widget<TextField>(readingInput).enabled == false);
              expect(find.textContaining('记忆已停用'), findsOneWidget);
              await h.rpc('settings.update', {'memoryEnabled': true});
              await h.wait(t, () => t.widget<TextField>(readingInput).enabled == true);
              expect(find.text('我会先举例说明。'), findsOneWidget);
              await h.tap(t, key('desktop-module-nav-$research'));
              await h.tap(t, key('$research-followup-open'));
              await h.wait(
                t,
                () => find.text(firstAnswer).evaluate().isNotEmpty,
              );
              await h.rpc('test.useRuntime', {
                'moduleId': research,
                'variant': 'new',
              });
              await h.rpc('test.useRuntime', {
                'moduleId': research,
                'variant': 'invalid',
              });
              await h.tap(t, key('desktop-module-nav-manage'));
              await h.wait(
                t,
                () => find.textContaining('更新未生效').evaluate().isNotEmpty,
              );
              await manage('workbench', '停用');
              await manage('butterfly', '停用');
              await h.tap(t, find.byTooltip('关闭（Esc）'));
              expect(key('desktop-module-nav-workbench'), findsNothing);
              expect(key('desktop-module-nav-butterfly'), findsNothing);
              await ask('另一份资料也这么说吗？', nextAnswer, withTool: true);
              final replay =
                  asJsonMap(await h.rpc('test.inspect'))['context'] as String;
              expect(replay, contains('historical_tool_result'));
              expect(replay, contains(memoryDraft));
              await h.tap(t, find.text('工具记录 · research_read_evidence').first);
              expect(find.text('原始工具记录'), findsOneWidget);
              await h.tap(t, find.text('关闭'));
              final history = asJsonMap(
                await h.rpc('modules.conversation.open', {
                  'moduleId': research,
                  'resourceId': reportId,
                }),
              );
              expect((history['messages'] as List).length, 4);
              await h.shot(t, '01-research-followup');
              await h.tap(t, key('desktop-module-nav-manage'));
              await manage('memory', '停用');
            } else {
              // This harness supplies a fresh preferences store per launch; restore the saved navigation preference explicitly.
              await h.agent.preferences.rememberModule(research);
              await t.pumpWidget(
                RepaintBoundary(
                  key: h.capture,
                  child: DreamFlutterApp(controller: h.agent),
                ),
              );
              await t.runAsync(h.agent.init);
              await h.wait(
                t,
                () =>
                    h.agent.desktopPlugins.loaded &&
                    h.agent.desktopModuleId == research,
              );
              await h.tap(t, key('$research-followup-open'));
              await h.wait(
                t,
                () => find.text(nextAnswer).evaluate().isNotEmpty,
              );
              expect(find.text(firstAnswer), findsOneWidget);
              expect(h.agent.desktopPlugins.active('memory'), isFalse);
              await h.tap(t, key('desktop-module-nav-$learning'));
              await h.tap(
                t,
                key('desktop-module-destination-$learning-records'),
              );
              await h.tap(t, key('learning-sidebar-record-$readingId'));
              await h.tap(t, key('learning-source-$readingId'));
              expect(find.text('并联元件可以分担负载。'), findsOneWidget);
              await h.tap(t, key('$learning-followup-open'));
              await h.wait(
                t,
                () => find.textContaining('记忆已停用').evaluate().isNotEmpty,
              );
              expect(
                t.widget<TextField>(key('$learning-followup-input')).enabled,
                isFalse,
              );
              await h.shot(t, '02-reading-memory-paused');
              await h.tap(t, key('desktop-module-nav-manage'));
              await manage(learning, '停用');
              await manage(research, '停用');
              await h.tap(t, find.byTooltip('关闭（Esc）'));
              expect(h.agent.hasAvailableModule, isFalse);
              expect(key('plugin-workbench'), findsOneWidget);
              await manage('workbench', '启用');
              await h.tap(t, find.byTooltip('关闭（Esc）'));
              await h.wait(t, () => h.agent.isReady);
              expect(key('desktop-module-nav-workbench'), findsOneWidget);
            }
          } finally {
            await h.close(t);
          }
        }
      } finally {
        if (root.existsSync()) root.deleteSync(recursive: true);
      }
    },
    timeout: const Timeout(Duration(minutes: 5)),
  );
}
