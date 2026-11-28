import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data' show Endian;
import 'dart:ui' as ui;

import 'package:dreamflutter/state/super_agent_team.dart';
import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/common.dart' show memoryImageOf;
import 'package:dreamflutter/ui/keys.dart';
import 'package:dreamflutter/ui/markdown_view.dart' show ReplyMarkdown;
import 'package:dreamflutter/ui/message_widgets.dart' show ChatRowView, ConversationUserText;
import 'package:dreamflutter/ui/motion.dart';
import 'package:dreamflutter/ui/team_chat.dart';
// The selector's platform interface is the native dialog test seam.
// ignore: depend_on_referenced_packages
import 'package:file_selector_platform_interface/file_selector_platform_interface.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 'fake_backend.dart';

const _input = ValueKey('team-chat-input');
const _send = ValueKey('team-chat-send');
const _body = ValueKey('team-chat-record-body');

void main() {
  for (final dock in ['right', 'bottom']) {
    testWidgets('aligns short user bubbles and the reply in the $dock dock', (tester) async {
      final team = await _start(tester, FakeBackend(), state: {
        'cursor': 3,
        'messages': [
          _message('u1', 1, '重新试一次'),
          _message('u2', 2, '再试试'),
          _message('r1', 3, '我会重新核对。', role: 'router'),
        ],
      });
      await _render(
        tester,
        Align(
          alignment: dock == 'right' ? Alignment.centerRight : Alignment.bottomCenter,
          child: SizedBox(
            width: dock == 'right' ? 300 : 720,
            height: dock == 'right' ? null : 380,
            child: TeamChat(controller: team, docked: true, dockMode: dock),
          ),
        ),
        brightness: dock == 'right' ? Brightness.light : Brightness.dark,
      );

      final log = tester.getRect(find.byKey(const ValueKey('team-chat-log')));
      final bubbles = find.byType(ConversationUserText);
      expect(bubbles, findsNWidgets(2));
      for (final bubble in [bubbles.at(0), bubbles.at(1)]) {
        final rect = tester.getRect(bubble);
        expect(rect.right, closeTo(log.right - 14, 0.1));
        expect(rect.width, lessThan(log.width / 2));
      }

      final reply = find.byKey(const ValueKey('team-chat-message-r1'));
      final mark = tester.getRect(find.descendant(of: reply, matching: find.byType(ButterflyMark)));
      final body = tester.getRect(find.descendant(of: reply, matching: find.byType(ReplyMarkdown)));
      expect(mark.center.dx, closeTo(log.left + 14 + 11, 0.1));
      expect(mark.center.dy, closeTo(body.top + 13, 0.1));
      expect(body.left, closeTo(log.left + 14 + ChatRowView.replyGutter, 0.1));
      expect(tester.takeException(), isNull);
    });
  }

  testWidgets('omits the adjacent question citation and keeps an older question accessible', (tester) async {
    final backend = FakeBackend();
    final olderQuestion = _message('u1', 1, '第一次请核对。');
    final reply = {
      ..._message('r1', 3, ' \n', role: 'router'),
      'state': 'streaming',
      'turnId': 'turn-1',
      'sourceMessageIds': ['u2'],
    };
    final team = await _start(tester, backend, state: {
      'cursor': 3,
      'messages': [olderQuestion, _message('u2', 2, '重新试一次'), reply],
    }, action: (request) {
      expect(request['messageId'], 'u1');
      return {'version': 1, 'message': olderQuestion};
    });
    await _render(tester, TeamChat(controller: team, docked: true));

    expect(find.text('等总协调回复…'), findsOneWidget);
    expect(find.text('回复中…'), findsNothing);
    expect(find.text('查看原提问'), findsNothing);
    expect(find.byType(StreamingCaret), findsNothing);

    backend.push(_update(4, {...reply, 'progress': {'phase': 'reasoning'}}));
    await tester.pumpAndSettle();
    expect(find.text('总协调正在思考…'), findsOneWidget);
    expect(find.text('等总协调回复…'), findsNothing);

    backend.push(_update(5, {
      ...reply,
      'text': '我已经重新',
      'progress': {'phase': 'replying'},
    }));
    await tester.pumpAndSettle();
    expect(find.text('总协调正在思考…'), findsNothing);
    expect(find.byType(StreamingCaret), findsOneWidget);
    expect(find.text('查看原提问'), findsNothing);

    backend.push(_update(6, {
      ...reply,
      'text': '我已经重新',
      'progress': {'phase': 'tool', 'tool': 'team_status'},
    }));
    await tester.pumpAndSettle();
    expect(find.text('我已经重新', findRichText: true), findsOneWidget);
    expect(find.text('正在查询团队进度…'), findsOneWidget);
    expect(find.byType(StreamingCaret), findsNothing);

    backend.push(_update(7, {
      ...reply,
      'text': '我已经重新核对。',
      'state': 'completed',
      'sourceMessageIds': ['u2', 'u1'],
    }));
    await tester.pumpAndSettle();
    expect(find.text('正在查询团队进度…'), findsNothing);
    expect(find.byType(StreamingCaret), findsNothing);
    expect(find.text('查看原提问'), findsOneWidget);
    await _openRecord(tester, 'team-chat-original-u1', '第一次请核对。');
  });

  testWidgets(
    'asks during execution and preserves the draft until the real receipt',
    (tester) async {
      final backend = FakeBackend();
      final task = {
        'id': 't1',
        'title': '核对依赖',
        'status': 'running',
        'sourceMessageId': 'u1',
      };
      final original = _message('w1', 2, '执行者的进度原文', role: 'worker');
      final artifact = {
        'id': 'a1',
        'taskId': 't1',
        'attemptId': 'x1',
        'name': '检查结论.txt',
        'version': 1,
      };
      final receipt = Completer<Json>();
      final sends = <Json>[];
      final team = await _start(
        tester,
        backend,
        state: {
          'cursor': 3,
          'tasks': [task],
          'attempts': [
            {'id': 'x1', 'taskId': 't1', 'status': 'running'},
          ],
          'messages': [
            _message('u1', 1, '请核对依赖'),
            {...original, 'taskId': 't1', 'attemptId': 'x1'},
            {
              ..._message('r1', 3, '仍在核对', role: 'router'),
              'sourceMessageIds': ['w1'],
            },
          ],
          'artifacts': [artifact],
        },
        action: (request) {
          switch (request['action']) {
            case 'message':
              expect(request['messageId'], 'w1');
              return {'version': 1, 'message': original};
            case 'artifact':
              expect(request['artifactId'], 'a1');
              return _fileRecord('artifact', artifact, '版本化成果正文');
            case 'send':
              sends.add(request);
              if (sends.length == 1) {
                throw CoreException('busy', '总协调稍后才能收件。');
              }
              return receipt.future;
            default:
              throw StateError('unexpected action: ${request['action']}');
          }
        },
      );

      var openedTask = '';
      var openedSettings = false;
      await _render(
        tester,
        TeamChat(
          controller: team,
          onOpenTask: (id) => openedTask = id,
          onOpenSettings: () => openedSettings = true,
        ),
      );
      final inputRight = tester.getRect(find.byKey(_input)).right;
      final sendRight = tester.getRect(find.byKey(_send)).right;
      expect(sendRight, closeTo(inputRight, 1), reason: '发送键应与工作台一样靠输入区的右边缘');
      expect(find.text('执行中'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('team-chat-task-t1')));
      expect(openedTask, 't1');
      await tester.tap(find.byKey(const ValueKey('team-chat-settings')));
      expect(openedSettings, isTrue);

      await _openRecord(tester, 'team-chat-original-w1', '执行者的进度原文');
      expect(find.byKey(const ValueKey('team-chat-artifact-a1')), findsNothing);
      expect(find.byKey(const ValueKey('team-chat-message-w1')), findsNothing);

      await tester.enterText(find.byKey(_input), '  请汇报现在的进度  ');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(find.textContaining('总协调稍后才能收件'), findsOneWidget);
      expect(_draft(tester), '  请汇报现在的进度  ');
      expect(find.byKey(const ValueKey('team-chat-message-u2')), findsNothing);

      await tester.tap(find.byKey(_send));
      await tester.pump();
      expect(_draft(tester), '  请汇报现在的进度  ');
      expect(sends.map((request) => request['text']), [
        '  请汇报现在的进度  ',
        '  请汇报现在的进度  ',
      ]);
      expect(sends[1]['commandId'], sends[0]['commandId']);
      receipt.complete(_accepted('u2'));
      await tester.pumpAndSettle();
      expect(_draft(tester), isEmpty);
      expect(find.text('已收件，正在同步对话记录。'), findsOneWidget);
      expect(find.byKey(const ValueKey('team-chat-message-u2')), findsNothing);

      backend.push(_update(4, _message('u2', 4, '  请汇报现在的进度  ')));
      backend.push(
        _update(5, {
          ..._message('r2', 5, '现在正在', role: 'router'),
          'state': 'streaming',
        }),
      );
      await tester.pumpAndSettle();
      expect(
        find.byKey(const ValueKey('team-chat-message-u2')),
        findsOneWidget,
      );
      expect(find.text('已收件，正在同步对话记录。'), findsNothing);
      expect(find.byType(StreamingCaret), findsOneWidget);
      expect(find.text('现在正在', findRichText: true), findsOneWidget);

      backend.push(_update(6, _message('r2', 5, '现在正在复核。', role: 'router')));
      await tester.pumpAndSettle();
      expect(find.byType(StreamingCaret), findsNothing);
      expect(find.text('现在正在', findRichText: true), findsNothing);
      expect(find.text('现在正在复核。', findRichText: true), findsOneWidget);
      expect(
        find.byKey(const ValueKey('team-chat-message-r2')),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'keeps worker and watchdog replies out of the log and permits explicit references',
    (tester) async {
      final backend = FakeBackend();
      final task = {
        'id': 't1',
        'title': '核对两项要求',
        'status': 'running',
        'generation': 2,
        'sourceMessageId': 'u1',
      };
      final previous = _message('w2', 3, '较早的执行原话。', role: 'worker');
      final watchdog = _message('watch', 4, '巡检原话。', role: 'watchdog');
      final team = await _start(
        tester,
        backend,
        state: {
          'cursor': 5,
          'tasks': [task],
          'attempts': [
            {
              'id': 'a1',
              'taskId': 't1',
              'generation': 1,
              'status': 'interrupted',
            },
          ],
          'messages': [
            _message('u1', 1, '请核对这两项。'),
            {
              ..._message('w1', 2, '正在写最终反馈。', role: 'worker'),
              'attemptId': 'a1',
              'taskId': 't1',
              'state': 'streaming',
            },
            {
              ...previous,
              'attemptId': 'a1',
              'taskId': 't1',
            },
            watchdog,
            {
              ..._message('r1', 5, '我已收到反馈。', role: 'router'),
              'sourceMessageIds': ['w2', 'watch'],
            },
          ],
        },
        action: (request) {
          expect(request['action'], 'message');
          final message = request['messageId'] == 'w2' ? previous : watchdog;
          expect(request['messageId'], message['id']);
          return {'version': 1, 'message': message};
        },
      );
      await _render(tester, TeamChat(controller: team));
      expect(find.text('已派工'), findsOneWidget);
      expect(find.text('执行中'), findsNothing);
      expect(find.text('我已收到反馈。', findRichText: true), findsOneWidget);
      for (final id in ['w1', 'w2', 'watch']) {
        expect(find.byKey(ValueKey('team-chat-message-$id')), findsNothing);
      }
      expect(find.byType(StreamingCaret), findsNothing);
      await _openRecord(tester, 'team-chat-original-w2', '较早的执行原话。');
      await _openRecord(tester, 'team-chat-original-watch', '巡检原话。');
      backend.push({
        'event': 'modules.team.event',
        'id': superAgentTeamId,
        'record': {
          'version': 1,
          'seq': 6,
          'type': 'attempt.started',
          'data': {
            'attempt': {
              'id': 'a2',
              'taskId': 't1',
              'generation': 2,
              'status': 'running',
            },
            'task': task,
          },
        },
      });
      await tester.pumpAndSettle();
      expect(find.text('已派工'), findsNothing);
      expect(find.text('执行中'), findsOneWidget);
    },
  );

  testWidgets('reads older raw messages from the exclusive history cursor', (
    tester,
  ) async {
    final backend = FakeBackend();
    var historyCalls = 0;
    final team = await _start(
      tester,
      backend,
      state: {
        'cursor': 81,
        'availability': {'available': false, 'reason': '请先恢复记忆。'},
        'messages': [
          for (var i = 2; i <= 81; i++) _message('u$i', i, '档案原话 $i'),
        ],
      },
      action: (request) {
        expect(request['action'], 'history');
        expect(request['before'], 2);
        expect(request['limit'], 50);
        historyCalls++;
        if (historyCalls == 1) throw CoreException('busy', '稍后再读历史。');
        return {
          'version': 1,
          'messages': [_message('u1', 1, '上一页保留的原话')],
        };
      },
    );
    await _render(tester, TeamChat(controller: team));
    expect(find.text('请先恢复记忆。 仍可查看记录。'), findsOneWidget);
    await tester.enterText(find.byKey(_input), '下次想问的问题');
    expect(tester.widget<IconButton>(find.byKey(_send)).onPressed, isNull);

    final history = find.byKey(const ValueKey('team-chat-history'));
    final log = find.byKey(const ValueKey('team-chat-log'));
    await tester.scrollUntilVisible(
      history,
      -430,
      scrollable: find.descendant(of: log, matching: find.byType(Scrollable)),
      maxScrolls: 60,
    );
    await tester.pumpAndSettle();
    await Scrollable.ensureVisible(tester.element(history), alignment: .5);
    await tester.pumpAndSettle();
    await tester.tap(history.hitTestable());
    await tester.pumpAndSettle();
    expect(find.text('稍后再读历史。'), findsOneWidget);
    await Scrollable.ensureVisible(tester.element(history), alignment: .5);
    await tester.pumpAndSettle();
    await tester.tap(history.hitTestable());
    await tester.pumpAndSettle();
    expect(find.text('上一页保留的原话'), findsOneWidget);
    expect(history, findsNothing);
    expect(team.messages.length, 81);
    expect(_draft(tester), '下次想问的问题');
  });

  testWidgets('keeps paging when the snapshot and a whole page are team-only', (
    tester,
  ) async {
    final backend = FakeBackend();
    Json internal(int seq) => _message(
      'internal-$seq', seq, '内部进度 $seq',
      role: seq.isEven ? 'worker' : 'watchdog',
    );
    final cursors = <Object?>[];
    final team = await _start(
      tester,
      backend,
      state: {
        'cursor': 131,
        'messages': [for (var i = 52; i <= 131; i++) internal(i)],
      },
      action: (request) {
        expect(request['action'], 'history');
        final before = request['before'];
        cursors.add(before);
        return {
          'version': 1,
          'messages': switch (before) {
            52 => [for (var i = 51; i >= 2; i--) internal(i)],
            2 => [_message('u1', 1, '第一条总协调对话')],
            _ => throw StateError('Unexpected cursor: $before'),
          },
        };
      },
    );
    await _render(tester, TeamChat(controller: team, docked: true));
    final history = find.byKey(const ValueKey('team-chat-history'));
    expect(find.text('把任务交给总协调'), findsNothing);
    await tester.tap(history);
    await tester.pumpAndSettle();
    expect(history, findsOneWidget);
    expect(find.textContaining('内部进度', findRichText: true), findsNothing);
    await tester.tap(history);
    await tester.pumpAndSettle();
    expect(cursors, [52, 2]);
    expect(history, findsNothing);
    expect(find.text('第一条总协调对话'), findsOneWidget);
    expect(team.messages.length, 131);
  });

  testWidgets('opens an empty conversation when the archive has only team records', (tester) async {
    final team = await _start(
      tester,
      FakeBackend(),
      state: {
        'cursor': 1,
        'messages': [
          {..._message('w1', 1, '内部进度', role: 'worker'), 'state': 'streaming'},
        ],
      },
    );
    await _render(tester, TeamChat(controller: team, docked: true));
    expect(find.text('把任务交给总协调'), findsOneWidget);
    expect(find.text('回复中…'), findsNothing);
    expect(find.byType(StreamingCaret), findsNothing);
  });

  testWidgets('keeps the reader on older messages while new replies stream', (tester) async {
    final backend = FakeBackend();
    final team = await _start(
      tester,
      backend,
      state: {
        'cursor': 30,
        'messages': [
          for (var i = 1; i <= 30; i++) _message('u$i', i, '第 $i 条提问'),
        ],
      },
    );
    await _render(tester, TeamChat(controller: team, docked: true));
    final log = find.byKey(const ValueKey('team-chat-log'));
    final latest = find.byKey(const ValueKey('team-chat-latest'));
    final scroll = (tester.widget(log) as CustomScrollView).controller!;
    scroll.jumpTo(scroll.position.maxScrollExtent - 620);
    await tester.pumpAndSettle();
    final anchor = [
      for (var i = 1; i <= 30; i++) find.byKey(ValueKey('team-chat-message-u$i')),
    ].firstWhere((row) => find.descendant(
      of: row,
      matching: find.byType(ConversationUserText),
    ).hitTestable().evaluate().isNotEmpty);
    final position = tester.getCenter(anchor);
    expect(latest, findsOneWidget);

    backend.push(_update(31, _message('w1', 31, '执行进度', role: 'worker')));
    await tester.pumpAndSettle();
    expect(tester.getCenter(anchor), position);
    backend.push(_update(32, {
      ..._message('r32', 32, '开始处理。', role: 'router'),
      'state': 'streaming',
    }));
    await tester.pumpAndSettle();
    expect(tester.getCenter(anchor), position);
    backend.push(_update(33, {
      ..._message('r32', 32, List.filled(24, '继续处理。').join('\n\n'), role: 'router'),
      'state': 'streaming',
    }));
    await tester.pumpAndSettle();
    expect(tester.getCenter(anchor), position);
    await tester.tap(latest);
    await tester.pumpAndSettle();
    expect(scroll.offset, scroll.position.maxScrollExtent);
    expect(latest, findsNothing);
    expect(find.byKey(const ValueKey('team-chat-message-r32')), findsOneWidget);
    backend.push(_update(34, _message('r32', 32, '处理完成。', role: 'router')));
    await tester.pumpAndSettle();
    expect(scroll.offset, scroll.position.maxScrollExtent);
    expect(find.text('处理完成。', findRichText: true), findsOneWidget);
  });

  testWidgets('revealing a tail reference keeps it inside a narrow dock', (tester) async {
    final original = _message('w1', 2, '可点击的工位原话', role: 'worker');
    final team = await _start(
      tester,
      FakeBackend(),
      state: {
        'cursor': 3,
        'messages': [
          _message('u1', 1, '请引用执行者的反馈。'),
          original,
          {
            ..._message('r1', 3, '执行者刚刚给出了核查反馈。', role: 'router'),
            'sourceMessageIds': ['u1', 'w1'],
          },
        ],
      },
      action: (_) => {'version': 1, 'message': original},
    );
    await _render(tester, Align(
      alignment: Alignment.centerRight,
      child: SizedBox(width: 418, child: TeamChat(controller: team, docked: true)),
    ));
    final quote = find.byKey(const ValueKey('team-chat-original-w1'));
    expect(quote.hitTestable(), findsOneWidget);
    await tester.ensureVisible(quote);
    await tester.pumpAndSettle();
    expect(quote.hitTestable(), findsOneWidget);
    await _openRecord(tester, 'team-chat-original-w1', '可点击的工位原话');
  });

  testWidgets('replaces archived HTTP error pages and retains legitimate replies', (tester) async {
    const page = 'API error (513):\n'
        '<!DOCTYPE html><html><head><style>.upstream-secret{color:red}</style>'
        '</head><body>raw error page</body></html>';
    const friendly = '模型服务返回 HTTP 513，请稍后重试。';
    final backend = FakeBackend();
    final worker = {
      ..._message('w1', 4, page, role: 'worker'),
      'state': 'failed',
    };
    final team = await _start(
      tester,
      backend,
      state: {
        'cursor': 5,
        'messages': [
          _message('ok', 1, 'HTTP 513 是本次测试记录。', role: 'router'),
          {..._message('legacy', 2, page, role: 'router'), 'state': 'failed'},
          {
            ..._message('partial', 3, '仍保留已经写好的结论。', role: 'router'),
            'state': 'failed', 'error': page,
          },
          worker,
          {
            ..._message('cite', 5, '可查看执行者的原话。', role: 'router'),
            'sourceMessageIds': ['w1'],
          },
        ],
      },
      action: (request) {
        expect(request['messageId'], 'w1');
        return {'version': 1, 'message': worker};
      },
    );
    await _render(tester, TeamChat(controller: team, docked: true));
    expect(find.text('回复失败 · $friendly'), findsNWidgets(2));
    expect(find.text('仍保留已经写好的结论。', findRichText: true), findsOneWidget);
    expect(find.text('HTTP 513 是本次测试记录。', findRichText: true), findsOneWidget);
    expect(find.textContaining('upstream-secret', findRichText: true), findsNothing);
    await _openRecord(tester, 'team-chat-original-w1', friendly);
  });

  testWidgets('validates selected text and attaches only recorded source IDs', (
    tester,
  ) async {
    final previous = FileSelectorPlatform.instance;
    final files = _TestFileSelector([
      XFile.fromData(Uint8List.fromList([0xff]), path: '坏资料.txt'),
      XFile.fromData(
        Uint8List.fromList(utf8.encode('\ufeff原始资料\r\n第二行')),
        path: '规格.txt',
      ),
    ]);
    FileSelectorPlatform.instance = files;
    addTearDown(() => FileSelectorPlatform.instance = previous);

    final backend = FakeBackend();
    final uploads = <Json>[];
    final source = {'id': 's1', 'name': '规格.txt'};
    final team = await _start(
      tester,
      backend,
      action: (request) {
        switch (request['action']) {
          case 'source.add':
            uploads.add(request);
            expect(request['name'], '规格.txt');
            expect(request['content'], '\ufeff原始资料\r\n第二行');
            if (uploads.length == 1) {
              throw CoreException('unavailable', '资料暂时无法登记。');
            }
            expect(request['commandId'], uploads.first['commandId']);
            return {'version': 1, 'source': source};
          case 'source':
            expect(request['sourceId'], 's1');
            return _fileRecord('source', source, '服务端保存的原始资料');
          case 'send':
            expect(request['text'], '请看这份规格。');
            expect(request['sourceIds'], ['s1']);
            return _accepted('u1');
          default:
            throw StateError('unexpected action: ${request['action']}');
        }
      },
    );
    await _render(tester, TeamChat(controller: team, suggestedText: '请看这份规格。'));
    await tester.tap(find.byKey(const ValueKey('team-chat-add-source')));
    await tester.pumpAndSettle();
    expect(files.opened, isTrue);
    expect(find.text('请选择 512 KiB 以内的 UTF-8 文本。'), findsOneWidget);
    expect(find.text('资料暂时无法登记。'), findsOneWidget);
    expect(tester.widget<IconButton>(find.byKey(_send)).onPressed, isNull);
    await tester.tap(find.byTooltip('从消息移除 坏资料.txt'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('重新添加 规格.txt'));
    await tester.pumpAndSettle();
    expect(uploads.length, 2);

    await _openRecord(tester, 'team-chat-draft-source-s1', '服务端保存的原始资料');
    await tester.tap(find.byKey(_send));
    await tester.pumpAndSettle();
    backend.push(
      _update(1, {
        ..._message('u1', 1, '请看这份规格。'),
        'sourceIds': ['s1'],
      }),
    );
    await tester.pumpAndSettle();
    await _openRecord(tester, 'team-chat-source-s1', '服务端保存的原始资料');
  });

  testWidgets('Ctrl+V uploads a Windows clipboard screenshot as a real PNG', (
    tester,
  ) async {
    final directory = Directory.systemTemp.createTempSync('team-chat-clipboard-');
    addTearDown(() => directory.deleteSync(recursive: true));
    final bitmap = File.fromUri(directory.uri.resolve('clipboard.bmp'));
    // A 1440p 32-bit BI_RGB BMP, larger than the encoded upload limit.
    const width = 2560;
    const height = 1440;
    const pixelsLength = width * height * 4;
    final bmp = ByteData(54 + pixelsLength)
      ..setUint16(0, 0x4d42, Endian.little)
      ..setUint32(2, 54 + pixelsLength, Endian.little)
      ..setUint32(10, 54, Endian.little)
      ..setUint32(14, 40, Endian.little)
      ..setInt32(18, width, Endian.little)
      ..setInt32(22, height, Endian.little)
      ..setUint16(26, 1, Endian.little)
      ..setUint16(28, 32, Endian.little)
      ..setUint32(34, pixelsLength, Endian.little)
      ..setUint32(54, 0x00ff0000, Endian.little)
      ..setUint32(58, 0x000000ff, Endian.little);
    bitmap.writeAsBytesSync(bmp.buffer.asUint8List());

    const pasteboard = MethodChannel('pasteboard');
    final messenger = tester.binding.defaultBinaryMessenger;
    final clipboardCalls = <String>[];
    messenger.setMockMethodCallHandler(pasteboard, (call) async {
      clipboardCalls.add(call.method);
      return switch (call.method) {
        'files' => <String>[],
        'image' => bitmap.path,
        _ => throw MissingPluginException(call.method),
      };
    });
    addTearDown(() => messenger.setMockMethodCallHandler(pasteboard, null));
    final askWindows = HeldKeys.askWindows;
    HeldKeys.askWindows = false;
    addTearDown(() => HeldKeys.askWindows = askWindows);

    late Completer<Json> uploaded;
    final team = await _start(
      tester,
      FakeBackend(),
      action: (request) {
        uploaded.complete(request);
        final name = request['name'] as String;
        return {
          'version': 1,
          'source': {'id': 'pasted-${name.split('.').last}', 'name': name},
        };
      },
    );
    await _render(tester, TeamChat(controller: team));
    await tester.tap(find.byKey(_input));
    await tester.pump();
    expect(
      tester.widget<TextField>(find.byKey(_input)).focusNode!.hasFocus,
      isTrue,
    );

    Future<Json?> paste() => tester.runAsync(() async {
      uploaded = Completer<Json>();
      await tester.sendKeyDownEvent(
        LogicalKeyboardKey.controlLeft,
        platform: 'windows',
      );
      try {
        await tester.sendKeyEvent(LogicalKeyboardKey.keyV, platform: 'windows');
      } finally {
        await tester.sendKeyUpEvent(
          LogicalKeyboardKey.controlLeft,
          platform: 'windows',
        );
      }
      return uploaded.future.timeout(
        const Duration(seconds: 5),
        onTimeout: () =>
            throw TimeoutException('Clipboard calls: $clipboardCalls'),
      );
    });

    final screenshot = (await paste())!;
    expect(screenshot['action'], 'source.add');
    expect(screenshot['kind'], 'image');
    expect(screenshot['name'], '粘贴的图片.png');
    expect(screenshot['mimeType'], 'image/png');
    final png = base64Decode(screenshot['content'] as String);
    expect(png.take(8), [137, 80, 78, 71, 13, 10, 26, 10]);
    await tester.runAsync(() async {
      final codec = await ui.instantiateImageCodec(png);
      final image = (await codec.getNextFrame()).image;
      try {
        expect(image.width, width);
        expect(image.height, height);
        final pixels = (await image.toByteData())!.buffer.asUint8List();
        final lastRow = (height - 1) * width * 4;
        expect(
          pixels.sublist(lastRow, lastRow + 8),
          [255, 0, 0, 255, 0, 0, 255, 255],
        );
      } finally {
        image.dispose();
        codec.dispose();
      }
    });
    await tester.pumpAndSettle();
    expect(bitmap.existsSync(), isFalse);
    expect(
      find.byKey(const ValueKey('team-chat-draft-source-pasted-png')),
      findsOneWidget,
    );

    // When the clipboard supplies a supported format, preserve its bytes.
    const gif = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    bitmap.writeAsBytesSync(base64Decode(gif));
    final original = (await paste())!;
    expect(original['name'], '粘贴的图片.gif');
    expect(original['mimeType'], 'image/gif');
    expect(original['content'], gif);
    await tester.pumpAndSettle();
  }, skip: !Platform.isWindows);

  testWidgets('uploads complete Office text and asks to split a truncated file', (
    tester,
  ) async {
    final directory = Directory.systemTemp.createTempSync('team-chat-office-');
    addTearDown(() => directory.deleteSync(recursive: true));
    final complete = File.fromUri(directory.uri.resolve('长文档.docx'))..createSync();
    final truncated = File.fromUri(directory.uri.resolve('过长文档.docx'))..createSync();
    final previous = FileSelectorPlatform.instance;
    FileSelectorPlatform.instance = _TestFileSelector([
      XFile(complete.path),
      XFile(truncated.path),
    ]);
    addTearDown(() => FileSelectorPlatform.instance = previous);

    const ending = '文档最后一句';
    final text = '${'长' * (500 * 1024 ~/ 3)}$ending';
    final backend = FakeBackend();
    final conversions = <String>[];
    backend.handlers['files.convert'] = (request) {
      expect(request['full'], isTrue);
      final path = request['path'] as String;
      conversions.add(path);
      if (path == complete.path) return {'text': text, 'truncated': false};
      expect(path, truncated.path);
      return {'text': text, 'truncated': true};
    };
    final uploads = <Json>[];
    final team = await _start(
      tester,
      backend,
      action: (request) {
        switch (request['action']) {
          case 'source.add':
            uploads.add(request);
            expect(request['name'], '长文档.docx');
            expect(request['content'], text);
            expect(request['content'], endsWith(ending));
            return {
              'version': 1,
              'source': {'id': 'whole', 'name': request['name']},
            };
          case 'send':
            expect(request['sourceIds'], ['whole']);
            return _accepted('u1');
          default:
            throw StateError('unexpected action: ${request['action']}');
        }
      },
    );

    await _render(tester, TeamChat(controller: team, suggestedText: '请核对文档。'));
    await tester.tap(find.byKey(const ValueKey('team-chat-add-source')));
    await tester.pumpAndSettle();
    expect(conversions, [complete.path, truncated.path]);
    expect(uploads, hasLength(1));
    expect(find.byKey(const ValueKey('team-chat-draft-source-whole')), findsOneWidget);
    expect(find.text('文档转成文本后超过大小上限，请分拆成更小的文件再添加。'), findsOneWidget);
    expect(tester.widget<IconButton>(find.byKey(_send)).onPressed, isNull);

    await tester.tap(find.byTooltip('从消息移除 过长文档.docx'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(_send));
    await tester.pumpAndSettle();
    expect(_draft(tester), isEmpty);
  });

  testWidgets(
    'repeated task suggestion can fill an empty draft without replacing edits',
    (tester) async {
      final backend = FakeBackend();
      final team = await _start(tester, backend);
      final revision = ValueNotifier(0);
      addTearDown(revision.dispose);
      await _render(
        tester,
        ValueListenableBuilder(
          valueListenable: revision,
          builder: (_, value, _) => TeamChat(
            controller: team,
            suggestedText: '核对依赖进展如何？',
            suggestionRevision: value,
          ),
        ),
      );
      expect(_draft(tester), '核对依赖进展如何？');
      await tester.enterText(find.byKey(_input), '正在编辑');
      revision.value++;
      await tester.pump();
      expect(_draft(tester), '正在编辑');
      await tester.enterText(find.byKey(_input), '');
      revision.value++;
      await tester.pump();
      expect(_draft(tester), '核对依赖进展如何？');
    },
  );

  testWidgets(
    'shows concrete failure reason, stop button during streaming, context ring and image source preview',
    (tester) async {
      final tinyPng = (await tester.runAsync(() async {
        final recorder = ui.PictureRecorder();
        Canvas(recorder).drawColor(Colors.blue, BlendMode.src);
        final picture = recorder.endRecording();
        final image = await picture.toImage(32, 24);
        final bytes = (await image.toByteData(format: ui.ImageByteFormat.png))!;
        picture.dispose();
        image.dispose();
        return bytes.buffer.asUint8List(bytes.offsetInBytes, bytes.lengthInBytes);
      }))!;
      final encodedPng = base64Encode(tinyPng);
      final backend = FakeBackend();
      var toggledDock = false;
      final cancelReply = Completer<Json>();
      var cancelRequests = 0;
      final streamingMsg = {
        ..._message('r-stream', 2, '正在整理', role: 'router'),
        'state': 'streaming',
        'turnId': 'turn-stream',
      };
      final failedMsg = {
        ..._message('r-fail', 1, '', role: 'router'),
        'state': 'failed',
        'error': '上下文超限：请调大预算',
      };
      final team = await _start(
        tester,
        backend,
        state: {
          'cursor': 2,
          'routerUsage': {
            'inputTokens': 6400,
            'outputTokens': 1600,
            'totalTokens': 8000,
            'contextWindow': 32000,
          },
          'messages': [failedMsg, streamingMsg],
        },
        action: (request) {
          switch (request['action']) {
            case 'router.cancel':
              expect(request['turnId'], 'turn-stream');
              cancelRequests++;
              return cancelReply.future;
            case 'source.add':
              expect(request['kind'], 'image');
              expect(request['mimeType'], 'image/png');
              expect(request['content'], encodedPng);
              return {
                'version': 1,
                'source': {
                  'id': 'img1',
                  'name': request['name'],
                  'kind': 'image',
                  'mimeType': 'image/png',
                },
              };
            case 'source':
              expect(request['sourceId'], 'img1');
              return {
                'version': 1,
                'source': {
                  'id': 'img1',
                  'name': 'photo.png',
                  'kind': 'image',
                  'mimeType': 'image/png',
                },
                'encoding': 'base64',
                'content': encodedPng,
              };
            default:
              throw StateError('unexpected action: ${request['action']}');
          }
        },
      );

      await _render(
        tester,
        TeamChat(
          controller: team,
          docked: true,
          dockMode: 'right',
          onToggleDock: () => toggledDock = true,
          routerModelLabel: '雅致视觉',
          routerEffortLabel: '高',
          routerContextWindow: 32000,
          routerSupportsImages: true,
          onOpenSettings: () {},
        ),
      );

      expect(find.text('回复失败 · 上下文超限：请调大预算'), findsOneWidget);
      expect(find.text('雅致视觉 · 高'), findsOneWidget);
      expect(find.byKey(const ValueKey('team-chat-context-ring')), findsOneWidget);
      final context = tester.element(find.byType(TeamChat));
      await tester.runAsync(() => precacheImage(memoryImageOf(encodedPng), context));

      await tester.tap(find.byKey(const ValueKey('team-chat-toggle-dock')));
      expect(toggledDock, isTrue);

      await tester.tap(find.byKey(_send));
      await tester.pumpAndSettle();
      expect(cancelRequests, 1);
      expect(find.text('正在停止…'), findsOneWidget);
      expect(tester.widget<IconButton>(find.byKey(_send)).onPressed, isNull);
      backend.push(_update(3, {...streamingMsg, 'progress': {'phase': 'stopping'}}));
      cancelReply.complete({'version': 1, 'cancelled': true});
      await tester.pumpAndSettle();
      expect(find.text('正在停止…'), findsOneWidget);
      expect(tester.widget<IconButton>(find.byKey(_send)).onPressed, isNull);
      backend.push(_update(4, {...streamingMsg, 'state': 'interrupted'}));
      await tester.pumpAndSettle();
      expect(find.text('正在停止…'), findsNothing);
      expect(find.text('回复中断'), findsOneWidget);

      final previousPicker = FileSelectorPlatform.instance;
      FileSelectorPlatform.instance = _TestFileSelector([
        XFile.fromData(tinyPng, path: 'photo.png'),
      ]);
      try {
        await tester.tap(find.byKey(const ValueKey('team-chat-add-source')));
        await tester.pumpAndSettle();
      } finally {
        FileSelectorPlatform.instance = previousPicker;
      }

      final thumbnail = find.byKey(const ValueKey('team-chat-draft-image-img1'));
      await tester.tap(thumbnail);
      await tester.pumpAndSettle();
      final reader = find.byType(InteractiveViewer);
      expect(reader, findsOneWidget);
      await tester.tap(find.byTooltip('关闭'));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const ValueKey('team-chat-draft-source-img1')));
      await tester.pumpAndSettle();
      final preview = find.byKey(const ValueKey('team-chat-record-image'));
      final image = find.descendant(of: preview, matching: find.byType(Image));
      expect(tester.widget<Image>(image).image, memoryImageOf(encodedPng));
      await tester.tap(preview);
      await tester.pumpAndSettle();
      expect(reader, findsOneWidget);
      await tester.tap(find.byTooltip('关闭'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
    },
  );
}

Future<SuperAgentTeamController> _start(
  WidgetTester tester,
  FakeBackend backend, {
  Json state = const {},
  Object? Function(Json)? action,
}) async {
  await backend.connect();
  backend.handlers['modules.contracts'] = (_) => {
    'version': 1,
    'modules': [
      {
        'id': superAgentTeamId,
        'contractVersion': 1,
        'lifecycle': {'active': true},
      },
    ],
  };
  backend.handlers['modules.state'] = (_) => {
    'version': 1,
    'sessionId': 'team-router',
    'cursor': 0,
    'availability': {'available': true},
    'tasks': [],
    'attempts': [],
    'messages': [],
    'artifacts': [],
    'sources': [],
    'operations': [],
    'edges': [],
    'alerts': [],
    ...state,
  };
  if (action != null) backend.handlers['modules.action'] = action;
  final team = SuperAgentTeamController(backend);
  await team.start();
  expect(team.initialized, isTrue);
  addTearDown(() async {
    await tester.pumpWidget(const SizedBox());
    team.dispose();
    await backend.dispose();
  });
  return team;
}

Future<void> _render(
  WidgetTester tester,
  Widget child, {
  Brightness brightness = Brightness.light,
}) async {
  await tester.pumpWidget(
    MaterialApp(
      theme: buildTheme(brightness),
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(disableAnimations: true),
        child: child!,
      ),
      home: Scaffold(
        body: Padding(padding: const EdgeInsets.all(10), child: child),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _openRecord(
  WidgetTester tester,
  String key,
  String expected,
) async {
  await tester.tap(find.byKey(ValueKey(key)));
  await tester.pumpAndSettle();
  expect(tester.widget<SelectableText>(find.byKey(_body)).data, expected);
  await tester.tap(find.text('关闭'));
  await tester.pumpAndSettle();
}

String _draft(WidgetTester tester) =>
    tester.widget<TextField>(find.byKey(_input)).controller!.text;

Json _message(String id, int seq, String text, {String role = 'user'}) => {
  'id': id,
  'role': role,
  'state': 'completed',
  'text': text,
  'sourceMessageIds': [],
  'sourceIds': [],
  'createdSeq': seq,
  'createdAt': 1789998000000,
  'updatedAt': 1789998000000,
};

Json _update(int seq, Json message) => {
  'event': 'modules.team.event',
  'id': superAgentTeamId,
  'record': {
    'version': 1,
    'seq': seq,
    'type': 'message.updated',
    'data': {'message': message},
  },
};

Json _accepted(String id) => {
  'version': 1,
  'sessionId': 'team-router',
  'turnId': id,
  'messageId': id,
};

Json _fileRecord(String kind, Json metadata, String content) => {
  'version': 1,
  kind: metadata,
  'content': content,
};

class _TestFileSelector extends FileSelectorPlatform {
  _TestFileSelector(this.files);

  final List<XFile> files;
  bool opened = false;

  @override
  Future<List<XFile>> openFiles({
    List<XTypeGroup>? acceptedTypeGroups,
    String? initialDirectory,
    String? confirmButtonText,
  }) async {
    opened = true;
    return files;
  }
}
