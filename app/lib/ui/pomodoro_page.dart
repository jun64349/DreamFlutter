import 'dart:async';

import 'package:flutter/material.dart';
import 'package:pi_rpc/pi_rpc.dart' show Json;

import '../state/agent_controller.dart' show SessionRuntime;
import '../state/backend.dart';
import '../state/desktop_plugins.dart';
import '../state/memory_page_model.dart' show checkMemoryChange;
import '../theme.dart';
import 'agent_scope.dart';
import 'desktop_module_sidebar.dart';
import 'number_setting.dart';
import 'shell_widgets.dart';

const _timerDestination = 'timer';
const _reviewDestination = 'review';

class PomodoroPage extends StatefulWidget {
  const PomodoroPage({super.key});

  static Widget buildSidebar(BuildContext context) => const DesktopModuleSidebar(children: [
    DesktopModuleSidebarItem(
      destination: _timerDestination, icon: 'clock', label: '计时', isDefault: true,
    ),
    DesktopModuleSidebarItem(destination: _reviewDestination, icon: 'refresh', label: '专注回顾'),
  ]);

  @override
  State<PomodoroPage> createState() => _PomodoroPageState();
}

class PomodoroSettings extends StatefulWidget {
  const PomodoroSettings({super.key});

  @override
  State<PomodoroSettings> createState() => _PomodoroSettingsState();
}

abstract class _TimerViewState<T extends StatefulWidget> extends State<T> {
  late AgentBackend backend;
  StreamSubscription<Json>? _events;
  Json? snapshot;
  String? error;
  int _read = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final next = AgentScope.read(context).backend;
    if (_events != null && identical(next, backend)) return;
    _events?.cancel();
    backend = next;
    snapshot = null;
    _events = backend.events
        .where((e) => e['event'] == 'modules.changed' && e['id'] == 'pomodoro')
        .listen((_) => refresh());
    unawaited(refresh());
  }

  Future<void> refresh() async {
    final read = ++_read;
    try {
      final result = asJsonMap(
        await backend.call('modules.state', {'id': 'pomodoro'}),
      );
      if (mounted && read == _read) {
        setState(() {
          snapshot = result;
          error = null;
        });
      }
    } catch (e) {
      if (mounted && read == _read) {
        setState(() => error = SessionRuntime.describeError(e));
      }
    }
  }

  Widget pending() => error == null
      ? const Center(child: CircularProgressIndicator())
      : Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(error!),
            TextButton(onPressed: refresh, child: const Text('重试')),
          ],
        );

  @override
  void dispose() {
    _events?.cancel();
    super.dispose();
  }
}

class _PomodoroPageState extends _TimerViewState<PomodoroPage>
    with DesktopModuleSectionScroll<PomodoroPage> {
  final _timerAnchor = GlobalKey();
  final _reviewAnchor = GlobalKey();
  bool _changing = false, _reviewing = false, _saving = false, _saved = false;
  String? _review, _actionError;

  Future<void> _action(String action, [String? phase]) async {
    if (_changing) return;
    setState(() {
      _changing = true;
      _actionError = null;
    });
    try {
      await backend.call('modules.action', {
        'id': 'pomodoro',
        'action': action,
        'phase': ?phase,
      });
      if (mounted) await refresh();
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = SessionRuntime.describeError(e));
      }
    } finally {
      if (mounted) setState(() => _changing = false);
    }
  }

  Future<void> _requestReview() async {
    if (_reviewing) return;
    setState(() {
      _reviewing = true;
      _actionError = null;
    });
    try {
      final response = asJsonMap(
        await backend.call('modules.review', {
          'id': 'pomodoro',
        }, const Duration(seconds: 75)),
      );
      if (mounted) {
        setState(() {
          _review = response['text'] as String;
          _saved = false;
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = SessionRuntime.describeError(e));
      }
    } finally {
      if (mounted) setState(() => _reviewing = false);
    }
  }

  Future<void> _saveReview() async {
    if (_saving || _saved || _review == null || _reviewing) return;
    setState(() {
      _saving = true;
      _actionError = null;
    });
    try {
      final result = asJsonMap(
        await backend.call('memory.save', {
          'scope': 'global',
          'kind': 'background',
          'content': _review,
        }),
      );
      checkMemoryChange(result);
      if ((result['applied'] as List?)?.isNotEmpty != true) {
        throw StateError('回顾未能保存，请重试');
      }
      if (mounted) setState(() => _saved = true);
    } catch (e) {
      if (mounted) {
        setState(() => _actionError = SessionRuntime.describeError(e));
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final data = snapshot;
    if (data == null) return Center(child: pending());
    final status = data['status'] as String;
    final focus = data['phase'] == 'focus';
    final running = status == 'running', paused = status == 'paused';
    final phaseName = focus ? '专注' : '休息';
    final heading = switch (status) {
      'running' => '$phaseName中',
      'paused' => '$phaseName已暂停',
      'completed' => '$phaseName已结束',
      _ => '准备$phaseName',
    };
    final nextPhase = status == 'completed'
        ? (focus ? 'break' : 'focus')
        : data['phase'] as String;
    final agent = AgentScope.of(context);
    final plugins = agent.desktopPlugins;
    final destination = agent.desktopModuleDestination;
    revealModuleSection(DesktopModuleView.pomodoro, destination == _reviewDestination ? _reviewAnchor :
        destination == _timerDestination ? _timerAnchor : null);
    return ListView(
      padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 32),
      children: [
        Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 600),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text('番茄钟', style: context.serif(context.text.headlineMedium)),
                const SizedBox(height: 20),
                SizedBox(key: _timerAnchor),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 30,
                  ),
                  decoration: BoxDecoration(
                    color: context.colors.card,
                    border: Border.all(color: context.colors.border),
                    borderRadius: BorderRadius.circular(18),
                  ),
                  child: Column(
                    children: [
                      Semantics(
                        liveRegion: true,
                        child: Text(
                          heading,
                          key: const ValueKey('pomodoro-status'),
                        ),
                      ),
                      _Countdown(
                        endsAt: running ? data['endsAt'] as int? : null,
                        remainingMs: data['remainingMs'] as int,
                      ),
                      const SizedBox(height: 12),
                      Wrap(
                        alignment: WrapAlignment.center,
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          ShellButton(
                            running
                                ? '暂停'
                                : paused
                                ? '继续'
                                : nextPhase == 'break'
                                ? '开始休息'
                                : '开始专注',
                            key: const ValueKey('pomodoro-primary'),
                            kind: ShellButtonKind.primary,
                            onPressed: _changing
                                ? null
                                : () => running
                                      ? _action('pause')
                                      : paused
                                      ? _action('resume')
                                      : _action('start', nextPhase),
                          ),
                          if (running || paused)
                            ShellButton(
                              '重置',
                              onPressed: _changing
                                  ? null
                                  : () => _action('reset'),
                            ),
                          if (!running && !paused)
                            ShellButton(
                              nextPhase == 'focus' ? '开始休息' : '开始专注',
                              onPressed: _changing
                                  ? null
                                  : () => _action(
                                      'start',
                                      nextPhase == 'focus' ? 'break' : 'focus',
                                    ),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 16),
                SizedBox(key: _reviewAnchor),
                Wrap(
                  key: const ValueKey('pomodoro-review-section'),
                  alignment: WrapAlignment.spaceBetween,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  spacing: 12,
                  children: [
                    Text(
                      '已完成 ${data['completedFocus']} 次专注',
                      style: context.text.bodyMedium,
                    ),
                    ShellButton(
                      _reviewing ? '正在回顾…' : '用模型回顾',
                      small: true,
                      key: const ValueKey('pomodoro-review'),
                      onPressed: _reviewing || _saving ? null : _requestReview,
                    ),
                  ],
                ),
                if (_review != null) ...[
                  const SizedBox(height: 12),
                  SelectableText(_review!),
                  ListenableBuilder(
                    listenable: plugins,
                    builder: (_, _) => plugins.active('memory')
                        ? Align(
                            alignment: Alignment.centerRight,
                            child: TextButton(
                              onPressed: _saved || _saving || _reviewing
                                  ? null
                                  : _saveReview,
                              child: Text(_saved ? '已存为记忆' : '存为全局记忆'),
                            ),
                          )
                        : const SizedBox.shrink(),
                  ),
                ],
                if (_actionError != null || error != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      _actionError ?? error!,
                      style: TextStyle(color: context.colors.danger),
                    ),
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }
}

// Only the digits rebuild when the displayed second changes. The backend owns the deadline.
class _Countdown extends StatefulWidget {
  const _Countdown({required this.endsAt, required this.remainingMs});
  final int? endsAt;
  final int remainingMs;
  @override
  State<_Countdown> createState() => _CountdownState();
}

class _CountdownState extends State<_Countdown> {
  Timer? _timer;
  int get _remaining => widget.endsAt == null
      ? widget.remainingMs
      : widget.endsAt! - DateTime.now().millisecondsSinceEpoch;
  void _schedule() {
    _timer?.cancel();
    final ms = _remaining;
    if (widget.endsAt == null || ms <= 0) return;
    _timer = Timer(Duration(milliseconds: (ms - 1) % 1000 + 1), () {
      if (mounted) {
        setState(() {});
        _schedule();
      }
    });
  }

  @override
  void initState() {
    super.initState();
    _schedule();
  }

  @override
  void didUpdateWidget(_Countdown old) {
    super.didUpdateWidget(old);
    if (old.endsAt != widget.endsAt) _schedule();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final seconds = (_remaining.clamp(0, 86400000) / 1000).ceil();
    final label =
        '${(seconds ~/ 60).toString().padLeft(2, '0')}:${(seconds % 60).toString().padLeft(2, '0')}';
    return FittedBox(
      fit: BoxFit.scaleDown,
      child: Text(
        label,
        key: const ValueKey('pomodoro-clock'),
        style: context
            .serif(context.text.displayLarge)
            .copyWith(
              fontSize: 72,
              fontFeatures: const [FontFeature.tabularFigures()],
            ),
      ),
    );
  }
}

class _PomodoroSettingsState extends _TimerViewState<PomodoroSettings> {
  @override
  Widget build(BuildContext context) {
    final data = snapshot;
    if (data == null) return pending();
    Widget minutes(
      String key,
      String title,
      int fallback,
      int maximum,
      List<int> presets,
    ) => PresetNumberSetting(
      key: ValueKey('pomodoro-$key'),
      label: title,
      value: '${data[key]}',
      defaultValue: fallback,
      unit: '分钟',
      presets: presets,
      validator: (text) {
        final n = int.tryParse(text);
        return n == null || n < 1 || n > maximum
            ? '请输入 1 到 $maximum 之间的整数'
            : null;
      },
      save: (value) async {
        await backend.call('modules.settings', {
          'id': 'pomodoro',
          key: int.parse(value),
        });
        if (mounted) await refresh();
      },
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        minutes('focusMinutes', '专注时长', 25, 120, [15, 25, 45, 60]),
        const Divider(height: 1),
        minutes('breakMinutes', '休息时长', 5, 60, [3, 5, 10, 15]),
        if (error != null)
          Text(error!, style: TextStyle(color: context.colors.danger)),
      ],
    );
  }
}
