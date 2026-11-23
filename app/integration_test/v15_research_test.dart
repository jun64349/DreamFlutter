import 'dart:io';

import 'package:dreamflutter/state/backend.dart' show asJsonMap;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path/path.dart' as p;
import 'package:pi_rpc/pi_rpc.dart' show Json;

import 'support/t91_harness.dart';

const _module = 'research-dossier';
const _question = '高温循环中两次试验对阀门泄漏的结果是否一致？';

Finder _key(String value) => find.byKey(ValueKey(value));

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets(
    'Windows research imports two files and reopens exact citations',
    (tester) async {
      final root = Directory.systemTemp.createTempSync(
        'df-window-v15-research-',
      );
      final fixtureFiles = {
        '阀门试验 甲组.md':
            '# 阀门试验 🦋\r\n\r\n高温循环五十次后，阀门未发现泄漏。\r\n室温时压力为 0.6 MPa。\r\n',
        '阀门试验 乙组.txt': '阀门乙组 🧪\n\n高温循环五十次后，阀门出现少量泄漏。\n室温时压力为 0.6 MPa。\n',
      };
      final files = [
        for (final entry in fixtureFiles.entries)
          File(p.join(root.path, entry.key))..writeAsStringSync(entry.value),
      ];
      Json? savedReport;
      try {
        for (var launch = 0; launch < 2; launch++) {
          final h = (await tester.runAsync(
            () => T91Harness.start(persistentRoot: root.path),
          ))!;
          Future<Json> overview() async =>
              asJsonMap(await h.rpc('modules.state', {'id': _module}));
          final nav = _key('desktop-module-nav-$_module');
          Future<void> open() async {
            await h.tap(tester, nav);
            await h.wait(
              tester,
              () => _key('research-question').evaluate().isNotEmpty,
            );
          }

          Future<void> manage(String action) async {
            await h.tap(tester, find.byTooltip('设置'));
            await h.tap(tester, _key('settings-nav-插件'));
            await h.tap(
              tester,
              find.descendant(
                of: _key('plugin-$_module'),
                matching: find.text(action),
              ),
            );
            await h.wait(
              tester,
              () => h.agent.desktopPlugins.active(_module) == (action != '停用'),
            );
            await h.tap(tester, find.byTooltip('关闭（Esc）'));
          }

          Future<void> readCitation(
            Json report,
            int findingIndex,
            int citationIndex,
          ) async {
            final finding = asJsonMap(
              (report['findings'] as List)[findingIndex],
            );
            final citation = asJsonMap(
              (finding['citations'] as List)[citationIndex],
            );
            final original = fixtureFiles[citation['sourceName']]!;
            final start = citation['startOffset'] as int;
            final end = citation['endOffset'] as int;
            final expected = original.substring(start, end);
            expect(citation['quote'], expected);
            await h.tap(
              tester,
              _key('research-citation-$findingIndex-$citationIndex'),
            );
            await h.wait(
              tester,
              () => _key('research-source-text').evaluate().isNotEmpty,
            );
            final exactText = tester.widget<SelectableText>(
              _key('research-source-text'),
            );
            expect(exactText.data, expected);
            final first = citation['startLine'];
            final last = citation['endLine'];
            expect(
              find.text(first == last ? '第 $first 行' : '第 $first–$last 行'),
              findsOneWidget,
            );
          }

          try {
            await h.mount(tester);
            await h.wait(tester, () => h.agent.desktopPlugins.loaded);
            if (launch == 0) {
              await manage('安装');
              await open();
              await _pickFiles(
                tester,
                files,
                () => h.tap(tester, _key('research-import')),
              );
              await h.wait(
                tester,
                () => fixtureFiles.keys.every(
                  (name) => find.text(name).evaluate().isNotEmpty,
                ),
              );
              final sourceRows = (await overview())['sources'] as List;
              expect(
                sourceRows.map((value) => asJsonMap(value)['name']),
                unorderedEquals(fixtureFiles.keys),
              );
              for (final file in files) {
                file.deleteSync();
              }

              await tester.ensureVisible(_key('research-question'));
              await tester.enterText(_key('research-question'), _question);
              await tester.pump();
              await h.tap(tester, _key('research-summarize'));
              await h.wait(
                tester,
                () => _key('research-citation-0-0').evaluate().isNotEmpty,
              );
              savedReport = asJsonMap(
                ((await overview())['reports'] as List).single,
              );
              expect(savedReport['mode'], 'local');
              expect(savedReport['question'], _question);
              final findings = (savedReport['findings'] as List)
                  .map(asJsonMap)
                  .toList();
              expect(
                findings
                    .expand((row) => (row['citations'] as List).map(asJsonMap))
                    .map((row) => row['sourceName'])
                    .toSet(),
                unorderedEquals(fixtureFiles.keys),
              );
              expect((await h.rpc('test.inspect') as Map)['context'], isEmpty);
              await h.shot(tester, '01-research-report');
              await readCitation(savedReport, 0, 0);
              await h.shot(tester, '02-research-original');
              await h.tap(tester, find.text('关闭'));

              final first = asJsonMap(
                (findings.first['citations'] as List).first,
              );
              await h.tap(tester, _key('research-remove-${first['sourceId']}'));
              await h.tap(tester, find.text('移除'));
              await h.wait(
                tester,
                () =>
                    _key('research-remove-${first['sourceId']}')
                        .evaluate()
                        .isEmpty,
              );
              await readCitation(savedReport, 0, 0);
              await h.tap(tester, find.text('关闭'));
            } else {
              final id = savedReport!['id'];
              await open();
              await h.tap(tester, _key('research-history'));
              await h.tap(tester, _key('research-history-$id'));
              await h.wait(
                tester,
                () => _key('research-report-$id').evaluate().isNotEmpty,
              );
              await readCitation(savedReport, 0, 0);
              await h.tap(tester, find.text('关闭'));
              await manage('停用');
              expect(nav, findsNothing);
              await manage('启用');
              await open();
              await h.wait(
                tester,
                () => _key('research-report-$id').evaluate().isNotEmpty,
              );
              await readCitation(savedReport, 0, 0);
              await h.tap(tester, find.text('关闭'));
              expect((await h.rpc('test.inspect') as Map)['context'], isEmpty);
            }
          } finally {
            await h.close(tester);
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

Future<void> _pickFiles(
  WidgetTester tester,
  List<File> files,
  Future<void> Function() open,
) async {
  final powershell = p.join(
    Platform.environment['SystemRoot'] ?? r'C:\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  final helper = (await tester.runAsync(
    () => Process.start(powershell, [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'RemoteSigned',
      '-File',
      p.absolute('integration_test', 'support', 'v14_select_file.ps1'),
      '-RunnerProcessId',
      '$pid',
      '-FilePath',
      files.first.path,
      '-AdditionalFilePath',
      files.last.path,
    ]),
  ))!;
  final notes = StringBuffer();
  try {
    await tester.runAsync(() async {
      helper.stdout.transform(systemEncoding.decoder).listen(notes.write);
      helper.stderr.transform(systemEncoding.decoder).listen(notes.write);
    });
    await open();
    final code = await tester.runAsync(
      () => helper.exitCode.timeout(const Duration(seconds: 25)),
    );
    expect(code, 0, reason: 'Windows native multi-file picker: $notes');
  } finally {
    helper.kill();
  }
}
