import 'dart:io';

import 'package:dreamflutter/state/agent_controller.dart' show AppSection;
import 'package:dreamflutter/state/backend.dart' show asJsonMap;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;

import 'support/t91_harness.dart';

const module = 'learning-assistant';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('imports a UTF-8 Markdown file through the Windows picker',
    (tester) async {
      final root = Directory.systemTemp.createTempSync('df-window-v14-import-');
      try {
        const name = '风洞实验 甲稿';
        const markdown = '# 验证资料 🦋\n\n- 第一组：稳定来流\n- 第二组：阵风\n';
        final source = File(p.join(root.path, '$name.md'))..writeAsStringSync(markdown);
        final harness = (await tester.runAsync(
          () => T91Harness.start(persistentRoot: root.path),
        ))!;
        try {
          await harness.mount(tester);
          harness.agent.openSettings('插件');
          await harness.tap(tester, find.descendant(
            of: find.byKey(const ValueKey('plugin-$module')),
            matching: find.text('安装'),
          ));
          await harness.wait(tester, () => harness.agent.desktopPlugins.active(module));
          harness.agent.showSection(AppSection.chat);
          await harness.tap(tester, find.byKey(const ValueKey('desktop-module-nav-$module')));

          final importButton = find.byKey(const ValueKey('learning-import'));
          await harness.wait(tester, () => importButton.evaluate().isNotEmpty);
          await _chooseFile(tester, source, () => harness.tap(tester, importButton));
          String field(String key) => tester.widget<TextField>(find.byKey(ValueKey(key))).controller!.text;
          await harness.wait(tester, () => field('learning-title') == name);
          expect(field('learning-material'), markdown);

          await harness.tap(tester, find.byKey(const ValueKey('learning-add')));
          await harness.wait(tester, () =>
            find.byKey(const ValueKey('learning-explain')).evaluate().isNotEmpty);
          source.deleteSync();

          final state = asJsonMap(await harness.rpc('modules.state', {'id': module}));
          final row = asJsonMap((state['records'] as List).single);
          final reply = asJsonMap(await harness.rpc('modules.action', {
            'id': module, 'action': 'get', 'recordId': row['id'],
          }));
          final record = asJsonMap(reply['record']);
          expect(record['title'], name);
          expect(record['content'], markdown);
          expect(record['status'], 'material');
          expect(record.values, isNot(contains(source.path)));
        } finally {
          await harness.close(tester);
        }
      } finally {
        root.deleteSync(recursive: true);
      }
    },
    skip: !Platform.isWindows,
    timeout: const Timeout(Duration(minutes: 2)),
  );
}

Future<void> _chooseFile(WidgetTester tester, File source, Future<void> Function() open) async {
  final powershell = p.join(Platform.environment['SystemRoot'] ?? r'C:\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  final script = p.absolute('integration_test', 'support', 'v14_select_file.ps1');
  final helper = (await tester.runAsync(() => Process.start(powershell, [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned',
    '-File', script, '-RunnerProcessId', '$pid', '-FilePath', source.path,
  ])))!;
  final stdout = StringBuffer();
  final stderr = StringBuffer();
  try {
    await tester.runAsync(() async {
      helper.stdout.transform(systemEncoding.decoder).listen(stdout.write);
      helper.stderr.transform(systemEncoding.decoder).listen(stderr.write);
    });
    await open();
    final code = await tester.runAsync(() => helper.exitCode.timeout(const Duration(seconds: 25)));
    expect(code, 0, reason: 'Windows picker automation: $stdout$stderr');
  } finally {
    helper.kill();
  }
}
