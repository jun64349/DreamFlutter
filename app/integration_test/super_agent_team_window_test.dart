import 'dart:convert';
import 'dart:io';

import 'package:dreamflutter/ui/overlay_panel.dart';
// ignore: depend_on_referenced_packages
import 'package:file_selector_platform_interface/file_selector_platform_interface.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;

import 'support/t91_harness.dart';

Finder keyed(String id) => find.byKey(ValueKey(id));

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'install team, dispatch, follow a live worker and read its source',
    (tester) async {
      const id = 'super-agent-team';
      final root = Directory.systemTemp.createTempSync('df-team-window-');
      final source = File(p.join(root.path, 'input.txt'));
      final marker = 'DFTEAM-${DateTime.now().microsecondsSinceEpoch}';
      source.writeAsStringSync('本次核验的原文编号是 $marker。');
      final model = await Process.start('node', [
        'integration_test/support/team_window_model.mjs',
      ]);
      final port = jsonDecode(
        await model.stdout
            .transform(utf8.decoder)
            .transform(const LineSplitter())
            .first,
      )['port'];
      final h = (await tester.runAsync(
        () => T91Harness.start(persistentRoot: root.path),
      ))!;
      Future<Map> state() async =>
          (await h.rpc('modules.state', {'id': id})) as Map;
      Future<void> send(String text) async {
        await h.tap(tester, keyed('team-chat-input'));
        await tester.enterText(keyed('team-chat-input'), text);
        await tester.pump();
        expect(
          tester.widget<TextField>(keyed('team-chat-input')).controller!.text,
          text,
        );
        await h.tap(tester, keyed('team-chat-send'));
      }

      Future<Map> awaitState(bool Function(Map) done) async {
        final until = DateTime.now().add(const Duration(seconds: 40));
        while (DateTime.now().isBefore(until)) {
          final value = await state();
          if (done(value)) return value;
          await h.tick(tester);
        }
        throw StateError('团队状态等待超时：${(await state())['tasks']}');
      }

      try {
        await h.mount(tester);
        final channel = (await h.rpc('gateway.saveChannel', {
          'name': 'team-window-local',
          'api': 'openai-completions',
          'baseUrl': 'http://127.0.0.1:$port/v1',
          'keys': [
            {'secret': 'local-test-only'},
          ],
          'models': [
            {
              'id': 'team-window',
              'input': ['text', 'image'],
            },
          ],
        })) as Map;
        await h.rpc('settings.update', {
          'defaultModel': "df-${channel['id']}/team-window",
          'memoryEnabled': true,
        });
        await h.tap(tester, keyed('desktop-module-nav-manage'));
        await h.tap(
          tester,
          find.descendant(of: keyed('plugin-$id'), matching: find.text('安装')),
        );
        await h.wait(tester, () => h.agent.desktopPlugins.active(id));
        await h.tap(tester, find.byType(OverlayCloseButton));
        await h.tap(tester, keyed('desktop-module-nav-$id'));
        await h.wait(
          tester,
          () => keyed('team-chat-input').evaluate().isNotEmpty,
        );
        await h.shot(tester, '00-team-home');
        final picker = FileSelectorPlatform.instance;
        FileSelectorPlatform.instance = _SourcePicker(source.path);
        try {
          await h.tap(tester, keyed('team-chat-add-source'));
        } finally {
          FileSelectorPlatform.instance = picker;
        }
        await awaitState((s) => (s['sources'] as List).isNotEmpty);
        await send('请派两位执行者，一位摘录，一位核查，各交一份报告。');
        final live = await awaitState(
          (s) =>
              (s['tasks'] as List).length == 2 &&
              (s['tasks'] as List).every((row) => row['status'] == 'running') &&
              (s['messages'] as List).any(
                (row) => row['role'] == 'worker' && row['text'].contains('核查中'),
              ),
        );
        final review =
            (live['tasks'] as List).firstWhere(
                  (row) => row['title'] == '核查',
                )['id']
                as String;
        await h.tap(tester, keyed('desktop-module-destination-$id-graph'));
        expect(keyed('team-chat-dock-right'), findsOneWidget);
        expect(keyed('team-graph-node-router'), findsOneWidget);
        for (final record in (live['messages'] as List).where(
          (m) => m['role'] == 'worker',
        )) {
          expect(keyed('team-chat-message-${record['id']}'), findsNothing);
        }
        await h.shot(tester, '01-team-overview');
        // The user can ask again while both workers run. Keep the local reply
        // open until the window shows the real wait and the short bubble's edge.
        await awaitState(
          (s) => (s['messages'] as List).any(
            (m) => m['role'] == 'router' && m['state'] == 'completed',
          ),
        );
        await h.wait(
          tester,
          () => keyed('team-chat-send').evaluate().isNotEmpty,
        );
        await send('再试试');
        await h.wait(
          tester,
          () => find.text('等模型回应…').hitTestable().evaluate().isNotEmpty,
        );
        final shortMessage = find.text('再试试', findRichText: true).hitTestable();
        expect(shortMessage, findsOneWidget);
        final chatBounds = tester.getRect(keyed('team-chat-log'));
        final rightGap = chatBounds.right - tester.getRect(shortMessage).right;
        expect(rightGap, inInclusiveRange(0, 64));
        await h.shot(tester, '01-team-short-message');
        model.stdin.writeln('release-status');
        await model.stdin.flush();
        final rechecked = await awaitState(
          (s) => (s['messages'] as List).any(
            (m) => m['role'] == 'router' && m['text'] == '两项任务仍在执行。',
          ),
        );
        expect((rechecked['tasks'] as List).length, 2);
        await h.tap(tester, keyed('team-graph-node-$review'));
        await h.wait(
          tester,
          () => keyed('team-graph-close-inspector').evaluate().isNotEmpty,
        );
        await h.shot(tester, '01-team-live');
        await h.tap(tester, keyed('team-graph-ask-router'));
        final input = tester.widget<TextField>(keyed('team-chat-input'));
        expect(input.controller!.text, contains('核查'));
        const edited = '请告诉我核查执行者刚刚的原话。';
        await send(edited);
        final withAnswer = await awaitState(
          (s) => (s['messages'] as List).any(
            (row) =>
                row['role'] == 'router' && row['text'].contains('核查执行者刚刚说'),
          ),
        );
        expect(
          (withAnswer['messages'] as List)
              .where((m) => m['role'] == 'user')
              .last['text'],
          edited,
        );
        await h.wait(
          tester,
          () => find
              .textContaining('核查执行者刚刚说', findRichText: true)
              .evaluate()
              .isNotEmpty,
        );
        await h.tap(tester, keyed('team-graph-close-inspector'));
        expect(keyed('team-graph-close-inspector'), findsNothing);
        await h.shot(tester, '02-team-conversation');
        final quoteId = (live['messages'] as List).firstWhere(
          (row) =>
              row['role'] == 'worker' &&
              row['taskId'] == review &&
              (row['text'] as String).contains('核查中：正在复核原文。'),
        )['id'];
        final quotation = keyed('team-chat-original-$quoteId');
        await h.wait(
          tester,
          () => quotation.hitTestable().evaluate().isNotEmpty,
        );
        await tester.tap(quotation);
        await h.settle(tester);
        expect(
          tester.widget<SelectableText>(keyed('team-chat-record-body')).data,
          contains('核查中：正在复核原文。'),
        );
        await h.shot(tester, '02-team-worker-quote');
        await tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await h.settle(tester);
        model.stdin.writeln('finish');
        await model.stdin.flush();
        final finished = await awaitState(
          (s) =>
              (s['artifacts'] as List).length == 2 &&
              (s['tasks'] as List).every((row) => row['status'] == 'completed'),
        );
        final report = (finished['artifacts'] as List).firstWhere(
          (row) => row['taskId'] == review,
        );
        final sourceId = (finished['sources'] as List).single['id'];
        expect(report['consumes'], contains(sourceId));
        await h.tap(tester, keyed('desktop-module-destination-$id-graph'));
        await h.tap(tester, keyed('team-sidebar-artifact-${report['id']}'));
        await h.tap(tester, keyed('team-graph-artifact-${report['id']}'));
        await h.wait(
          tester,
          () => find
              .textContaining(marker, findRichText: true)
              .evaluate()
              .isNotEmpty,
        );
        await h.shot(tester, '03-team-artifact');
        await h.tap(tester, keyed('team-graph-consumed-$sourceId'));
        await h.wait(
          tester,
          () => find
              .textContaining('本次核验的原文编号是', findRichText: true)
              .evaluate()
              .isNotEmpty,
        );
        await h.shot(tester, '04-team-source');
        // Escape returns from the source to the deliverable, then back to the inspector.
        await tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await h.settle(tester);
        expect(find.text('report.md'), findsWidgets);
        await tester.sendKeyEvent(LogicalKeyboardKey.escape);
        await h.settle(tester);
        await h.tap(tester, keyed('team-graph-close-inspector'));

        // A second round exercises the real delegation and publication paths.
        // Previous work stays in the isolated archive with history folded.
        await tester.binding.setSurfaceSize(const Size(1800, 980));
        await h.settle(tester);
        await send('请搭一组资料复核工位，整理实验记录并核对术语表。');
        List<Map> matching(Map value, String title) => (value['tasks'] as List)
            .cast<Map>()
            .where((task) => task['title'] == title)
            .toList();
        String? taskStatus(Map value, String title) =>
            matching(value, title).firstOrNull?['status'] as String?;
        const parentTitle = '整理实验记录';
        const childTitle = '核对样本编号';
        const failedTitle = '核对术语表';
        final branch = await awaitState(
          (s) =>
              taskStatus(s, parentTitle) == 'running' &&
              taskStatus(s, childTitle) == 'completed' &&
              taskStatus(s, failedTitle) == 'failed' &&
              (s['artifacts'] as List).any((row) => row['name'] == '编号校对.md'),
        );
        final parentId = matching(branch, parentTitle).single['id'] as String;
        final child = matching(branch, childTitle).single;
        final childId = child['id'] as String;
        final failed = matching(branch, failedTitle).single;
        final failedId = failed['id'] as String;
        final childResult = (branch['artifacts'] as List).singleWhere(
          (row) => row['name'] == '编号校对.md',
        ) as Map;
        final childResultId = childResult['id'] as String;
        expect(child['parentTaskId'], parentId);
        expect(childResult['taskId'], childId);
        expect(failed['error'], contains('术语确认.md'));
        final childFile = (await h.rpc('modules.action', {
          'id': id,
          'action': 'artifact',
          'artifactId': childResultId,
        })) as Map;
        expect(childFile['content'], contains('S-01、S-02、S-03'));

        final diagram = find.byKey(const PageStorageKey('team-graph-overview'));
        final inspector = keyed('team-inspector');
        final parentDesk = keyed('team-graph-node-$parentId');
        final childDesk = keyed('team-graph-node-$childId');
        final failedDesk = keyed('team-graph-node-$failedId');
        final childFileNode = keyed('team-graph-folio-$childResultId');
        await h.wait(
          tester,
          () => childFileNode.hitTestable().evaluate().isNotEmpty,
        );
        expect(parentDesk.hitTestable(), findsOneWidget);
        expect(failedDesk.hitTestable(), findsOneWidget);
        expect(
          tester.getRect(childDesk).top,
          greaterThan(tester.getRect(parentDesk).bottom),
        );
        expect(
          tester.getRect(childDesk).left,
          greaterThan(tester.getRect(parentDesk).left),
        );
        expect(
          tester.getRect(childFileNode).top,
          greaterThan(tester.getRect(childDesk).bottom),
        );
        expect(keyed('team-graph-node-$review'), findsNothing);
        await h.shot(tester, '10-team-three-workstations');

        void expectSeparatePanes() {
          expect(diagram, findsOneWidget);
          expect(inspector, findsOneWidget);
          expect(
            tester.getRect(diagram).overlaps(tester.getRect(inspector)),
            isFalse,
          );
        }

        await tester.binding.setSurfaceSize(const Size(2050, 980));
        await h.settle(tester);
        await h.tap(tester, keyed('team-sidebar-task-$childId'));
        expectSeparatePanes();
        expect(
          tester.getRect(diagram).right,
          lessThanOrEqualTo(tester.getRect(inspector).left),
        );
        final inspectorTitle = find.descendant(
          of: inspector,
          matching: find.text(childTitle),
        );
        expect(inspectorTitle.hitTestable(), findsWidgets);
        expect(childDesk.hitTestable(), findsOneWidget);
        await h.shot(tester, '11-team-child-wide');

        await h.tap(tester, keyed('team-sidebar-task-$failedId'));
        expectSeparatePanes();
        expect(
          find
              .descendant(of: inspector, matching: find.text(failedTitle))
              .hitTestable(),
          findsWidgets,
        );
        expect(
          find.descendant(
            of: inspector,
            matching: find.textContaining('术语确认.md', findRichText: true),
          ),
          findsWidgets,
        );
        await h.shot(tester, '12-team-failed-workstation');

        await tester.binding.setSurfaceSize(const Size(1120, 920));
        await h.settle(tester);
        expectSeparatePanes();
        expect(
          tester.getRect(diagram).bottom,
          lessThanOrEqualTo(tester.getRect(inspector).top),
        );
        await h.tap(tester, keyed('team-graph-close-inspector'));
        expect(inspector, findsNothing);
        await h.tap(tester, keyed('team-sidebar-task-$childId'));
        expectSeparatePanes();
        await h.shot(tester, '13-team-child-stacked');

        await tester.runAsync(() => h.agent.setThemeMode(ThemeMode.dark));
        await tester.binding.setSurfaceSize(const Size(720, 690));
        await h.settle(tester);
        expect(keyed('team-chat-dock-bottom'), findsOneWidget);
        expect(inspectorTitle.hitTestable(), findsWidgets);
        expect(diagram, findsNothing);
        await h.shot(tester, '14-team-child-compact');
        await h.tap(tester, keyed('team-graph-close-inspector'));
        expect(diagram, findsOneWidget);
        expect(inspector, findsNothing);
        await h.shot(tester, '15-team-return-to-plan-compact');

        await tester.runAsync(() => h.agent.setThemeMode(ThemeMode.light));
        await tester.binding.setSurfaceSize(const Size(1400, 950));
        await h.settle(tester);
        model.stdin.writeln('finish-scene');
        await model.stdin.flush();
        await awaitState(
          (s) =>
              taskStatus(s, parentTitle) == 'completed' &&
              (s['artifacts'] as List).any((row) => row['name'] == '复核说明.md'),
        );

        expect(keyed('team-chat-dock-right'), findsOneWidget);
        await h.tap(tester, keyed('team-chat-toggle-dock'));
        expect(keyed('team-chat-dock-bottom'), findsOneWidget);
        await h.shot(tester, '05-team-bottom-dock');
        await h.tap(tester, keyed('team-chat-toggle-dock'));
        expect(keyed('team-chat-dock-right'), findsOneWidget);
        await tester.runAsync(() => h.agent.setThemeMode(ThemeMode.dark));
        await h.settle(tester);
        await h.shot(tester, '06-team-dark-wide');
        await tester.binding.setSurfaceSize(const Size(720, 760));
        await h.settle(tester);
        expect(keyed('team-chat-dock-bottom'), findsOneWidget);
        await h.shot(tester, '07-team-dark-compact');

        // Reproduce the Windows plugin's BMP-file response without replacing
        // the user's clipboard. Run the normal keyboard, upload and DSH path.
        final bitmap = File(p.join(root.path, 'clipboard.bmp'))
          ..writeAsBytesSync(
            base64Decode(
              'Qk0+AAAAAAAAADYAAAAoAAAAAgAAAAEAAAABACAAAAAAAAgAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AP8AAAA=',
            ),
          );
        const clipboard = MethodChannel('pasteboard');
        final messenger = tester.binding.defaultBinaryMessenger;
        messenger.setMockMethodCallHandler(clipboard, (call) async {
          if (call.method == 'files') return <String>[];
          if (call.method == 'image') return bitmap.path;
          throw MissingPluginException(call.method);
        });
        try {
          Future<List<String>> pasteAndWait(int count) async {
            await h.tap(tester, keyed('team-chat-input'));
            await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
            try {
              await tester.sendKeyEvent(LogicalKeyboardKey.keyV);
            } finally {
              await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
            }
            final pasted = await awaitState(
              (s) =>
                  (s['sources'] as List)
                      .where((row) => row['kind'] == 'image')
                      .length ==
                  count,
            );
            final images = (pasted['sources'] as List).where(
              (row) => row['kind'] == 'image',
            );
            expect(
              images.every(
                (row) =>
                    row['name'] == '粘贴的图片.png' &&
                    row['mimeType'] == 'image/png',
              ),
              isTrue,
            );
            return [for (final row in images) row['id'] as String];
          }

          final firstId = (await pasteAndWait(1)).single;
          // Use a distinct screenshot generated during this test for the second identically named image.
          File(p.join(h.shots.path, '01-team-overview.png'))
              .copySync(bitmap.path);
          final secondId = (await pasteAndWait(2))
              .singleWhere((id) => id != firstId);
          await send('请核验这张剪贴板截图。');
          await awaitState(
            (s) => (s['messages'] as List).any(
              (row) => row['role'] == 'router' && row['text'] == '已收到可解码的截图。',
            ),
          );
          await tester.binding.setSurfaceSize(const Size(1400, 950));
          await tester.runAsync(() => h.agent.setThemeMode(ThemeMode.light));
          await h.settle(tester);
          await h.tap(tester, keyed('team-sidebar-source-$firstId'));
          await h.wait(
            tester,
            () => keyed('team-graph-image-$firstId').evaluate().isNotEmpty,
          );
          await h.tap(tester, keyed('team-sidebar-source-$secondId'));
          final preview = keyed('team-graph-image-$secondId');
          final zoom = find.descendant(
            of: preview,
            matching: find.byType(InkWell),
          );
          await h.wait(tester, () => zoom.hitTestable().evaluate().isNotEmpty);
          await h.shot(tester, '08-same-name-image-preview');
          await h.tap(tester, zoom);
          expect(find.byType(InteractiveViewer), findsOneWidget);
          await h.shot(tester, '09-image-enlarged');
          await tester.sendKeyEvent(LogicalKeyboardKey.escape);
          await h.settle(tester);
          await h.tap(tester, keyed('team-graph-close-inspector'));
          await h.tap(tester, keyed('team-chat-source-$secondId'));
          await h.wait(
            tester,
            () => find
                .descendant(
                  of: keyed('team-chat-record-image'),
                  matching: find.byType(InkWell),
                )
                .evaluate()
                .isNotEmpty,
          );
        } finally {
          messenger.setMockMethodCallHandler(clipboard, null);
        }
      } finally {
        model.stdin.writeln('finish');
        await model.stdin.close();
        await model.exitCode.timeout(
          const Duration(seconds: 8),
          onTimeout: () {
            model.kill();
            return -1;
          },
        );
        await h.close(tester);
        await tester.binding.setSurfaceSize(null);
        root.deleteSync(recursive: true);
      }
    },
    skip: !Platform.isWindows,
    timeout: const Timeout(Duration(minutes: 5)),
  );
}

class _SourcePicker extends FileSelectorPlatform {
  _SourcePicker(this.path);
  final String path;
  @override
  Future<List<XFile>> openFiles({
    List<XTypeGroup>? acceptedTypeGroups,
    String? initialDirectory,
    String? confirmButtonText,
  }) async => [XFile(path)];
}
