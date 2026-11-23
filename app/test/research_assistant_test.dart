import 'dart:convert';
import 'dart:io';

import 'package:dreamflutter/state/research_assistant.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/agent_scope.dart';
import 'package:dreamflutter/ui/research_assistant_page.dart';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:pi_rpc/pi_rpc.dart' show CoreException, Json;

import 'fake_backend.dart';
import 't87_fixture.dart';

const _document =
    '【PDF 第 1 页】\r\n开头的测量说明 🦋\r\n【PDF 第 2 页】\r\n阀门未发现泄漏。\r\n重复的说明。';
const _quote = '阀门未发现泄漏。';
const _pdf = {
  'id': 'pdf',
  'name': '阀门试验 with 非常长的资料文件名字.pdf',
  'sha256': 'sample-hash',
  'lineCount': 5,
};
const _other = {
  'id': 'other',
  'name': '第二次试验.md',
  'sha256': 'other-hash',
  'lineCount': 3,
};

Json _citation() => {
  'sourceId': _pdf['id'],
  'sourceName': _pdf['name'],
  'sha256': _pdf['sha256'],
  'quote': _quote,
  'startOffset': _document.indexOf(_quote),
  'endOffset': _document.indexOf(_quote) + _quote.length,
  'startLine': 4,
  'endLine': 4,
};

Finder _key(String value) => find.byKey(ValueKey(value));

void main() {
  test(
    'imports extracted documents atomically with their original filenames',
    () async {
      final folder = Directory.systemTemp.createTempSync('df-research-import-');
      addTearDown(() => folder.deleteSync(recursive: true));
      final backend = FakeBackend();
      addTearDown(backend.dispose);
      final research = ResearchAssistant(backend);
      final files = [
        File(p.join(folder.path, '目录.txt'))..writeAsStringSync('试验日志'),
        File(p.join(folder.path, '测量.docx'))..writeAsBytesSync([1, 2, 3]),
        File(p.join(folder.path, '试验.pdf'))..writeAsBytesSync([4, 5, 6]),
      ].map((file) => XFile(file.path)).toList();
      var rejectPdf = true;
      backend.handlers['modules.extractResearchFile'] = (params) {
        final name = params['name'];
        expect(params['id'], 'research-dossier');
        if (name == '测量.docx') {
          expect(base64Decode(params['base64'] as String), [1, 2, 3]);
          return {'text': '测量结果'};
        }
        expect(name, '试验.pdf');
        expect(base64Decode(params['base64'] as String), [4, 5, 6]);
        if (rejectPdf) {
          throw CoreException('extraction_failed', '扫描 PDF 没有可读正文');
        }
        return {'text': _document};
      };
      backend.handlers['modules.action'] = (_) => {
        'sources': [],
        'reports': [],
        'running': false,
      };

      await expectLater(
        research.importFiles(files),
        throwsA(
          isA<FormatException>().having(
            (error) => error.message,
            'message',
            '「试验.pdf」扫描 PDF 没有可读正文',
          ),
        ),
      );
      expect(
        backend.calls.where((call) => call.method == 'modules.action'),
        isEmpty,
      );
      rejectPdf = false;
      await research.importFiles(files);
      expect(
        backend.calls
            .where((call) => call.method == 'modules.action')
            .single
            .params['files'],
        [
          {'name': '目录.txt', 'text': '试验日志'},
          {'name': '测量.docx', 'text': '测量结果'},
          {'name': '试验.pdf', 'text': _document},
        ],
      );
    },
  );

  test('checks a quote by source, checksum and exact UTF-16 offset', () {
    final citation = ResearchCitation.fromJson(_citation());
    final source = ResearchSource.fromJson(_pdf);
    expect(citation.passage(source, _document), (
      text: _quote,
      page: 'PDF 第 2 页',
    ));
    expect(
      () =>
          citation.passage(source, _document.replaceFirst(_quote, '阀门出现少量泄漏。')),
      throwsFormatException,
    );
    final invalid = ResearchCitation.fromJson({
      ..._citation(),
      'sha256': 'wrong',
    });
    expect(() => invalid.passage(source, _document), throwsFormatException);
  });

  testWidgets('retries a citation read at small size in the dark theme', (
    tester,
  ) async {
    final fixture = (await tester.runAsync(T87Fixture.create))!;
    await tester.binding.setSurfaceSize(const Size(600, 520));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    addTearDown(() => tester.runAsync(fixture.dispose));
    fixture.backend.handlers['modules.state'] = (_) => {
      'sources': [_pdf, _other],
      'reports': [
        {
          'id': 'report',
          'question': '前两次高温试验是否有泄漏？',
          'createdAt': 1,
          'mode': 'local',
          'sources': [_pdf, _other],
          'findings': [
            {
              'title': '第一次测量',
              'text': _quote,
              'citations': [_citation()],
            },
          ],
          'limitations': ['此报告只覆盖已导入资料。'],
        },
      ],
      'running': false,
    };
    var allowRead = false;
    fixture.backend.handlers['modules.action'] = (params) {
      expect(params, {
        'id': 'research-dossier',
        'action': 'source',
        'reportId': 'report',
        'sourceId': 'pdf',
      });
      if (!allowRead) throw CoreException('source_unavailable', '原文暂时不可用');
      return {..._pdf, 'text': _document};
    };
    await tester.pumpWidget(
      AgentScope(
        controller: fixture.agent,
        child: MaterialApp(
          theme: buildTheme(Brightness.dark),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context)
                .copyWith(textScaler: const TextScaler.linear(1.5)),
            child: child!,
          ),
          home: const Scaffold(body: ResearchAssistantPage()),
        ),
      ),
    );
    await tester.pumpAndSettle();
    await tester.ensureVisible(_key('research-citation-0-0'));
    await tester.tap(_key('research-citation-0-0'));
    await tester.pumpAndSettle();
    expect(find.text('原文暂时不可用'), findsOneWidget);
    allowRead = true;
    await tester.tap(find.text('重试'));
    await tester.pumpAndSettle();
    expect(
      tester.widget<SelectableText>(_key('research-source-text')).data,
      _quote,
    );
    expect(find.text('PDF 第 2 页'), findsOneWidget);
    expect(find.text('第 4 行'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox());
  });
}
