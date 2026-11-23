import 'dart:async';

import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:pi_rpc/pi_rpc.dart' show CoreException, Json;

import '../state/agent_controller.dart' show AppSection, SessionRuntime;
import '../state/backend.dart' show asJsonMap;
import '../state/desktop_plugins.dart';
import '../state/research_assistant.dart';
import '../state/research_report_export.dart';
import '../theme.dart';
import 'agent_scope.dart';
import 'desktop_module_sidebar.dart';
import 'notes.dart';
import 'module_conversation_panel.dart';
import 'settings_layout.dart' show CardSurface;
import 'shell_widgets.dart';
import 'sidebar_nav_row.dart';

const _researchView = DesktopModuleView.researchDossier;
const _sourcesDestination = 'sources';
const _reportsDestination = 'reports';
const _reportPrefix = 'report:';

class ResearchAssistantPage extends StatefulWidget {
  const ResearchAssistantPage({super.key});

  static Widget buildSidebar(BuildContext context) {
    final destination = AgentScope.of(context).desktopModuleDestination;
    final showReports = destination == _reportsDestination ||
        (destination?.startsWith(_reportPrefix) ?? false);
    return DesktopModuleSidebar(children: [
      const DesktopModuleSidebarItem(
        destination: _sourcesDestination, icon: 'folder', label: '资料', isDefault: true,
      ),
      DesktopModuleSidebarItem(
        destination: _reportsDestination,
        icon: 'arch',
        label: '汇总记录',
        selected: showReports,
        closeDrawer: false,
      ),
      if (showReports) const _ResearchSidebarReports(),
    ]);
  }

  @override
  State<ResearchAssistantPage> createState() => _ResearchAssistantPageState();
}

class _ResearchSidebarReports extends StatefulWidget {
  const _ResearchSidebarReports();

  @override
  State<_ResearchSidebarReports> createState() => _ResearchSidebarReportsState();
}

class _ResearchSidebarReportsState extends State<_ResearchSidebarReports> {
  late final _research = ResearchAssistant(AgentScope.read(context).backend);
  StreamSubscription<Json>? _events;
  List<ResearchReport>? _reports;
  bool _failed = false;
  int _read = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_events != null) return;
    _events = _research.changes.listen((_) => unawaited(_refresh()));
    unawaited(_refresh());
  }

  Future<void> _refresh() async {
    final read = ++_read;
    try {
      final overview = await _research.overview();
      if (!mounted || read != _read) return;
      setState(() {
        _reports = overview.reports;
        _failed = false;
      });
    } catch (_) {
      if (mounted && read == _read) setState(() => _failed = true);
    }
  }

  @override
  void dispose() {
    _events?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsetsDirectional.only(start: 12),
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      if (_failed)
        SidebarNavRow(icon: 'refresh', label: '重试读取汇总记录', closeDrawer: false, onTap: _refresh)
      else if (_reports == null)
        const LinearProgressIndicator(semanticsLabel: '正在读取汇总记录'),
      for (final report in _reports ?? const <ResearchReport>[])
        DesktopModuleSidebarItem(
          key: ValueKey(report.id),
          destination: '$_reportPrefix${report.id}',
          icon: 'file',
          label: report.question,
        ),
    ]),
  );
}

class _ResearchAssistantPageState extends State<ResearchAssistantPage>
    with DesktopModuleSectionScroll<ResearchAssistantPage> {
  late final _research = ResearchAssistant(AgentScope.read(context).backend);
  final _question = TextEditingController();
  final _selected = <String>{};
  final _sourcesAnchor = GlobalKey();
  final _reportsAnchor = GlobalKey();
  final _reportAnchor = GlobalKey();
  final _errorAnchor = GlobalKey();
  StreamSubscription<Json>? _events;
  ResearchOverview? _overview;
  String? _reportId, _error, _stateError;
  bool _editingSources = false, _submitting = false, _canceling = false;
  bool _exporting = false, _sharing = false;
  bool _useModel = false;
  int _read = 0;
  int? _appliedDestination;

  bool get _running => _submitting || (_overview?.running ?? false);
  ResearchReport? get _report =>
      _overview?.reports.where((row) => row.id == _reportId).firstOrNull;

  bool get _isVisible {
    final agent = AgentScope.read(context);
    return agent.section == AppSection.desktopModule &&
        agent.desktopPlugins.module(agent.desktopModuleId)?.module?.view == _researchView;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    AgentScope.of(context);
    _applyReportDestination();
    if (_events != null) return;
    _events = _research.changes.listen((_) => unawaited(_refresh()));
    unawaited(_refresh());
  }

  void _applyReportDestination() {
    final agent = AgentScope.read(context);
    final destination = agent.desktopModuleDestination;
    final overview = _overview;
    if (overview == null || !_isVisible ||
        _appliedDestination == agent.desktopModuleNavigationRevision ||
        destination == null || !destination.startsWith(_reportPrefix)) {
      return;
    }
    _appliedDestination = agent.desktopModuleNavigationRevision;
    final id = destination.substring(_reportPrefix.length);
    if (overview.reports.any((report) => report.id == id)) _reportId = id;
  }

  @override
  void dispose() {
    _events?.cancel();
    _question.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    final read = ++_read;
    try {
      final overview = await _research.overview();
      if (!mounted || read != _read) return;
      final known = _overview?.sources.map((row) => row.id).toSet() ?? {};
      setState(() {
        _selected.retainAll(overview.sources.map((row) => row.id));
        for (final source in overview.sources) {
          if (_selected.length == researchMaximumSources) break;
          if (!known.contains(source.id)) _selected.add(source.id);
        }
        _overview = overview;
        _stateError = null;
        if (_report == null) _reportId = overview.reports.firstOrNull?.id;
        _applyReportDestination();
      });
    } catch (error) {
      if (mounted && read == _read) {
        setState(() => _stateError = _describe(error));
      }
    }
  }

  String _describe(Object error) => error is FormatException
      ? error.message
      : SessionRuntime.describeError(error);

  void _reveal(GlobalKey key) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_isVisible) return;
      final target = key.currentContext;
      if (target != null) {
        unawaited(Scrollable.ensureVisible(target, alignment: .05));
      }
    });
  }

  void _failed(Object error) {
    setState(() => _error = _describe(error));
    _reveal(_errorAnchor);
  }

  Future<void> _mutate(Future<void> Function() action) async {
    if (_editingSources || _running) return;
    setState(() {
      _editingSources = true;
      _error = null;
    });
    try {
      await action();
      if (mounted) await _refresh();
    } catch (error) {
      if (mounted) _failed(error);
    } finally {
      if (mounted) setState(() => _editingSources = false);
    }
  }

  Future<void> _import() => _mutate(() async {
    final files = await openFiles(
      acceptedTypeGroups: const [
        XTypeGroup(
          label: '文本、Markdown、PDF、Word',
          extensions: researchFileExtensions,
        ),
      ],
    );
    if (mounted && files.isNotEmpty) await _research.importFiles(files);
  });

  Future<void> _confirmRemoval({
    required String title,
    required String message,
    required String label,
    required Future<void> Function() action,
  }) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(title),
        content: Text(message),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('取消'),
          ),
          TextButton(
            style: TextButton.styleFrom(foregroundColor: context.colors.danger),
            onPressed: () => Navigator.pop(context, true),
            child: Text(label),
          ),
        ],
      ),
    );
    if (mounted && confirmed == true) await _mutate(action);
  }

  Future<void> _summarize() async {
    final question = _question.text.trim();
    if (_running ||
        _editingSources ||
        _selected.length < researchMinimumSources ||
        question.isEmpty ||
        question.length > researchQuestionLimit) {
      return;
    }
    final sourceIds = _selected.toList();
    final useModel = _useModel;
    final agent = AgentScope.read(context);
    final navigation = agent.desktopModuleNavigationRevision;
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final finished = await _research.summarize(
        question: question,
        sourceIds: sourceIds,
        useModel: useModel,
      );
      if (!mounted) return;
      final id = finished.reports.firstOrNull?.id;
      await _refresh();
      if (!mounted) return;
      if (id != null) {
        final moved = navigation != agent.desktopModuleNavigationRevision;
        final destination = agent.desktopModuleDestination;
        if (moved && _isVisible && (destination?.startsWith(_reportPrefix) ?? false)) return;
        setState(() => _reportId = id);
        if (!moved) {
          if (_isVisible && destination != null) {
            agent.openDesktopModule(agent.desktopModuleId!, destination: '$_reportPrefix$id');
          } else {
            _reveal(_reportAnchor);
          }
        }
      }
    } on CoreException catch (error) {
      if (mounted && error.code != 'cancelled') _failed(error);
    } catch (error) {
      if (mounted) _failed(error);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  Future<void> _cancel() async {
    if (_canceling) return;
    setState(() => _canceling = true);
    try {
      await _research.cancel();
      if (mounted) await _refresh();
    } catch (error) {
      if (mounted) _failed(error);
    } finally {
      if (mounted) setState(() => _canceling = false);
    }
  }

  Future<void> _history(List<ResearchReport> reports) async {
    final id = await showDialog<String>(
      context: context,
      builder: (context) {
        final localizations = MaterialLocalizations.of(context);
        return AlertDialog(
          title: const Text('整理记录'),
          content: SizedBox(
            width: 460,
            height: MediaQuery.sizeOf(context).height * .43,
            child: ListView.builder(
              itemCount: reports.length,
              itemBuilder: (context, index) {
                final report = reports[index];
                return ListTile(
                  key: ValueKey('research-history-${report.id}'),
                  selected: report.id == _reportId,
                  title: Text(
                    report.question,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                  subtitle: Text(
                    '${localizations.formatShortDate(report.createdAt)}  ${localizations.formatTimeOfDay(TimeOfDay.fromDateTime(report.createdAt))}',
                  ),
                  onTap: () => Navigator.pop(context, report.id),
                );
              },
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('关闭'),
            ),
          ],
        );
      },
    );
    if (mounted && id != null) {
      setState(() => _reportId = id);
      if (_isVisible) {
        final agent = AgentScope.read(context);
        agent.openDesktopModule(agent.desktopModuleId!, destination: '$_reportPrefix$id');
      }
    }
  }

  Future<void> _exportReport(ResearchReport report) async {
    if (_exporting) return;
    final agent = AgentScope.read(context);
    setState(() => _exporting = true);
    try {
      final date = report.createdAt.toIso8601String().substring(0, 10);
      final location = await getSaveLocation(
        suggestedName: '科研整理-$date.html',
        acceptedTypeGroups: const [XTypeGroup(label: 'HTML 网页', extensions: ['html'])],
        confirmButtonText: '保存',
      );
      if (location == null || !mounted) return;
      await saveResearchReport(_research, report, location.path);
      if (mounted) {
        showNote('已导出：${location.path}', action: '打开所在文件夹',
            onAction: () => agent.revealFile(location.path));
      }
    } catch (error) {
      if (mounted) showFailure('无法导出汇总。${_describe(error)}');
    } finally {
      if (mounted) setState(() => _exporting = false);
    }
  }

  void _openSource(
    String sourceId,
    String name, {
    String? reportId,
    ResearchCitation? citation,
  }) {
    unawaited(
      showDialog<void>(
        context: context,
        builder: (context) => _ResearchSourceDialog(
          name: name,
          lines: citation?.lines,
          load: () => _research.readSource(
            sourceId,
            reportId: reportId,
            citation: citation,
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final destination = AgentScope.of(context).desktopModuleDestination;
    final overview = _overview;
    final report = _report;
    final showReports = destination == _reportsDestination ||
        (destination?.startsWith(_reportPrefix) ?? false);
    if (overview != null) {
      revealModuleSection(_researchView, showReports ? _reportsAnchor :
          destination == _sourcesDestination ? _sourcesAnchor : null);
    }
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(22, 24, 22, 44),
      child: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 780),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Wrap(
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: 16,
                runSpacing: 8,
                children: [
                  Semantics(
                    header: true,
                    child: const PoeticPageTitle('科研资料整理'),
                  ),
                  ShellButton(
                    '整理记录',
                    key: const ValueKey('research-history'),
                    onPressed: overview == null || overview.reports.isEmpty
                        ? null
                        : () => _history(overview.reports),
                    icon: Icons.history,
                  ),
                ],
              ),
              const SizedBox(height: 18),
              if (_stateError case final message?)
                _ResearchError(message, retry: _refresh),
              if (_error case final message?)
                _ResearchError(message, key: _errorAnchor),
              if (overview == null && _stateError == null)
                const LinearProgressIndicator(semanticsLabel: '正在打开科研资料整理'),
              if (overview != null) ...[
                SizedBox(key: _sourcesAnchor),
                KeyedSubtree(
                  key: const ValueKey('research-sources-section'),
                  child: _sources(overview),
                ),
                const SizedBox(height: 14),
                _form(),
                if (showReports || report != null) ...[
                  const SizedBox(height: 24),
                  SizedBox(key: _reportsAnchor),
                  KeyedSubtree(
                    key: const ValueKey('research-reports-section'),
                    child: report == null
                        ? const _ResearchPanel(children: [Text('暂无汇总记录')])
                        : _reportView(report),
                  ),
                ],
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _sources(ResearchOverview overview) {
    final busy = _editingSources || _running;
    return _ResearchPanel(
      children: [
        Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: 12,
          runSpacing: 6,
          children: [
            _heading('资料'),
            ShellButton(
              '导入文件',
              key: const ValueKey('research-import'),
              icon: Icons.upload_file_outlined,
              onPressed: busy ? null : _import,
            ),
          ],
        ),
        const SizedBox(height: 6),
        if (_editingSources)
          const LinearProgressIndicator(semanticsLabel: '正在更新研究资料'),
        if (overview.sources.isEmpty)
          const Text('导入至少两份资料。支持 UTF-8 文本、Markdown、文本型 PDF 和 Word（.docx）。'),
        if (overview.sources.isNotEmpty)
          Text(
            '${_selected.length} 份已选 · 每次选 $researchMinimumSources–$researchMaximumSources 份',
            style: context.text.bodySmall?.copyWith(color: context.colors.ink2),
          ),
        for (final source in overview.sources)
          Row(
            children: [
              Checkbox(
                key: ValueKey('research-select-${source.id}'),
                semanticLabel: '选用 ${source.name}',
                value: _selected.contains(source.id),
                onChanged:
                    busy ||
                        (_selected.length == researchMaximumSources &&
                            !_selected.contains(source.id))
                    ? null
                    : (checked) => setState(() {
                        if (checked == true) {
                          _selected.add(source.id);
                        } else {
                          _selected.remove(source.id);
                        }
                      }),
              ),
              Expanded(
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () => _openSource(source.id, source.name),
                    child: Text(source.name, textAlign: TextAlign.start),
                  ),
                ),
              ),
              IconButton(
                key: ValueKey('research-remove-${source.id}'),
                tooltip: '移除 ${source.name}',
                icon: const Icon(Icons.delete_outline, size: 19),
                onPressed: busy
                    ? null
                    : () => _confirmRemoval(
                        title: '移除资料',
                        message: '移除「${source.name}」后，已有报告仍可查看该资料的引用。',
                        label: '移除',
                        action: () => _research.removeSource(source.id),
                      ),
              ),
            ],
          ),
      ],
    );
  }

  Widget _form() {
    final busy = _editingSources || _running;
    final question = _question.text.trim();
    final overLimit = question.length > researchQuestionLimit;
    return _ResearchPanel(
      children: [
        TextField(
          key: const ValueKey('research-question'),
          controller: _question,
          readOnly: _running,
          minLines: 2,
          maxLines: 4,
          onChanged: (_) => setState(() {}),
          decoration: InputDecoration(
            labelText: '研究问题',
            alignLabelWithHint: true,
            hintText: '例如，两份记录在哪些结论上有分歧？',
            errorText: overLimit ? '研究问题最多 $researchQuestionLimit 字' : null,
          ),
        ),
        const SizedBox(height: 10),
        Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: 12,
          runSpacing: 8,
          children: [
            FilterChip(
              label: const Text('使用模型'),
              key: const ValueKey('research-use-model'),
              selected: _useModel,
              onSelected: busy
                  ? null
                  : (value) => setState(() => _useModel = value),
            ),
            if (_running)
              ShellButton(
                '取消整理',
                key: const ValueKey('research-cancel'),
                onPressed: _canceling ? null : _cancel,
              )
            else
              ShellButton(
                '整理资料',
                key: const ValueKey('research-summarize'),
                kind: ShellButtonKind.primary,
                onPressed:
                    busy ||
                        question.isEmpty ||
                        overLimit ||
                        _selected.length < researchMinimumSources
                    ? null
                    : _summarize,
              ),
          ],
        ),
        if (_useModel)
          const Padding(
            padding: EdgeInsets.only(top: 6),
            child: Text('整理时会把所选资料的相关片段发送给已配置的模型。'),
          ),
        if (_running) ...[
          const SizedBox(height: 12),
          const LinearProgressIndicator(semanticsLabel: '正在整理资料'),
        ],
      ],
    );
  }

  Widget _heading(String title) => Semantics(
    header: true,
    child: Text(title, style: context.serif(context.text.titleMedium)),
  );

  List<Widget> _followupCitations(ResearchReport report, String text) {
    final links = <String, Widget>{};
    for (final match in RegExp(
      r'\[([1-9]\d*)\.([1-9]\d*)\]',
    ).allMatches(text)) {
      final finding = int.tryParse(match[1]!);
      final index = int.tryParse(match[2]!);
      if (finding == null ||
          index == null ||
          finding > report.findings.length) {
        continue;
      }
      final citations = report.findings[finding - 1].citations;
      if (index > citations.length) continue;
      final cite = citations[index - 1];
      final ref = match[0]!;
      links[ref] = TextButton(
        key: ValueKey('followup-citation-$ref'),
        child: Text('$ref ${cite.sourceName} · ${cite.lines}'),
        onPressed: () => _openSource(cite.sourceId, cite.sourceName, reportId: report.id, citation: cite),
      );
    }
    return links.values.toList();
  }

  Future<void> _shareWithLearning(ResearchReport report) async {
    if (_sharing) return;
    final agent = AgentScope.read(context);
    setState(() => _sharing = true);
    try {
      final preview = asJsonMap(await agent.backend.call('modules.links.preview', {
        'sourceId': 'research-dossier', 'targetId': 'learning-assistant',
        'resourceId': report.id, 'schema': 'dreamflutter.study-material@1',
      }));
      if (!mounted || !_isVisible || report.id != _reportId) return;
      final data = asJsonMap(preview['data']);
      final confirmed = await showDialog<bool>(context: context, builder: (context) => AlertDialog(
        title: const Text('交给学习助手'), scrollable: true,
        content: SizedBox(width: 540, child: SelectableText(data['text'] as String)),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
          TextButton(key: const ValueKey('confirm-report-transfer'), onPressed: () => Navigator.pop(context, true), child: const Text('存为学习资料')),
        ],
      ));
      if (confirmed != true || !mounted) return;
      final receipt = asJsonMap(await agent.backend.call('modules.links.apply', {'ticket': preview['ticket']}));
      if (mounted && _isVisible && report.id == _reportId) {
        agent.openDesktopModule(receipt['moduleId'] as String, destination: 'record/${receipt['resourceId']}');
      }
    } catch (error) {
      if (mounted) _failed(error);
    } finally {
      if (mounted) setState(() => _sharing = false);
    }
  }

  Widget _reportView(ResearchReport report) => _ResearchPanel(
    key: _reportAnchor,
    children: [
      Wrap(
        alignment: WrapAlignment.spaceBetween,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 12,
        runSpacing: 6,
        children: [
          KeyedSubtree(
            key: ValueKey('research-report-${report.id}'),
            child: _heading('整理报告'),
          ),
          ShellButton(
            _exporting ? '正在导出…' : '导出汇总',
            key: const ValueKey('research-export-report'),
            icon: Icons.download_outlined,
            onPressed: _exporting ? null : () => _exportReport(report),
          ),
          if (AgentScope.read(context).desktopPlugins.canLink('research-dossier', 'learning-assistant', 'dreamflutter.study-material@1'))
            ShellButton('交给学习助手', key: const ValueKey('share-report-with-learning'),
                onPressed: _sharing ? null : () => _shareWithLearning(report)),
        ],
      ),
      const SizedBox(height: 6),
      SelectableText(report.question, style: context.text.titleLarge),
      Text(
        '${report.useModel ? '模型整理' : '本地整理'} · ${report.sources.length} 份资料',
        style: context.text.bodySmall?.copyWith(color: context.colors.ink2),
      ),
      for (final (index, finding) in report.findings.indexed) ...[
        const SizedBox(height: 18),
        _heading(finding.title),
        const SizedBox(height: 4),
        SelectableText(finding.text),
        Wrap(
          spacing: 6,
          children: [
            for (final (ordinal, citation) in finding.citations.indexed)
              TextButton(
                key: ValueKey('research-citation-$index-$ordinal'),
                onPressed: () => _openSource(
                  citation.sourceId,
                  citation.sourceName,
                  reportId: report.id,
                  citation: citation,
                ),
                child: Text(
                  '${citation.sourceName} · ${citation.lines}',
                  textAlign: TextAlign.start,
                ),
              ),
          ],
        ),
      ],
      if (report.limitations.isNotEmpty) ...[
        const SizedBox(height: 12),
        _heading('整理范围与限制'),
        for (final limit in report.limitations)
          Padding(
            padding: const EdgeInsets.only(top: 5),
            child: SelectableText(limit),
          ),
      ],
      const SizedBox(height: 12),
      _heading('报告所用资料'),
      Wrap(
        spacing: 6,
        children: [
          for (final source in report.sources)
            TextButton(
              onPressed: () =>
                  _openSource(source.id, source.name, reportId: report.id),
              child: Text(source.name, textAlign: TextAlign.start),
            ),
        ],
      ),
      const SizedBox(height: 14),
      ModuleConversationPanel(
        key: ValueKey('research-followup-${report.id}'),
        moduleId: 'research-dossier', resourceId: report.id, subject: '报告', assistant: '科研助手',
        citations: (text) => _followupCitations(report, text),
      ),
      const SizedBox(height: 10),
      Align(
        alignment: Alignment.centerLeft,
        child: ShellButton(
          '删除报告',
          key: const ValueKey('research-delete-report'),
          onPressed: _editingSources || _running || _exporting
              ? null
              : () => _confirmRemoval(
                  title: '删除报告',
                  message: '将从整理记录中删除这份报告。',
                  label: '删除',
                  action: () async {
                    await _research.deleteReport(report.id);
                    if (!mounted || !_isVisible) return;
                    final agent = AgentScope.read(context);
                    if (agent.desktopModuleDestination == '$_reportPrefix${report.id}') {
                      agent.openDesktopModule(agent.desktopModuleId!, destination: _reportsDestination);
                    }
                  },
                ),
        ),
      ),
    ],
  );
}

class _ResearchPanel extends StatelessWidget {
  const _ResearchPanel({super.key, required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => CardSurface(
    child: Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: children,
      ),
    ),
  );
}

class _ResearchError extends StatelessWidget {
  const _ResearchError(this.message, {super.key, this.retry});
  final String message;
  final VoidCallback? retry;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Wrap(
      spacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Semantics(
          liveRegion: true,
          child: Text(message, style: TextStyle(color: context.colors.danger)),
        ),
        if (retry != null)
          TextButton(onPressed: retry, child: const Text('重试')),
      ],
    ),
  );
}

class _ResearchSourceDialog extends StatefulWidget {
  const _ResearchSourceDialog({
    required this.name,
    required this.lines,
    required this.load,
  });
  final String name;
  final String? lines;
  final Future<ResearchSourceExcerpt> Function() load;

  @override
  State<_ResearchSourceDialog> createState() => _ResearchSourceDialogState();
}

class _ResearchSourceDialogState extends State<_ResearchSourceDialog> {
  late Future<ResearchSourceExcerpt> _source = widget.load();

  @override
  Widget build(BuildContext context) => AlertDialog(
    key: const ValueKey('research-source-dialog'),
    scrollable: true,
    title: Text(widget.name),
    content: SizedBox(
      width: 560,
      child: FutureBuilder<ResearchSourceExcerpt>(
        future: _source,
        builder: (context, snapshot) => Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (widget.lines case final lines?) ...[
              Text(
                lines,
                style: context.text.bodySmall?.copyWith(
                  color: context.colors.ink2,
                ),
              ),
              const SizedBox(height: 10),
            ],
            if (snapshot.connectionState != ConnectionState.done)
              const LinearProgressIndicator(semanticsLabel: '正在读取原文')
            else if (snapshot.error case final error?)
              _ResearchError(
                error is FormatException
                    ? error.message
                    : SessionRuntime.describeError(error),
                retry: () {
                  final next = widget.load();
                  setState(() {
                    _source = next;
                  });
                },
              )
            else ...[
              if (snapshot.requireData.page case final page?)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Text(
                    page,
                    style: context.text.bodySmall?.copyWith(
                      color: context.colors.ink2,
                    ),
                  ),
                ),
              SelectableText(
                snapshot.requireData.text,
                key: const ValueKey('research-source-text'),
              ),
            ],
          ],
        ),
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: const Text('关闭'),
      ),
    ],
  );
}
