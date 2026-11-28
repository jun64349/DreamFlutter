import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'support/t91_harness.dart';

Finder _key(String name) => find.byKey(ValueKey(name));

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'Windows module settings install, save and reopen with the real core',
    (tester) async {
      const teamId = 'super-agent-team';
      const modelName = 'Faux Text';
      const budget = '24576';
      final root = Directory.systemTemp.createTempSync('df-team-settings-');
      final settings = _key('settings-nav-module:$teamId');
      final budgetField = _key('team-context-budget');
      try {
        for (var launch = 0; launch < 2; launch++) {
          final h = (await tester.runAsync(
            () => T91Harness.start(persistentRoot: root.path),
          ))!;
          try {
            await h.mount(tester);
            await h.tap(tester, _key('desktop-module-nav-manage'));
            if (launch == 0) {
              expect(settings, findsNothing);
              await h.tap(
                tester,
                find.descendant(
                  of: _key('plugin-$teamId'),
                  matching: find.text('安装'),
                ),
              );
            }
            await h.wait(tester, () => h.agent.desktopPlugins.active(teamId));
            await h.tap(tester, settings);
            await h.wait(tester, () => budgetField.evaluate().isNotEmpty);
            if (launch == 0) {
              await h.tap(tester, _key('team-model'));
              await h.tap(
                tester,
                find.widgetWithText(MenuItemButton, modelName),
              );
              await tester.ensureVisible(budgetField);
              await tester.enterText(budgetField, budget);
              await h.tap(tester, _key('team-settings-save'));
              await h.wait(
                tester,
                () => find.text('已保存').evaluate().isNotEmpty,
              );
              await h.shot(tester, '01-saved');
            } else {
              expect(find.text(modelName), findsOneWidget);
              expect(
                tester.widget<TextField>(budgetField).controller!.text,
                budget,
              );
              await h.shot(tester, '02-reopened');
            }
            final result =
                await h.rpc('modules.settings', {'id': teamId}) as Map;
            expect(result['profiles']['router'], {
              'model': 'faux/faux-text',
              'contextTokens': int.parse(budget),
            });
          } finally {
            await h.close(tester);
            await tester.binding.setSurfaceSize(null);
          }
        }
      } finally {
        root.deleteSync(recursive: true);
      }
    },
    skip: !Platform.isWindows,
    timeout: const Timeout(Duration(minutes: 4)),
  );
}
