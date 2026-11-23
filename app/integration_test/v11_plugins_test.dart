import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:pi_rpc/pi_rpc.dart' show AssistantItem;

import 'support/t91_harness.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'memory follows the restart setting in the same DSH conversation',
    (tester) async {
      final root = Directory.systemTemp.createTempSync('df-window-v11-');
      String? path;
      String? itemId;
      const note = '试验项目蓝槭编号七三六';
      try {
        for (var launch = 0; launch < 3; launch++) {
          final h = (await tester.runAsync(
            () => T91Harness.start(persistentRoot: root.path),
          ))!;
          try {
            await h.mount(tester);
            final agent = h.agent;
            await h.wait(tester, () => agent.desktopPlugins.loaded);
            expect(agent.desktopPlugins.active('memory'), launch != 1);
            if (launch == 0) {
              final saved = await h.rpc('memory.save', {
                'content': '项目名：「$note」',
                'scope': 'global',
                'pinned': true,
              }) as Map;
              itemId = (saved['item'] as Map)['id'] as String;
            } else {
              await tester.runAsync(() => agent.openSession(path!));
            }
            if (launch == 2) {
              final item = await h.rpc('memory.item', {'id': itemId}) as Map;
              expect((item['item'] as Map)['content'], contains(note));
            }
            await h.rpc('test.reply');
            await tester.runAsync(() => agent.send('第${launch + 1}轮窗口验收'));
            await h.wait(
              tester,
              () =>
                  !agent.isRunning &&
                  agent.active?.sessionPath != null &&
                  agent.transcript.items.whereType<AssistantItem>().length >=
                      launch + 1,
            );
            path ??= agent.active!.sessionPath!;
            expect(agent.active!.sessionPath, path);
            final input =
                (await h.rpc('test.inspect') as Map)['context'] as String;
            expect(input.contains(note), launch != 1);
            if (launch > 0) expect(input, contains('第1轮窗口验收'));
            if (launch < 2) {
              await h.tap(tester, find.byKey(const ValueKey('desktop-module-nav-manage')));
              final row = find.byKey(const ValueKey('plugin-memory'));
              await h.tap(
                tester,
                find.descendant(
                  of: row,
                  matching: find.text(launch == 0 ? '停用' : '启用'),
                ),
              );
              expect(
                find.textContaining(launch == 0 ? '重启梦蝶后停用' : '重启梦蝶后启用'),
                findsOneWidget,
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
    skip: !Platform.isWindows,
    timeout: const Timeout(Duration(minutes: 3)),
  );
}
