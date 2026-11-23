import 'dart:async';
import 'dart:convert';

import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:path/path.dart' as path;
import 'package:pi_rpc/pi_rpc.dart' show CoreException, Json;

import '../state/agent_controller.dart' show AppSection, SessionRuntime;
import '../state/desktop_plugins.dart';
import '../state/learning_assistant.dart';
import '../theme.dart';
import 'agent_scope.dart';
import 'module_conversation_panel.dart';
import 'desktop_module_sidebar.dart';
import 'memory_page.dart' show showAddMemoryDialog;
import 'settings_controls.dart';
import 'settings_layout.dart' show CardSurface;
import 'shell_widgets.dart';

const _learningView = DesktopModuleView.learningAssistant;
const _materialDestination = 'material';
const _recordsDestination = 'records';

class LearningAssistantPage extends StatefulWidget {
  const LearningAssistantPage({super.key});

  static Widget buildSidebar(BuildContext context) => const DesktopModuleSidebar(children: [
    DesktopModuleSidebarItem(
      destination: _materialDestination, icon: 'file', label: '学习资料', isDefault: true,
    ),
    DesktopModuleSidebarItem(destination: _recordsDestination, icon: 'arch', label: '学习记录'),
  ]);

  @override
  State<LearningAssistantPage> createState() => _LearningAssistantPageState();
}

class _LearningAssistantPageState extends State<LearningAssistantPage>
    with DesktopModuleSectionScroll<LearningAssistantPage> {
  late final _learning = LearningAssistant(AgentScope.read(context).backend);
  StreamSubscription<Json>? _events;
  final _title = TextEditingController();
  final _material = TextEditingController();
  final _answers = List.generate(3, (_) => TextEditingController());
  final _materialAnchor = GlobalKey();
  final _recordsAnchor = GlobalKey();
  final _result = GlobalKey();
  final _errorAnchor = GlobalKey();
  LearningOverview? _overview;
  LearningRecord? _record;
  LearningRequest? _request;
  String? _stateError, _error;
  bool _busy = false, _canceling = false;
  final _remembered = <(String, String)>{};
  int _read = 0;
  int? _linkedRevision;

  LearningRequest? get _active => _overview?.activeRequest ?? _request;

  bool get _isVisible {
    final agent = AgentScope.read(context);
    return agent.section == AppSection.desktopModule &&
        agent.desktopPlugins.module(agent.desktopModuleId)?.module?.view == _learningView;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final agent = AgentScope.of(context);
    final destination = agent.desktopModuleDestination;
    final revision = agent.desktopModuleNavigationRevision;
    if (_isVisible && destination != null && destination.startsWith('record/') && _linkedRevision != revision) {
      _linkedRevision = revision;
      WidgetsBinding.instance.addPostFrameCallback((_) async {
        if (!mounted || !_isVisible || agent.desktopModuleNavigationRevision != revision) return;
        try {
          final record = await _learning.get(destination.substring('record/'.length));
          if (mounted && _isVisible && agent.desktopModuleNavigationRevision == revision) {
            _showRecord(record);
            agent.openDesktopModule(agent.desktopModuleId!, destination: _materialDestination);
          }
        } catch (error) {
          if (mounted && _isVisible && agent.desktopModuleNavigationRevision == revision) {
            _showError(SessionRuntime.describeError(error));
          }
        }
      });
    }
    if (_events != null) return;
    _events = _learning.changes.listen((_) => unawaited(_refresh()));
    unawaited(_refresh());
  }

  @override
  void dispose() {
    _events?.cancel();
    _title.dispose();
    _material.dispose();
    for (final controller in _answers) {
      controller.dispose();
    }
    super.dispose();
  }

  Future<void> _refresh() async {
    final read = ++_read;
    try {
      final overview = await _learning.overview();
      if (!mounted || read != _read) return;
      setState(() {
        _overview = overview;
        _stateError = null;
      });
      final record = _record;
      if (record == null || _busy || _request != null) return;
      final next = overview.records.where((row) => row.id == record.id).firstOrNull;
      if (next == null ||
          (next.updatedAt == record.updatedAt && next.progress == record.progress)) {
        return;
      }
      final updated = await _learning.get(record.id);
      if (mounted && read == _read && identical(_record, record) &&
          !_busy && _request == null) {
        _showRecord(updated);
      }
    } catch (error) {
      if (mounted && read == _read) {
        setState(() => _stateError = SessionRuntime.describeError(error));
      }
    }
  }

  void _showRecord(LearningRecord record) {
    if (_record?.id != record.id || record.answers.isNotEmpty) {
      for (final (i, controller) in _answers.indexed) {
        controller.text = i < record.answers.length ? record.answers[i] : '';
      }
    }
    setState(() => _record = record);
  }

  void _reveal(GlobalKey target) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_isVisible) return;
      final anchor = target.currentContext;
      if (anchor != null) unawaited(Scrollable.ensureVisible(anchor, alignment: .08));
    });
  }

  void _showError(String message) {
    setState(() => _error = message);
    _reveal(_errorAnchor);
  }

  Future<void> _run(Future<void> Function() action) async {
    if (_busy || _request != null) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await action();
    } catch (error) {
      if (mounted) {
        _showError(error is FormatException ? error.message : SessionRuntime.describeError(error));
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _import() => _run(() async {
    final file = await openFile(acceptedTypeGroups: const [
      XTypeGroup(label: '文本和 Markdown', extensions: ['txt', 'md']),
    ]);
    if (file == null || !mounted) return;
    if (!const {'.txt', '.md'}.contains(path.extension(file.name).toLowerCase())) {
      throw const FormatException('请选择 .txt 或 .md 文件');
    }
    // Each UTF-16 code unit takes at most three UTF-8 bytes, plus an optional BOM.
    const byteLimit = learningMaterialLimit * 3 + 3;
    final bytes = <int>[];
    await for (final chunk in file.openRead(0, byteLimit + 1)) {
      bytes.addAll(chunk);
    }
    if (bytes.length > byteLimit) {
      throw const FormatException('资料最多 $learningMaterialLimit 字，请截取一部分再导入');
    }
    final String content;
    try {
      content = utf8.decode(bytes);
    } on FormatException {
      throw const FormatException('文件无法按 UTF-8 读取，请另存为 UTF-8 后再导入');
    }
    if (content.length > learningMaterialLimit) {
      throw const FormatException('资料最多 $learningMaterialLimit 字，请截取一部分再导入');
    }
    if (content.trim().isEmpty) {
      throw const FormatException('文件没有正文，请选择另一份资料');
    }
    if (!mounted) return;
    final name = path.basenameWithoutExtension(file.name);
    var end = name.length.clamp(0, learningTitleLimit);
    if (end < name.length && name.codeUnitAt(end - 1) >= 0xd800 &&
        name.codeUnitAt(end - 1) <= 0xdbff) {
      end--;
    }
    _title.text = name.substring(0, end);
    _material.text = content;
  });

  Future<void> _add() => _run(() async {
    final title = _title.text.trim();
    final content = _material.text;
    if (title.isEmpty) throw const FormatException('请填写资料标题');
    if (title.length > learningTitleLimit) {
      throw const FormatException('资料标题最多 $learningTitleLimit 字');
    }
    if (content.trim().isEmpty) throw const FormatException('请导入或粘贴资料正文');
    if (content.length > learningMaterialLimit) {
      throw const FormatException('资料最多 $learningMaterialLimit 字');
    }
    final record = await _learning.add(title, content);
    if (!mounted) return;
    _title.clear();
    _material.clear();
    _showRecord(record);
    await _refresh();
  });

  Future<void> _openHistory() => _run(() async {
    final records = _overview!.records;
    final recordId = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('学习记录'),
        content: SizedBox(
          width: 420,
          height: MediaQuery.sizeOf(context).height * .45,
          child: ListView.builder(
            itemCount: records.length,
            itemBuilder: (context, index) {
              final row = records[index];
              return ListTile(
                key: ValueKey('learning-record-${row.id}'),
                selected: row.id == _record?.id,
                title: Text(row.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                subtitle: Text(row.progress.label),
                onTap: () => Navigator.pop(context, row.id),
              );
            },
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭')),
        ],
      ),
    );
    if (recordId == null || !mounted) return;
    final record = await _learning.get(recordId);
    if (mounted) _showRecord(record);
  });

  Future<void> _openRecord(String id) => _run(() async {
    final record = await _learning.get(id);
    if (!mounted) return;
    _showRecord(record);
    if (_isVisible) {
      final agent = AgentScope.read(context);
      if (agent.desktopModuleDestination == _recordsDestination) {
        agent.openDesktopModule(agent.desktopModuleId!, destination: _materialDestination);
      }
    }
  });

  void _newMaterial() {
    setState(() {
      _record = null;
      _error = null;
    });
  }

  Future<void> _learn(String action) async {
    final record = _record;
    if (_busy || _active != null || record == null) return;
    final answers = action == 'feedback'
        ? _answers.take(record.questions.length).map((entry) => entry.text.trim()).toList()
        : null;
    if (answers != null &&
        answers.any((answer) => answer.isEmpty || answer.length > learningAnswerLimit)) {
      _showError('请答完每道题，每题最多 $learningAnswerLimit 字');
      return;
    }
    final request = (action: action, recordId: record.id);
    FocusManager.instance.primaryFocus?.unfocus();
    setState(() {
      _request = request;
      _error = null;
    });
    try {
      final result = await _learning.learn(request, answers);
      if (!mounted) return;
      _showRecord(result);
      if (AgentScope.read(context).desktopModuleDestination != _recordsDestination) {
        _reveal(_result);
      }
    } catch (error) {
      if (mounted) {
        _showError(error is CoreException && error.code == 'cancelled'
            ? '已取消'
            : SessionRuntime.describeError(error));
      }
    } finally {
      if (mounted) {
        setState(() => _request = null);
        await _refresh();
      }
    }
  }

  Future<void> _cancel(String recordId) async {
    if (_canceling) return;
    setState(() => _canceling = true);
    try {
      await _learning.cancel(recordId);
      if (mounted) await _refresh();
    } catch (error) {
      if (mounted) _showError(SessionRuntime.describeError(error));
    } finally {
      if (mounted) setState(() => _canceling = false);
    }
  }

  Future<void> _remember(LearningRecord record, String content) => _run(() async {
    final agent = AgentScope.read(context);
    if (!agent.desktopPlugins.active('memory')) return;
    final saved = await showAddMemoryDialog(context, agent, globalDraft: content);
    if (mounted && saved == true) setState(() => _remembered.add((record.id, content)));
  });

  @override
  Widget build(BuildContext context) {
    final agent = AgentScope.of(context);
    final destination = agent.desktopModuleDestination;
    final overview = _overview;
    final active = _active;
    final record = _record;
    final editing = !_busy && _request == null;
    final showRecords = destination == _recordsDestination;
    if (overview != null) {
      revealModuleSection(_learningView, showRecords ? _recordsAnchor :
          destination == _materialDestination ? _materialAnchor : null);
    }
    return CustomScrollView(
      key: const ValueKey('learning-scroll'),
      slivers: [
        SliverPadding(
          padding: const EdgeInsets.fromLTRB(24, 28, 24, 0),
          sliver: SliverToBoxAdapter(child: _contentWidth(Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Wrap(
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: 12,
                runSpacing: 8,
                children: [
                  Semantics(header: true, child: Text('学习助手', style: context.serif(context.text.headlineMedium))),
                  Wrap(spacing: 8, runSpacing: 6, children: [
                    if (record != null)
                      ShellButton('新资料', key: const ValueKey('learning-new'),
                        onPressed: editing ? _newMaterial : null),
                    if (overview?.records.isNotEmpty == true)
                      ShellButton('学习记录', key: const ValueKey('learning-history'),
                        onPressed: editing ? _openHistory : null),
                  ]),
                ],
              ),
              const SizedBox(height: 18),
              if (_stateError case final error?)
                _LearningError(error, onRetry: _refresh),
              if (overview == null && _stateError == null)
                const LinearProgressIndicator(semanticsLabel: '正在读取学习记录'),
              if (active != null)
                _progress(active),
              if (_error case final error?)
                _LearningError(error, key: _errorAnchor),
              if (overview != null && showRecords) ...[
                SizedBox(key: _recordsAnchor),
                Semantics(
                  header: true,
                  child: Text('学习记录', key: const ValueKey('learning-records-section'), style: context.text.titleMedium),
                ),
                if (overview.records.isEmpty)
                  const Padding(
                    padding: EdgeInsets.only(top: 8),
                    child: Text('暂无学习记录'),
                  ),
              ],
            ],
          ))),
        ),
        if (overview != null && showRecords)
          SliverPadding(
            key: const ValueKey('learning-history-panel'),
            padding: const EdgeInsets.fromLTRB(24, 0, 24, 16),
            sliver: SliverList.builder(
              itemCount: overview.records.length,
              itemBuilder: (_, index) {
                final row = overview.records[index];
                return _contentWidth(ListTile(
                  key: ValueKey('learning-sidebar-record-${row.id}'),
                  contentPadding: EdgeInsets.zero,
                  selected: row.id == record?.id,
                  title: Text(row.title, maxLines: 2, overflow: TextOverflow.ellipsis),
                  subtitle: Text(row.progress.label),
                  onTap: editing ? () => _openRecord(row.id) : null,
                ));
              },
            ),
          ),
        SliverPadding(
          key: const ValueKey('learning-material-panel'),
          padding: const EdgeInsets.fromLTRB(24, 0, 24, 40),
          sliver: SliverToBoxAdapter(child: _contentWidth(Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(key: _materialAnchor),
              if (overview != null && record == null)
                _materialForm(editing),
              if (record != null)
                _lesson(record, editing: editing, canLearn: editing && active == null,
                  memoryEnabled: agent.desktopPlugins.active('memory')),
            ],
          ))),
        ),
      ],
    );
  }

  Widget _contentWidth(Widget child) => Center(
    child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 760), child: child),
  );

  Widget _materialForm(bool editing) => _LearningCard(
    title: '学习资料',
    children: [
      TextField(
        key: const ValueKey('learning-title'),
        controller: _title,
        enabled: editing,
        textInputAction: TextInputAction.next,
        decoration: const InputDecoration(labelText: '资料标题'),
      ),
      TextField(
        key: const ValueKey('learning-material'),
        controller: _material,
        enabled: editing,
        minLines: 5,
        maxLines: 12,
        decoration: const InputDecoration(labelText: '粘贴资料正文', alignLabelWithHint: true),
      ),
      Wrap(
        alignment: WrapAlignment.spaceBetween,
        spacing: 8,
        runSpacing: 8,
        children: [
          ShellButton('导入 .txt 或 .md', key: const ValueKey('learning-import'),
            onPressed: editing ? _import : null),
          ShellButton('添加资料', key: const ValueKey('learning-add'),
            kind: ShellButtonKind.primary, onPressed: editing ? _add : null),
        ],
      ),
    ],
  );

  Widget _progress(LearningRequest request) {
    final label = request.action == 'explain' ? '正在讲解和出题' : '正在生成反馈';
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            children: [
              Semantics(liveRegion: true, child: Text(label)),
              TextButton(
                key: const ValueKey('learning-cancel'),
                onPressed: _canceling ? null : () => _cancel(request.recordId),
                child: const Text('取消生成'),
              ),
            ],
          ),
          const LinearProgressIndicator(),
        ],
      ),
    );
  }

  Widget _lesson(LearningRecord record, {
    required bool editing,
    required bool canLearn,
    required bool memoryEnabled,
  }) {
    final explanation = record.explanation;
    final feedback = record.feedback;
    final remember = feedback ?? explanation;
    final saved = _remembered.contains((record.id, remember));
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _LearningCard(
          title: record.title,
          children: [
            ExpansionTile(
              key: ValueKey('learning-source-${record.id}'),
              title: const Text('资料正文'),
              tilePadding: EdgeInsets.zero,
              childrenPadding: const EdgeInsets.only(bottom: 12),
              expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
              children: [SelectableText(record.content)],
            ),
            ModuleConversationPanel(key: ValueKey('learning-followup-${record.id}'),
              moduleId: 'learning-assistant', resourceId: record.id, subject: '资料',
              assistant: '阅读助手'),
            if (explanation == null)
              Align(
                alignment: Alignment.centerLeft,
                child: ShellButton('用模型讲解并出题', key: const ValueKey('learning-explain'),
                  kind: ShellButtonKind.primary, onPressed: canLearn ? () => _learn('explain') : null),
              ),
          ],
        ),
        if (explanation != null) ...[
          const SizedBox(height: 16),
          _LearningCard(
            key: feedback == null ? _result : null,
            title: '讲解',
            children: [SelectableText(explanation)],
          ),
          const SizedBox(height: 16),
          _LearningCard(
            title: '练习',
            children: [
              for (final (index, question) in record.questions.indexed) ...[
                Text('${index + 1}. $question'),
                TextField(
                  key: ValueKey('learning-answer-$index'),
                  controller: _answers[index],
                  readOnly: !editing || feedback != null,
                  minLines: 2,
                  maxLines: 5,
                  decoration: InputDecoration(labelText: '第 ${index + 1} 题作答'),
                ),
              ],
              if (feedback == null)
                Align(
                  alignment: Alignment.centerLeft,
                  child: ShellButton(
                    record.answers.isEmpty ? '提交作答并生成反馈' : '重新生成反馈',
                    key: const ValueKey('learning-feedback'),
                    kind: ShellButtonKind.primary,
                    onPressed: canLearn ? () => _learn('feedback') : null,
                  ),
                ),
            ],
          ),
        ],
        if (feedback != null) ...[
          const SizedBox(height: 16),
          _LearningCard(key: _result, title: '反馈', children: [SelectableText(feedback)]),
        ],
        if (memoryEnabled && remember != null)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Align(
              alignment: Alignment.centerRight,
              child: ShellButton(
                saved ? '已存为记忆' : '存为全局记忆',
                key: const ValueKey('learning-save-memory'),
                onPressed: editing && !saved ? () => _remember(record, remember) : null,
              ),
            ),
          ),
      ],
    );
  }
}

class _LearningCard extends StatelessWidget {
  const _LearningCard({super.key, required this.title, required this.children});
  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => CardSurface(
    child: Padding(
      padding: const EdgeInsets.all(18),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Semantics(header: true, child: Text(title, style: context.serif(context.text.titleMedium))),
          for (final child in children)
            Padding(padding: const EdgeInsets.only(top: 12), child: child),
        ],
      ),
    ),
  );
}

class _LearningError extends StatelessWidget {
  const _LearningError(this.message, {super.key, this.onRetry});
  final String message;
  final VoidCallback? onRetry;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Wrap(
      spacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Semantics(liveRegion: true, child: Text(message, style: TextStyle(color: context.colors.danger))),
        if (onRetry != null) TextButton(onPressed: onRetry, child: const Text('重试')),
      ],
    ),
  );
}

class LearningAssistantSettings extends StatefulWidget {
  const LearningAssistantSettings({super.key});

  @override
  State<LearningAssistantSettings> createState() => _LearningAssistantSettingsState();
}

class _LearningAssistantSettingsState extends State<LearningAssistantSettings> {
  late final _learning = LearningAssistant(AgentScope.read(context).backend);
  StreamSubscription<Json>? _events;
  String? _difficulty, _error;
  int _read = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_events != null) return;
    _events = _learning.changes.listen((_) => unawaited(_load()));
    unawaited(_load());
  }

  Future<void> _load() async {
    final read = ++_read;
    try {
      final result = await _learning.overview();
      if (!mounted || read != _read) return;
      setState(() {
        _difficulty = result.difficulty;
        _error = null;
      });
    } catch (error) {
      if (mounted && read == _read) {
        setState(() => _error = SessionRuntime.describeError(error));
      }
    }
  }

  @override
  void dispose() {
    _events?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_difficulty case final difficulty?) {
      return SettingsSeg<String>(
        '出题难度',
        key: const ValueKey('learning-difficulty'),
        value: difficulty,
        options: const [('basic', '基础'), ('standard', '标准'), ('advanced', '进阶')],
        save: (difficulty) async {
          await _learning.setDifficulty(difficulty);
          if (mounted) await _load();
        },
      );
    }
    if (_error case final error?) return _LearningError(error, onRetry: _load);
    return const LinearProgressIndicator(semanticsLabel: '正在读取学习助手设置');
  }
}
