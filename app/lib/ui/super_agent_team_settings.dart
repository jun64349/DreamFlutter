import 'dart:async';

import 'package:flutter/material.dart';
import 'package:pi_rpc/pi_rpc.dart';

import '../state/agent_controller.dart';
import '../theme.dart';
import 'agent_scope.dart';
import 'craft_surface.dart';
import 'settings_controls.dart';
import 'shell_widgets.dart' show ShellButton, ShellButtonKind, ShellSectionLabel;

const _teamId = 'super-agent-team';
const _roles = {
  'router': '总协调',
  'worker': '执行者',
  'research': '研究任务',
  'coding': '编程任务',
};
const _effortLabels = {
  'off': '关闭',
  'minimal': '极低',
  'low': '低',
  'medium': '中',
  'high': '高',
  'xhigh': '很高',
  'max': '最高',
};
const _roundOptions = {
  12: '12 轮',
  24: '24 轮',
  36: '36 轮',
  48: '48 轮',
  60: '60 轮',
};
const _parallelOptions = {
  1: '1 个',
  2: '2 个',
  3: '3 个',
  4: '4 个',
};
const _budgetPresets = [
  (null, '自动'),
  (32768, '32k'),
  (65536, '64k'),
  (131072, '128k'),
];
const _minContextBudget = 2;
const _maxSafeInteger = 9007199254740991;

TextStyle? _figures(TextStyle? style) =>
    style?.copyWith(fontFeatures: AppTokens.numberFeatures);

String _formatWindow(int tokens) {
  if (tokens >= 1000 && tokens % 1024 == 0) return '${tokens ~/ 1024}k';
  if (tokens >= 1000) return '${(tokens / 1000).round()}k';
  return '$tokens';
}

typedef _ModelMeta = ({
  String label,
  List<String> efforts,
  int window,
  bool supportsImages,
});

class _TeamSettings {
  _TeamSettings.fromJson(Json response)
    : profiles = asJsonMap(response['profiles']),
      defaults = asJsonMap(response['defaults']),
      limits = asJsonMap(response['limits']),
      models = {
        for (final model in jsonRows(response['models']))
          model['id'] as String: (
            label: model['label'] as String,
            efforts: (model['reasoningEfforts'] as List).cast<String>(),
            window: model['contextWindow'] as int,
            supportsImages: model['supportsImages'] == true,
          ),
      } {
    if (response['version'] != 1 ||
        response['models'] is! List ||
        _roles.keys.any((role) => profiles[role] is! Map)) {
      throw const FormatException('当前后台未提供团队模型设置');
    }
  }

  final Json profiles, defaults, limits;
  final Map<String, _ModelMeta> models;

  int get workerMaxRounds => (limits['workerMaxRounds'] as int?) ?? 24;
  int get maxParallel => (limits['maxParallel'] as int?) ?? 2;
}

class SuperAgentTeamSettings extends StatefulWidget {
  const SuperAgentTeamSettings({super.key});

  @override
  State<SuperAgentTeamSettings> createState() => _SuperAgentTeamSettingsState();
}

class _SuperAgentTeamSettingsState extends State<SuperAgentTeamSettings> {
  AgentBackend? _backend;
  StreamSubscription<Json>? _events;
  _TeamSettings? _settings;
  int _readGeneration = 0;
  bool _refreshAfterSave = false;

  String _role = 'router';
  final _budgetController = TextEditingController();
  final _drafts = <String, Json>{};
  final _limitsDraft = <String, int>{};
  bool _saving = false, _saved = false, _validate = false;
  String? _loadError, _saveError;

  Json get _draft => _drafts[_role] ?? const {};
  Json get _profile => asJsonMap(_settings?.profiles[_role]);
  bool get _inheritsWorker => _role == 'research' || _role == 'coding';
  Json get _worker =>
      _inheritsWorker ? asJsonMap(_settings?.profiles['worker']) : const {};
  String get _inheritLabel => _inheritsWorker ? '继承执行者' : '继承平台';
  String get _autoLabel => _inheritsWorker ? _inheritLabel : '自动';

  Object? _storedValue(String field) =>
      field == 'contextTokens' ? '${_profile[field] ?? ''}' : _profile[field];

  Object? _value(String field) =>
      _draft.containsKey(field) ? _draft[field] : _storedValue(field);

  String? get _workerModel => _worker['model'] as String?;
  String? get _inheritedModel =>
      _workerModel ??
      _settings?.defaults[_role == 'router' ? 'router' : 'worker'] as String?;

  String? get _chosenModel => _value('model') as String?;
  String? get _chosenEffort => _value('reasoningEffort') as String?;
  String? get _inheritedEffort => _worker['reasoningEffort'] as String?;
  int? get _inheritedBudget => _worker['contextTokens'] as int?;
  String get _budgetText => _value('contextTokens') as String;
  int? get _budget => int.tryParse(_budgetText.trim(), radix: 10);
  bool get _invalidBudgetInput {
    final budget = _budget;
    return _budgetText.trim().isNotEmpty &&
        (budget == null || budget < _minContextBudget || budget > _maxSafeInteger);
  }

  _ModelMeta? get _model => _settings!.models[_chosenModel ?? _inheritedModel];

  String? get _modelError {
    if (_model != null) return null;
    if (_chosenModel != null) return '请选择仍可用的模型';
    if (_workerModel != null) return '继承的执行者模型已不可用，请更换模型';
    return null;
  }

  String? get _effortError {
    final selected = _chosenEffort ?? _inheritedEffort;
    final efforts = _model?.efforts;
    return selected != null && efforts != null && !efforts.contains(selected)
        ? '当前模型不支持此思考深度，请重新选择'
        : null;
  }

  String? get _budgetError {
    if (_budget == 1) return '预算至少为 2 token，留空可沿用设置';
    if (_invalidBudgetInput) return '请输入正整数，或留空以继承';
    final budget = _budget ?? _inheritedBudget;
    if (budget != null && _model == null) return '请先选择可用模型';
    final limit = _model?.window ?? 0;
    if (budget != null && limit > 0 && budget > limit) {
      return '当前模型最多支持 $limit token';
    }
    return null;
  }

  int get _chosenMaxRounds =>
      _limitsDraft['workerMaxRounds'] ?? _settings?.workerMaxRounds ?? 24;
  int get _chosenMaxParallel =>
      _limitsDraft['maxParallel'] ?? _settings?.maxParallel ?? 2;
  bool get _hasChanges => _draft.isNotEmpty || _limitsDraft.isNotEmpty;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final backend = AgentScope.of(context).backend;
    if (identical(backend, _backend)) return;
    _events?.cancel();
    _backend = backend;
    _settings = null;
    _drafts.clear();
    _limitsDraft.clear();
    _loadError = _saveError = null;
    _saving = _saved = _validate = _refreshAfterSave = false;
    _events = backend.events.listen((event) {
      final name = event['event'];
      if (name == 'gateway.changed' ||
          name == 'settings.changed' ||
          (name == 'modules.team.event' &&
              event['id'] == _teamId &&
              asJsonMap(event['record'])['type'] == 'settings.changed')) {
        unawaited(_load());
      }
    });
    unawaited(_load());
  }

  Future<void> _load() async {
    if (_saving) {
      _refreshAfterSave = true;
      return;
    }
    final generation = ++_readGeneration;
    try {
      final settings = _TeamSettings.fromJson(
        asJsonMap(await _backend!.call('modules.settings', {'id': _teamId})),
      );
      if (!mounted || generation != _readGeneration) return;
      setState(() {
        _settings = settings;
        _loadError = null;
        _syncBudget();
      });
    } catch (error) {
      if (!mounted || generation != _readGeneration) return;
      setState(() => _loadError = SessionRuntime.describeError(error));
    }
  }

  void _syncBudget() {
    final text = _budgetText;
    if (_budgetController.text != text) _budgetController.text = text;
  }

  void _selectRole(String role) {
    if (_role == role || _saving) return;
    setState(() {
      _role = role;
      _saved = _validate = false;
      _saveError = null;
      _syncBudget();
    });
  }

  void _edit(String field, Object? value) {
    if (_saving) return;
    setState(() {
      final draft = _drafts.putIfAbsent(_role, () => {});
      if (value == _storedValue(field)) {
        draft.remove(field);
      } else {
        draft[field] = value;
      }
      _saved = false;
      _saveError = null;
    });
  }

  void _editLimit(String key, int value) {
    if (_saving || _settings == null) return;
    final stored = key == 'workerMaxRounds'
        ? _settings!.workerMaxRounds
        : _settings!.maxParallel;
    setState(() {
      if (value == stored) {
        _limitsDraft.remove(key);
      } else {
        _limitsDraft[key] = value;
      }
      _saved = false;
      _saveError = null;
    });
  }

  void _applyBudgetPreset(int? value) {
    if (_saving) return;
    final text = value == null ? '' : '$value';
    _budgetController.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
    _edit('contextTokens', text);
  }

  Future<void> _save() async {
    if (_saving || !_hasChanges) return;
    final backend = _backend!;
    final role = _role;
    final hasProfilePatch = _draft.isNotEmpty;
    Json? patch;
    if (hasProfilePatch) {
      setState(() => _validate = true);
      if (_invalidBudgetInput) return;
      patch = {
        ..._draft,
        if (_draft.containsKey('contextTokens')) 'contextTokens': _budget,
      };
      // Core allows clearing stale settings even if another value is still invalid.
      final clearsOnly = patch.values.every((value) => value == null);
      if (!clearsOnly &&
          (_modelError != null || _effortError != null || _budgetError != null)) {
        return;
      }
    }
    _readGeneration++;
    setState(() {
      _saving = true;
      _saveError = null;
    });
    try {
      final payload = <String, Object?>{
        'id': _teamId,
        if (hasProfilePatch) 'profile': role,
        if (hasProfilePatch) 'patch': patch,
        if (_limitsDraft.isNotEmpty) 'limits': {..._limitsDraft},
      };
      final settings = _TeamSettings.fromJson(
        asJsonMap(await backend.call('modules.settings', payload)),
      );
      if (!mounted || !identical(backend, _backend)) return;
      setState(() {
        _settings = settings;
        if (hasProfilePatch) _drafts.remove(role);
        _limitsDraft.clear();
        _loadError = null;
        _saved = true;
        _validate = false;
        _syncBudget();
      });
    } catch (error) {
      if (!mounted || !identical(backend, _backend)) return;
      setState(() => _saveError = SessionRuntime.describeError(error));
    } finally {
      if (mounted && identical(backend, _backend)) {
        final refresh = _refreshAfterSave;
        setState(() => _saving = _refreshAfterSave = false);
        if (refresh) unawaited(_load());
      }
    }
  }

  @override
  void dispose() {
    _events?.cancel();
    _budgetController.dispose();
    super.dispose();
  }

  Widget _status(String message, {bool error = false}) => Semantics(
    liveRegion: true,
    child: Text(
      message,
      style: TextStyle(
        color: error ? context.colors.danger : context.colors.muted,
      ),
    ),
  );

  ({String summary, bool warning}) _roleSummary(
    _TeamSettings settings,
    String roleKey,
  ) {
    final inherits = roleKey == 'research' || roleKey == 'coding';
    final profile = asJsonMap(settings.profiles[roleKey]);
    final worker = inherits ? asJsonMap(settings.profiles['worker']) : const {};
    final draft = _drafts[roleKey] ?? const {};
    final modelId =
        (draft.containsKey('model')
            ? draft['model']
            : profile['model']) as String? ??
        worker['model'] as String? ??
        settings.defaults[roleKey == 'router' ? 'router' : 'worker'] as String?;
    final meta = settings.models[modelId];
    final effort =
        (draft.containsKey('reasoningEffort')
            ? draft['reasoningEffort']
            : profile['reasoningEffort']) as String? ??
        worker['reasoningEffort'] as String?;
    final budgetObj = draft.containsKey('contextTokens')
        ? int.tryParse((draft['contextTokens'] as String? ?? '').trim())
        : (profile['contextTokens'] as int? ?? worker['contextTokens'] as int?);
    final badEffort =
        effort != null && meta != null && !meta.efforts.contains(effort);
    final badBudget =
        budgetObj != null && (meta == null || budgetObj > meta.window);
    final warning = meta == null || badEffort || badBudget;
    final modelText = meta == null
        ? '未可用'
        : '${meta.label} (${_formatWindow(meta.window)})';
    final effortText =
        effort == null ? null : (_effortLabels[effort] ?? effort);
    final summary = [
      '模型 · $modelText',
      ?effortText,
      if (budgetObj != null) '预算 ${_formatWindow(budgetObj)}',
    ].join(' · ');
    return (summary: summary, warning: warning);
  }

  @override
  Widget build(BuildContext context) {
    final agent = AgentScope.of(context);
    final colors = context.colors;
    final settings = _settings;
    final loadError = _loadError;
    if (settings == null && loadError == null) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 16),
        child: _status('正在读取团队设置…'),
      );
    }
    final model = settings == null ? null : _model;
    final inheritedModel =
        settings?.models[_inheritedModel]?.label ??
        (_inheritedModel == null ? null : '暂不可用');
    final inheritedEffort = _effortLabels[_inheritedEffort] ?? _inheritedEffort;
    final inheritedBudget = _inheritedBudget;
    final budgetOverflow =
        _budget != null && _model != null && _budget! > _model!.window;
    final showBudgetError =
        _budgetError != null && (_validate || budgetOverflow);

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const ShellSectionLabel('工作区布局', top: 4),
        SettingRow(
          '总协调对话位置',
          child: V1Seg<String>(
            key: const ValueKey('team-dock-seg'),
            value: agent.teamChatDock,
            options: const [('right', '右侧边栏'), ('bottom', '下方停靠')],
            onChanged: (value) => unawaited(agent.setTeamChatDock(value)),
          ),
        ),
        if (loadError != null)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Wrap(
              spacing: 12,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                _status('未能读取团队设置：$loadError', error: true),
                ShellButton('重试', onPressed: _saving ? null : _load),
              ],
            ),
          ),
        if (settings != null) ...[
          const ShellSectionLabel('角色分工', top: 12),
          Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: LayoutBuilder(
              builder: (context, box) {
                final twoCols = box.maxWidth >= 460;
                final tileW =
                    twoCols ? (box.maxWidth - 8) / 2 : box.maxWidth;
                return Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final entry in _roles.entries)
                      Builder(
                        builder: (context) {
                          final active = entry.key == _role;
                          final info = _roleSummary(settings, entry.key);
                          return SizedBox(
                            width: tileW,
                            child: Material(
                              color: active
                                  ? Color.alphaBlend(
                                      colors.accentSoft,
                                      colors.card,
                                    )
                                  : colors.sunk,
                              shape: craftSurfaceShape(
                                context,
                                radius: 10,
                                borderColor: info.warning
                                    ? colors.danger.withValues(alpha: 0.6)
                                    : active
                                    ? colors.accent.withValues(alpha: 0.7)
                                    : colors.border,
                                engraved: active,
                              ),
                              clipBehavior: Clip.antiAlias,
                              child: InkWell(
                                onTap: _saving
                                    ? null
                                    : () => _selectRole(entry.key),
                                child: Padding(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 12,
                                    vertical: 9,
                                  ),
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Row(
                                        children: [
                                          Expanded(
                                            child: Text(
                                              entry.value,
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                              style: context.text.titleSmall
                                                  ?.copyWith(
                                                    color: active
                                                        ? colors.accent
                                                        : colors.ink,
                                                  ),
                                            ),
                                          ),
                                          if (info.warning)
                                            Container(
                                              width: 6,
                                              height: 6,
                                              decoration: BoxDecoration(
                                                color: colors.danger,
                                                shape: BoxShape.circle,
                                              ),
                                            ),
                                        ],
                                      ),
                                      const SizedBox(height: 3),
                                      Text(
                                        info.summary,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: _figures(
                                          context.text.bodySmall,
                                        )?.copyWith(
                                          color: info.warning
                                              ? colors.danger
                                              : colors.muted,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          );
                        },
                      ),
                  ],
                );
              },
            ),
          ),
          SettingRow(
            '角色',
            child: Semantics(
              label: '角色',
              child: SettingMenu(
                key: const ValueKey('team-role'),
                value: _role,
                choices: _roles,
                onSelected: _selectRole,
                enabled: !_saving,
              ),
            ),
          ),
          SettingRow(
            '模型',
            desc: _modelError,
            descWarn: true,
            child: Semantics(
              label: '模型',
              child: SettingMenu<String?>(
                key: const ValueKey('team-model'),
                value: _chosenModel,
                choices: {
                  null: _inheritLabel,
                  for (final entry in settings.models.entries)
                    entry.key: entry.value.label,
                },
                itemMeta: {
                  for (final entry in settings.models.entries)
                    entry.key: entry.value.supportsImages
                        ? '${_formatWindow(entry.value.window)} · 视觉'
                        : _formatWindow(entry.value.window),
                },
                label: _chosenModel == null
                    ? inheritedModel == null
                          ? _inheritLabel
                          : '$_inheritLabel · $inheritedModel'
                    : model?.label ?? '暂不可用',
                onSelected: (value) => _edit('model', value),
                enabled: !_saving,
              ),
            ),
          ),
          SettingRow(
            '思考深度',
            desc: _effortError,
            descWarn: true,
            child: Semantics(
              label: '思考深度',
              child: SettingMenu<String?>(
                key: const ValueKey('team-effort'),
                value: _chosenEffort,
                choices: {
                  null: _autoLabel,
                  for (final effort in model?.efforts ?? const <String>[])
                    effort: _effortLabels[effort] ?? effort,
                },
                label: _chosenEffort == null
                    ? inheritedEffort == null
                          ? _autoLabel
                          : '$_inheritLabel · $inheritedEffort'
                    : _effortLabels[_chosenEffort] ?? _chosenEffort,
                onSelected: (value) => _edit('reasoningEffort', value),
                enabled: !_saving,
              ),
            ),
          ),
          SettingRow(
            '上下文预算',
            desc: model == null ? null : '当前模型窗口上限 ${_formatWindow(model.window)}',
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              mainAxisSize: MainAxisSize.min,
              children: [
                SizedBox(
                  width: 240,
                  child: Semantics(
                    label: '上下文预算',
                    child: TextField(
                      key: const ValueKey('team-context-budget'),
                      controller: _budgetController,
                      readOnly: _saving,
                      keyboardType: TextInputType.number,
                      textAlign: TextAlign.right,
                      style: const TextStyle(
                        fontSize: 13,
                        fontFeatures: AppTokens.numberFeatures,
                      ),
                      decoration: InputDecoration(
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 6,
                        ),
                        fillColor: colors.sunk,
                        hintText: inheritedBudget == null
                            ? _autoLabel
                            : '$_inheritLabel · $inheritedBudget',
                        suffixText: 'token',
                        errorText: showBudgetError ? _budgetError : null,
                        errorMaxLines: 2,
                      ),
                      onChanged: (value) => _edit('contextTokens', value),
                      onSubmitted: (_) => _save(),
                    ),
                  ),
                ),
                const SizedBox(height: 6),
                Wrap(
                  spacing: 6,
                  runSpacing: 4,
                  alignment: WrapAlignment.end,
                  children: [
                    for (final (preset, presetLabel) in _budgetPresets)
                      if (preset == null ||
                          model == null ||
                          preset <= model.window)
                        ShellButton(
                          presetLabel,
                          key: ValueKey('team-budget-preset-$presetLabel'),
                          small: true,
                          kind: ((preset == null && _budgetText.trim().isEmpty) ||
                                  (preset != null && _budget == preset))
                              ? ShellButtonKind.normal
                              : ShellButtonKind.ghost,
                          onPressed: _saving
                              ? null
                              : () => _applyBudgetPreset(preset),
                        ),
                  ],
                ),
              ],
            ),
          ),
          const ShellSectionLabel('执行边界', top: 12),
          SettingRow(
            '单任务最大轮次',
            child: Semantics(
              label: '单任务最大轮次',
              child: SettingMenu<int>(
                key: const ValueKey('team-limit-rounds'),
                value: _chosenMaxRounds,
                choices: {
                  ..._roundOptions,
                  if (!_roundOptions.containsKey(_chosenMaxRounds))
                    _chosenMaxRounds: '$_chosenMaxRounds 轮',
                },
                onSelected: (v) => _editLimit('workerMaxRounds', v),
                enabled: !_saving,
              ),
            ),
          ),
          SettingRow(
            '最大并行工位',
            child: Semantics(
              label: '最大并行工位',
              child: SettingMenu<int>(
                key: const ValueKey('team-limit-parallel'),
                value: _chosenMaxParallel,
                choices: {
                  ..._parallelOptions,
                  if (!_parallelOptions.containsKey(_chosenMaxParallel))
                    _chosenMaxParallel: '$_chosenMaxParallel 个',
                },
                onSelected: (v) => _editLimit('maxParallel', v),
                enabled: !_saving,
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 12),
            child: Wrap(
              spacing: 12,
              runSpacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                ShellButton(
                  '保存',
                  key: const ValueKey('team-settings-save'),
                  kind: ShellButtonKind.primary,
                  onPressed: _saving || !_hasChanges ? null : _save,
                ),
                if (_saving)
                  _status('正在保存…')
                else if (_saveError case final error?)
                  _status('未保存：$error', error: true)
                else if (_saved)
                  _status('已保存'),
              ],
            ),
          ),
        ],
      ],
    );
  }
}
