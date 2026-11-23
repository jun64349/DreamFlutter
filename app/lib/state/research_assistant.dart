import 'dart:convert';
import 'dart:typed_data';

import 'package:file_selector/file_selector.dart';
import 'package:path/path.dart' as path;
import 'package:pi_rpc/pi_rpc.dart';

import 'backend.dart';
import 'desktop_plugins.dart';

const researchSourceLimit = 60000;
const researchQuestionLimit = 300;
const researchMinimumSources = 2;
const researchMaximumSources = 12;
const _researchDocumentByteLimit = 8 * 1024 * 1024;
const researchFileExtensions = ['txt', 'md', 'pdf', 'docx'];

typedef ResearchSourceExcerpt = ({String text, String? page});
typedef ResearchSourceSnapshot = ({ResearchSource source, String text});

final _pdfPageMarker = RegExp(r'^【PDF 第 (\d+) 页】\r?$', multiLine: true);

class ResearchSource {
  ResearchSource.fromJson(Json row)
    : id = row['id'] as String,
      name = row['name'] as String,
      sha256 = row['sha256'] as String,
      lineCount = row['lineCount'] as int;

  final String id, name, sha256;
  final int lineCount;
}

class ResearchCitation {
  ResearchCitation.fromJson(Json row)
    : sourceId = row['sourceId'] as String,
      sourceName = row['sourceName'] as String,
      sha256 = row['sha256'] as String,
      quote = row['quote'] as String,
      startLine = row['startLine'] as int,
      endLine = row['endLine'] as int,
      startOffset = row['startOffset'] as int,
      endOffset = row['endOffset'] as int;

  final String sourceId, sourceName, sha256, quote;
  final int startLine, endLine, startOffset, endOffset;

  String get lines =>
      startLine == endLine ? '第 $startLine 行' : '第 $startLine–$endLine 行';

  ResearchSourceExcerpt passage(ResearchSource source, String text) {
    if (source.id != sourceId ||
        source.name != sourceName ||
        source.sha256 != sha256 ||
        startOffset < 0 ||
        endOffset <= startOffset ||
        endOffset > text.length ||
        startLine < 1 ||
        endLine < startLine ||
        endLine > source.lineCount) {
      throw const FormatException('无法核对这段引用的原文');
    }
    final passage = text.substring(startOffset, endOffset);
    if (passage != quote) throw const FormatException('引用与保存的原文不一致');
    String? page;
    if (path.extension(source.name).toLowerCase() == '.pdf') {
      String? firstPage, lastPage;
      for (final marker in _pdfPageMarker.allMatches(text)) {
        if (marker.start >= endOffset) break;
        if (marker.start <= startOffset) firstPage = marker.group(1);
        lastPage = marker.group(1);
      }
      if (firstPage != null) {
        page = firstPage == lastPage
            ? 'PDF 第 $firstPage 页'
            : 'PDF 第 $firstPage–$lastPage 页';
      }
    }
    return (text: passage, page: page);
  }
}

class ResearchFinding {
  ResearchFinding.fromJson(Json row)
    : title = row['title'] as String,
      text = row['text'] as String,
      citations = (row['citations'] as List)
          .map((value) => ResearchCitation.fromJson(asJsonMap(value)))
          .toList();

  final String title, text;
  final List<ResearchCitation> citations;
}

class ResearchReport {
  ResearchReport.fromJson(Json row)
    : id = row['id'] as String,
      question = row['question'] as String,
      createdAt = DateTime.fromMillisecondsSinceEpoch(row['createdAt'] as int),
      useModel = row['mode'] == 'model',
      sources = (row['sources'] as List)
          .map((value) => ResearchSource.fromJson(asJsonMap(value)))
          .toList(),
      findings = (row['findings'] as List)
          .map((value) => ResearchFinding.fromJson(asJsonMap(value)))
          .toList(),
      limitations = (row['limitations'] as List).cast<String>();

  final String id, question;
  final DateTime createdAt;
  final bool useModel;
  final List<ResearchSource> sources;
  final List<ResearchFinding> findings;
  final List<String> limitations;
}

class ResearchOverview {
  ResearchOverview.fromJson(Json row)
    : sources = (row['sources'] as List)
          .map((value) => ResearchSource.fromJson(asJsonMap(value)))
          .toList(),
      reports = (row['reports'] as List)
          .map((value) => ResearchReport.fromJson(asJsonMap(value)))
          .toList(),
      running = row['running'] as bool;

  final List<ResearchSource> sources;
  final List<ResearchReport> reports;
  final bool running;
}

class ResearchAssistant {
  const ResearchAssistant(this.backend);
  final AgentBackend backend;

  static final id = DesktopModuleView.researchDossier.id;

  Stream<Json> get changes => backend.events.where(
    (event) => event['event'] == 'modules.changed' && event['id'] == id,
  );

  Future<Json> _call(
    String method, [
    Json params = const {},
    Duration timeout = const Duration(seconds: 60),
  ]) async =>
      asJsonMap(await backend.call(method, {'id': id, ...params}, timeout));

  Future<ResearchOverview> overview() async =>
      ResearchOverview.fromJson(await _call('modules.state'));

  Future<void> importFiles(List<XFile> files) async {
    if (files.length > researchMaximumSources) {
      throw const FormatException('每次最多导入 12 份资料，请分批选择');
    }
    await _call('modules.action', {
      'action': 'import',
      'files': [for (final file in files) await _readFile(file)],
    });
  }

  Future<void> removeSource(String sourceId) =>
      _call('modules.action', {'action': 'removeSource', 'sourceId': sourceId});

  Future<void> deleteReport(String reportId) =>
      _call('modules.action', {'action': 'deleteReport', 'reportId': reportId});

  Future<void> cancel() => _call('modules.action', {'action': 'cancel'});

  Future<ResearchOverview> summarize({
    required String question,
    required List<String> sourceIds,
    required bool useModel,
  }) async => ResearchOverview.fromJson(
    await _call('modules.research', {
      'question': question,
      'sourceIds': sourceIds,
      'useModel': useModel,
    }, const Duration(minutes: 3)),
  );

  Future<ResearchSourceExcerpt> readSource(
    String sourceId, {
    String? reportId,
    ResearchCitation? citation,
  }) async {
    final snapshot = await readSourceSnapshot(sourceId, reportId: reportId);
    return citation == null
        ? (text: snapshot.text, page: null)
        : citation.passage(snapshot.source, snapshot.text);
  }

  Future<ResearchSourceSnapshot> readSourceSnapshot(
    String sourceId, {
    String? reportId,
  }) async {
    final row = await _call('modules.action', {
      'action': 'source',
      'sourceId': sourceId,
      'reportId': ?reportId,
    });
    return (source: ResearchSource.fromJson(row), text: row['text'] as String);
  }

  Future<Json> _readFile(XFile file) async {
    final name = path.basename(file.name);
    final extension = path.extension(name).toLowerCase();
    if (extension.isEmpty ||
        !researchFileExtensions.contains(extension.substring(1))) {
      throw FormatException('「$name」的格式无法导入，请选择 .txt、.md、.pdf 或 .docx');
    }
    final isDocument = extension == '.pdf' || extension == '.docx';
    // At most three UTF-8 bytes per UTF-16 code unit, plus a possible BOM.
    final byteLimit = isDocument
        ? _researchDocumentByteLimit
        : researchSourceLimit * 3 + 3;
    final bytes = BytesBuilder(copy: false);
    await for (final chunk in file.openRead(0, byteLimit + 1)) {
      bytes.add(chunk);
    }
    if (bytes.length > byteLimit) {
      throw FormatException(
        isDocument
            ? '「$name」超过 8 MiB，请拆分文件后再导入'
            : '「$name」超过 $researchSourceLimit 字，请截取一部分再导入',
      );
    }
    final String content;
    if (isDocument) {
      try {
        final extracted = await _call('modules.extractResearchFile', {
          'name': name,
          'base64': base64Encode(bytes.takeBytes()),
        });
        content = extracted['text'] as String;
      } on CoreException catch (error) {
        throw FormatException('「$name」${error.message}');
      }
    } else {
      try {
        content = utf8.decode(bytes.takeBytes());
      } on FormatException {
        throw FormatException('「$name」无法按 UTF-8 读取，请另存为 UTF-8 后再导入');
      }
    }
    if (content.length > researchSourceLimit) {
      throw FormatException('「$name」的正文超过 $researchSourceLimit 字，请截取一部分再导入');
    }
    if (content.trim().isEmpty) {
      throw FormatException('「$name」没有正文，请选择另一份资料');
    }
    return {'name': name, 'text': content};
  }
}
