import 'dart:convert';

import 'package:dreamflutter/theme.dart';
import 'package:dreamflutter/ui/agent_scope.dart';
import 'package:dreamflutter/ui/desktop_module_views.dart';
// ignore: depend_on_referenced_packages
import 'package:file_selector_platform_interface/file_selector_platform_interface.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:pi_rpc/pi_rpc.dart';

import 't87_fixture.dart';

const _teamId = 'super-agent-team';
const _sourceText = '附件原文';
Finder _keyed(String id) => find.byKey(ValueKey(id));

void main() {
  for (final textScale in [1.0, 2.0]) {
    testWidgets(
      'team bottom dock keeps drafts usable at 200 px with text scale $textScale',
      (tester) async {
        final app = (await tester.runAsync(T87Fixture.create))!;
        addTearDown(() async {
          await tester.pumpWidget(const SizedBox());
          await tester.runAsync(app.dispose);
          await tester.binding.setSurfaceSize(null);
        });
        final useNarrowWindow = textScale > 1;
        await tester.binding.setSurfaceSize(
          useNarrowWindow ? const Size(820, 820) : const Size(1400, 900),
        );
        await tester.runAsync(() async {
          if (!useNarrowWindow) await app.agent.setTeamChatDock('bottom');
          await app.agent.setTeamChatHeight(200);
        });

        final uploads = <String>[];
        final sends = <Json>[];
        app.backend.handlers['modules.contracts'] = (_) => {
          'version': 1,
          'modules': [
            {
              'id': _teamId,
              'contractVersion': 1,
              'lifecycle': {'active': true},
            },
          ],
        };
        app.backend.handlers['modules.state'] = (_) => {
          'version': 1,
          'sessionId': 'team-router',
          'cursor': 0,
          'availability': {'available': true},
          for (final collection in [
            'tasks',
            'attempts',
            'messages',
            'sources',
            'artifacts',
            'operations',
            'edges',
            'alerts',
          ])
            collection: <Json>[],
        };
        app.backend.handlers['modules.settings'] = (_) => {
          'version': 1,
          'profiles': {
            'router': {'model': 'local/a', 'reasoningEffort': 'high'},
          },
          'models': [
            {
              'id': 'local/a',
              'label': List.filled(5, '用于核验窄窗口的模型名').join(),
              'contextWindow': 65536,
            },
          ],
        };
        app.backend.handlers['modules.action'] = (request) {
          switch (request['action']) {
            case 'events':
              return {'version': 1, 'cursor': 0, 'events': <Json>[]};
            case 'source.add':
              final name = request['name'] as String;
              uploads.add(name);
              return {
                'version': 1,
                'source': {'id': name, 'name': name},
              };
            case 'source':
              final id = request['sourceId'] as String;
              return {
                'version': 1,
                'source': {'id': id, 'name': id},
                'content': _sourceText,
              };
            case 'send':
              sends.add(request);
              if (sends.length == 1) {
                throw CoreException('busy', '总协调稍后才能收件。');
              }
              return {
                'version': 1,
                'sessionId': 'team-router',
                'turnId': 'user-1',
                'messageId': 'user-1',
              };
            default:
              throw StateError('Unexpected action ${request['action']}');
          }
        };

        final view = desktopModuleViews[_teamId]!;
        await tester.pumpWidget(
          AgentScope(
            controller: app.agent,
            child: MaterialApp(
              theme: buildTheme(Brightness.light),
              builder: (context, child) => MediaQuery(
                data: MediaQuery.of(context).copyWith(
                  textScaler: TextScaler.linear(textScale),
                  disableAnimations: true,
                ),
                child: child!,
              ),
              home: Scaffold(
                body: Row(
                  children: [
                    SizedBox(
                      width: 220,
                      child: Builder(builder: view.sidebarBuilder!),
                    ),
                    Expanded(child: view.page),
                  ],
                ),
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();

        final dock = _keyed('team-chat-dock-bottom');
        final input = _keyed('team-chat-input');
        final send = _keyed('team-chat-send');
        expect(tester.getSize(dock).height, 200);
        final names = [for (var i = 0; i < 8; i++) '附件-$i.txt'];
        final previousPicker = FileSelectorPlatform.instance;
        FileSelectorPlatform.instance = _AttachmentPicker(names);
        addTearDown(() => FileSelectorPlatform.instance = previousPicker);
        await tester.tap(_keyed('team-chat-add-source'));
        await tester.pumpAndSettle();
        expect(uploads, names);
        expect(tester.takeException(), isNull);

        final draft = List.generate(
          12,
          (index) => '请核对第 ${index + 1} 条记录。',
        ).join('\n');
        await tester.enterText(input, draft);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        expect(input.hitTestable(), findsOneWidget);
        final editable = tester.state<EditableTextState>(
          find.byType(EditableText),
        );
        expect(
          editable.renderEditable.size.height,
          greaterThanOrEqualTo(editable.renderEditable.preferredLineHeight),
        );
        expect(send.hitTestable(), findsOneWidget);
        expect(
          tester.getRect(send).bottom,
          lessThanOrEqualTo(tester.getRect(dock).bottom),
        );

        final firstAttachment = _keyed('team-chat-draft-source-${names.first}');
        await tester.ensureVisible(firstAttachment);
        await tester.pumpAndSettle();
        expect(firstAttachment.hitTestable(), findsOneWidget);
        await tester.tap(firstAttachment);
        await tester.pumpAndSettle();
        expect(
          tester.widget<SelectableText>(_keyed('team-chat-record-body')).data,
          _sourceText,
        );
        await tester.tap(find.text('关闭'));
        await tester.pumpAndSettle();

        await tester.tap(send);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        final failure = find.textContaining('总协调稍后才能收件');
        expect(failure.hitTestable(), findsOneWidget);
        expect(tester.widget<TextField>(input).controller!.text, draft);
        expect(send.hitTestable(), findsOneWidget);

        await tester.tap(send);
        await tester.pumpAndSettle();
        expect(tester.takeException(), isNull);
        expect(sends, hasLength(2));
        for (final request in sends) {
          expect(request['text'], draft);
          expect(request['sourceIds'], names);
        }
        expect(tester.widget<TextField>(input).controller!.text, isEmpty);
      },
    );
  }
}

class _AttachmentPicker extends FileSelectorPlatform {
  _AttachmentPicker(this.names);

  final List<String> names;

  @override
  Future<List<XFile>> openFiles({
    List<XTypeGroup>? acceptedTypeGroups,
    String? initialDirectory,
    String? confirmButtonText,
  }) async => [
    for (final name in names)
      XFile.fromData(utf8.encode(_sourceText), name: name, path: name),
  ];
}
