import 'dart:convert';
import 'dart:io';

import 'package:crypto/crypto.dart';

import 'research_assistant.dart';

typedef _Quote = ({String anchor, ResearchCitation citation, String label});

Future<void> saveResearchReport(
  ResearchAssistant research,
  ResearchReport report,
  String path,
) async {
  final snapshots = {
    for (final source in report.sources)
      source.id: await research.readSourceSnapshot(source.id, reportId: report.id),
  };
  final html = researchReportHtml(report, snapshots);
  await File(path).writeAsString(html, flush: true);
}

String researchReportHtml(
  ResearchReport report,
  Map<String, ResearchSourceSnapshot> snapshots,
) {
  final html = StringBuffer(_head);
  final quoteNumbers = <(String, int, int), _Quote>{};
  final quotesBySource = <String, List<_Quote>>{};
  final sourceNumbers = <String, int>{};

  for (final (index, source) in report.sources.indexed) {
    final snapshot = snapshots[source.id];
    if (snapshot == null ||
        snapshot.source.id != source.id ||
        snapshot.source.name != source.name ||
        snapshot.source.sha256 != source.sha256 ||
        sha256.convert(utf8.encode(snapshot.text)).toString() != source.sha256) {
      throw const FormatException('无法核对报告所用的原文快照');
    }
    sourceNumbers[source.id] = index + 1;
  }

  final question = htmlEscape.convert(report.question);
  final date = report.createdAt.toIso8601String();
  html.write('<title>$question</title></head><body><main>'
      '<header><h1>$question</h1><p>'
      '${report.useModel ? '模型整理' : '本地整理'} · ${report.sources.length} 份资料 · '
      '<time datetime="$date">${date.substring(0, 10)}</time></p></header>');

  for (final finding in report.findings) {
    html.write('<section class="finding"><h2>${htmlEscape.convert(finding.title)}</h2>'
        '<p class="summary">${htmlEscape.convert(finding.text)}</p><ul>');
    for (final citation in finding.citations) {
      final snapshot = snapshots[citation.sourceId];
      if (snapshot == null || !sourceNumbers.containsKey(citation.sourceId)) {
        throw const FormatException('有引文缺少对应的原文快照');
      }
      final excerpt = citation.passage(snapshot.source, snapshot.text);
      final key = (citation.sourceId, citation.startOffset, citation.endOffset);
      final quote = quoteNumbers.putIfAbsent(key, () {
        final page = excerpt.page == null ? '' : ' · ${excerpt.page}';
        final quote = (
          anchor: 'quote-${quoteNumbers.length + 1}',
          citation: citation,
          label: '${citation.sourceName} · ${citation.lines}$page',
        );
        (quotesBySource[citation.sourceId] ??= []).add(quote);
        return quote;
      });
      html.write('<li><a href="#${quote.anchor}">${htmlEscape.convert(quote.label)}</a></li>');
    }
    html.write('</ul></section>');
  }

  if (report.limitations.isNotEmpty) {
    html.write('<section><h2>整理范围与限制</h2><ul>');
    for (final limitation in report.limitations) {
      html.write('<li>${htmlEscape.convert(limitation)}</li>');
    }
    html.write('</ul></section>');
  }

  html.write('<section class="sources"><h2>报告所用原文</h2><nav><ul>');
  for (final source in report.sources) {
    html.write('<li><a href="#source-${sourceNumbers[source.id]}">${htmlEscape.convert(source.name)}</a></li>');
  }
  html.write('</ul></nav>');
  for (final source in report.sources) {
    final snapshot = snapshots[source.id]!;
    html.write('<article id="source-${sourceNumbers[source.id]}"><h3>${htmlEscape.convert(source.name)}</h3>'
        '<p class="digest">SHA-256 <code>${htmlEscape.convert(source.sha256)}</code></p><pre><code>');
    _writeOriginal(html, snapshot.text, quotesBySource[source.id] ?? []);
    html.write('</code></pre></article>');
  }
  html.write('</section></main></body></html>');
  return html.toString();
}

void _writeOriginal(StringBuffer html, String text, List<_Quote> quotes) {
  final starts = <int, List<_Quote>>{};
  final stops = <int, int>{};
  for (final quote in quotes) {
    final citation = quote.citation;
    (starts[citation.startOffset] ??= []).add(quote);
    stops.update(citation.endOffset, (count) => count + 1, ifAbsent: () => 1);
  }
  final points = {0, text.length, ...starts.keys, ...stops.keys}.toList()..sort();
  var highlighted = 0;
  for (var index = 0; index < points.length - 1; index++) {
    final start = points[index];
    highlighted -= stops[start] ?? 0;
    final matching = starts[start] ?? [];
    for (final quote in matching) {
      html.write('<span id="${quote.anchor}" class="location"></span>');
    }
    highlighted += matching.length;
    final segment = htmlEscape.convert(text.substring(start, points[index + 1]));
    html.write(highlighted > 0 ? '<mark>$segment</mark>' : segment);
  }
}

const _head = '''<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
  :root { color-scheme: light; background: #f7f5f0; color: #231f1b; }
  body { margin: 0; font: 1rem/1.65 system-ui, "Microsoft YaHei", sans-serif; }
  main { max-width: 52rem; margin: auto; padding: clamp(1rem, 5vw, 3rem); overflow-wrap: anywhere; }
  header, section, .sources article { border-block-end: 1px solid #c9c1b5; padding-block-end: 1rem; }
  h1, h2, h3 { line-height: 1.3; }
  h1 { font-size: clamp(1.65rem, 5vw, 2.6rem); margin-block-start: 0; }
  a { color: #78452e; text-decoration: underline; text-underline-offset: .2em; }
  .summary, pre { white-space: pre-wrap; }
  pre { background: #fffdf8; border: 1px solid #c9c1b5; overflow-wrap: anywhere; padding: 1rem; }
  mark { background: #ffe19b; color: #231f1b; }
  .location { scroll-margin-top: 2rem; }
  .location:target + mark { outline: 2px solid #78452e; }
  .digest { font-size: .875rem; }
</style>''';
