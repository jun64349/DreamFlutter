import 'dart:io';

import 'package:dreamflutter/state/agent_controller.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;

import 'support/t91_harness.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'Download an experiment module, compare samples and keep its history beside research',
    (tester) async {
      final root = Directory.systemTemp.createTempSync('df-preview-modules-');
      final repo = Directory.current.parent;
      final feed = p.join(root.path, 'DreamFlutter-module-feed');
      Finder key(String id) => find.byKey(ValueKey(id));
      Future<void> writeFeed(String version) async {
        final job = await Process.run('node', [
          p.join(repo.path, 'scripts', 'package-curated-modules.mjs'),
          version,
          feed,
        ]);
        expect(job.exitCode, 0, reason: '${job.stderr} ${job.stdout}');
      }

      try {
        for (var session = 0; session < 2; session++) {
          final h = (await tester.runAsync(
            () => T91Harness.start(persistentRoot: root.path),
          ))!;
          Future<void> manage(String id, String button) async {
            h.agent.openSettings('插件');
            await h.tap(
              tester,
              find.descendant(
                of: key('plugin-$id'),
                matching: find.text(button),
              ),
            );
          }

          Future<void> openModule(String id) async {
            h.agent.showSection(AppSection.chat);
            await h.tap(tester, key('desktop-module-nav-$id'));
            await h.wait(
              tester,
              () => key('desktop-module-view-$id').evaluate().isNotEmpty,
            );
          }

          try {
            await h.mount(tester);
            await h.wait(tester, () => h.agent.desktopPlugins.loaded);
            if (session == 0) {
              await tester.runAsync(() => writeFeed('1.6.0'));
              await h.rpc('plugins.sync', {'directory': feed});
              await manage('research-dossier', '安装');
              await manage('experiment-compare', '下载并安装');
              await openModule('experiment-compare');
              for (final field in {
                'title': '首字耗时对照',
                'baseline': '90, 110',
                'candidate': '65, 85',
              }.entries) {
                await tester.ensureVisible(key('experiment-${field.key}'));
                await tester.enterText(
                  key('experiment-${field.key}'),
                  field.value,
                );
              }
              await h.tap(tester, key('experiment-compare-submit'));
              await h.wait(
                tester,
                () => find.text('首字耗时对照').evaluate().isNotEmpty,
              );
              await h.tap(tester, find.text('首字耗时对照'));
              expect(find.text('相对变化 -25%'), findsOneWidget);
              await h.shot(tester, 'preview-experiment-comparison');
              await manage('research-dossier', '停用');
              expect(
                (await h.rpc('modules.state', {'id': 'experiment-compare'})
                    as Map)['records'],
                hasLength(1),
              );
              await tester.runAsync(() => writeFeed('1.6.1'));
              await h.rpc('plugins.sync', {'directory': feed});
              await h.agent.desktopPlugins.refresh();
              await manage('experiment-compare', '下载更新');
            } else {
              await openModule('experiment-compare');
              await h.wait(
                tester,
                () => find.text('首字耗时对照').evaluate().isNotEmpty,
              );
              expect(find.text('恢复耗时（分钟）'), findsOneWidget);
              expect(find.text('均值改善 · 100 → 75 毫秒'), findsOneWidget);
              await manage('research-dossier', '启用');
              await manage('experiment-compare', '停用');
              await openModule('research-dossier');
              expect(
                await h.rpc('modules.state', {'id': 'research-dossier'}),
                isA<Map>(),
              );
            }
          } finally {
            await h.close(tester);
          }
        }
      } finally {
        if (root.existsSync()) root.deleteSync(recursive: true);
      }
    },
    timeout: const Timeout(Duration(minutes: 5)),
  );
}
