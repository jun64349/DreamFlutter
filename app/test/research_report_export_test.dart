import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';
import 'package:dreamflutter/state/research_assistant.dart';
import 'package:dreamflutter/state/research_report_export.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as path;
import 'package:pi_rpc/pi_rpc.dart';

import 'fake_backend.dart';

const _pdfText = '【PDF 第 3 页】\r\n档案 <内容>\r\n【PDF 第 4 页】\r\n🧪 现场延迟 42 ms。\r\n保留当时上下文。';
const _noteText = '台架延迟 26 ms。\n<img src="https://fixture.invalid/extra">';
const _pdfQuote = '现场延迟 42 ms。';
const _noteQuote = '台架延迟 26 ms。';

Json _source(String id, String name, String text) => {
  'id': id,
  'name': name,
  'lineCount': text.split(RegExp(r'\r\n|\r|\n')).length,
  'sha256': sha256.convert(utf8.encode(text)).toString(),
};

Json _citation(Json source, String original, String quote, int line) {
  final offset = original.indexOf(quote);
  return {
    'sourceId': source['id'],
    'sourceName': source['name'],
    'sha256': source['sha256'],
    'quote': quote,
    'startLine': line,
    'endLine': line,
    'startOffset': offset,
    'endOffset': offset + quote.length,
  };
}

final _pdf = _source('pdf', '现场<A>.pdf', _pdfText);
final _note = _source('note', '台架 & 方法.md', _noteText);
final _report = ResearchReport.fromJson({
  'id': 'historical-report',
  'question': '比较 <script> 与原文。',
  'createdAt': 123456789,
  'mode': 'local',
  'sources': [_pdf, _note],
  'findings': [
    {
      'title': '共用 <延迟> 指标',
      'text': '记录了 42 与 26 ms。',
      'citations': [
        _citation(_pdf, _pdfText, _pdfQuote, 4),
        _citation(_note, _noteText, _noteQuote, 1),
      ],
    },
  ],
  'limitations': ['核对测量条件 & 原始样本。'],
});

void main() {
  test('HTML preserves original source positions, PDF page, and escaped text', () {
    final html = researchReportHtml(_report, {
      'pdf': (source: ResearchSource.fromJson(_pdf), text: _pdfText),
      'note': (source: ResearchSource.fromJson(_note), text: _noteText),
    });
    expect(html, startsWith('<!doctype html>'));
    expect(html, contains('<h1>比较 &lt;script&gt; 与原文。</h1>'));
    expect(html, contains('<h2>共用 &lt;延迟&gt; 指标</h2>'));
    expect(html, contains('<a href="#quote-1">现场&lt;A&gt;.pdf · 第 4 行 · PDF 第 4 页</a>'));
    expect(html, contains('<a href="#quote-2">台架 &amp; 方法.md · 第 1 行</a>'));
    expect(html, contains('🧪 <span id="quote-1" class="location"></span><mark>$_pdfQuote</mark>'));
    expect(html, contains('保留当时上下文。'));
    expect(html, contains('SHA-256 <code>${_pdf['sha256']}</code>'));
    expect(html, contains('&lt;img '));
    expect(html, isNot(contains('<img ')));
    expect(html, isNot(contains('<script>')));
    expect(html, isNot(contains('href="https:')));
  });

  test('export reads the report snapshot on each save and rejects altered data before writing', () async {
    final directory = await Directory.systemTemp.createTemp('research-export-');
    final backend = FakeBackend();
    addTearDown(() async {
      await backend.dispose();
      await directory.delete(recursive: true);
    });
    var reads = 0;
    var changed = false;
    backend.handlers['modules.action'] = (params) {
      expect(params['action'], 'source');
      expect(params['reportId'], 'historical-report');
      reads++;
      return params['sourceId'] == 'pdf'
          ? {..._pdf, 'text': changed ? '$_pdfText后加内容' : _pdfText}
          : {..._note, 'text': _noteText};
    };
    final assistant = ResearchAssistant(backend);
    final first = File(path.join(directory.path, '第一次.html'));
    final second = File(path.join(directory.path, '第二次.html'));
    await saveResearchReport(assistant, _report, first.path);
    await saveResearchReport(assistant, _report, second.path);
    final original = await first.readAsString();
    expect(await second.readAsString(), original);
    expect(reads, 4);
    changed = true;
    await expectLater(saveResearchReport(assistant, _report, first.path), throwsFormatException);
    expect(await first.readAsString(), original);
  });
}
