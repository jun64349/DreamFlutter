import 'dart:async';

import 'package:flutter/material.dart';
import 'package:pi_rpc/pi_rpc.dart' show Json;

import '../state/agent_controller.dart' show SessionRuntime;
import '../state/backend.dart';
import '../theme.dart';
import 'shell_widgets.dart';

/// The backend has already checked these actions and couldn't establish their outcome.
class ButterflyRecovery extends StatefulWidget {
  const ButterflyRecovery({super.key, required this.backend});
  final AgentBackend backend;
  @override
  State<ButterflyRecovery> createState() => _ButterflyRecoveryState();
}

class _ButterflyRecoveryState extends State<ButterflyRecovery> {
  StreamSubscription<Json>? _events;
  List<Json> _items = [];
  String? _error, _saving;
  int _read = 0;

  @override
  void initState() {
    super.initState();
    _events = widget.backend.events
        .where((event) => event['event'] == 'butterfly.recovery.changed')
        .listen((_) => unawaited(_load()));
    unawaited(_load());
  }

  Future<void> _load() async {
    final revision = ++_read;
    try {
      final data = asJsonMap(await widget.backend.call('butterfly.recovery'));
      if (mounted && revision == _read) {
        setState(() {
          _items = (data['items'] as List).map(asJsonMap).toList();
          _error = null;
        });
      }
    } catch (e) {
      if (mounted && revision == _read) {
        setState(() => _error = SessionRuntime.describeError(e));
      }
    }
  }

  Future<void> _resolve(String id, String outcome) async {
    if (_saving != null) return;
    setState(() => _saving = id);
    try {
      await widget.backend.call('butterfly.resolveRecovery', {
        'id': id,
        'outcome': outcome,
      });
      if (mounted) await _load();
    } catch (e) {
      if (mounted) setState(() => _error = SessionRuntime.describeError(e));
    } finally {
      if (mounted) setState(() => _saving = null);
    }
  }

  @override
  void dispose() {
    _events?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    if (_items.isEmpty && _error == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('待核对的蝶君操作', style: context.text.titleSmall),
          for (final item in _items)
            Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SelectableText('${item['tool']} · ${item['reason']}'),
                if (item['action'] case final String action
                    when action.isNotEmpty)
                  SelectableText(action),
                Wrap(
                  spacing: 8,
                  children: [
                    ShellButton(
                      '已执行',
                      small: true,
                      onPressed: _saving != null
                          ? null
                          : () => _resolve(item['id'] as String, 'completed'),
                    ),
                    ShellButton(
                      '未执行',
                      small: true,
                      onPressed: _saving != null
                          ? null
                          : () =>
                                _resolve(item['id'] as String, 'not_executed'),
                    ),
                  ],
                ),
              ],
            ),
          if (_error case final error?)
            Wrap(
              children: [
                Text(error, style: TextStyle(color: context.colors.danger)),
                TextButton(onPressed: _load, child: const Text('重新读取')),
              ],
            ),
        ],
      ),
    );
  }
}
