import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:desktop_drop/desktop_drop.dart';
import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RenderSliver, RenderViewport, ViewportOffset;
import 'package:flutter/services.dart';
import 'package:pasteboard/pasteboard.dart';
import 'package:path/path.dart' as p;
import 'package:pi_rpc/pi_rpc.dart';

import '../state/backend.dart' show asJsonMap;
import '../state/mentions.dart' show documentExtensions;
import '../state/super_agent_team.dart';
import '../theme.dart';
import 'common.dart' show ImageThumb, showsOnScreen;
import 'composer.dart'
    show
        conversationComposerDecoration,
        ConversationSendButton,
        ComposerToolbarButton;
import 'context_usage_ring.dart';
import 'keys.dart';
import 'markdown_view.dart' show ReplyMarkdown;
import 'message_widgets.dart' show ChatRowView, ConversationUserText;
import 'motion.dart' show StreamingCaret;
import 'proto_icon.dart';
import 'shell_widgets.dart';
import 'team_source_preview.dart';

part 'team_chat_records.dart';

const _attachmentLimit = 24;
const _sourceByteLimit = 512 * 1024;
const _maxImageBytes = 8 * 1024 * 1024;
const _maxClipboardBitmapPixels = 7680 * 4320;
const _messageLimit = 48000;
const _dockHeaderHeight = 40.0;
const _imageExtensions = {'png', 'jpg', 'jpeg', 'gif', 'webp'};
const _convertedDocExtensions = {'pdf', 'docx', 'xlsx', 'xlsm', 'pptx'};

/// The fixed coordinator conversation owned by the shared team controller.
class TeamChat extends StatefulWidget {
  const TeamChat({
    super.key,
    required this.controller,
    this.visible = true,
    this.docked = false,
    this.dockMode = 'right',
    this.onToggleDock,
    this.onOpenSettings,
    this.onOpenTask,
    this.suggestedText,
    this.suggestionRevision = 0,
    this.routerModelLabel,
    this.routerEffortLabel,
    this.routerContextWindow,
    this.routerSupportsImages = true,
  });

  final SuperAgentTeamController controller;
  final bool visible;
  final bool docked;
  final String dockMode;
  final VoidCallback? onToggleDock;
  final VoidCallback? onOpenSettings;
  final ValueChanged<String>? onOpenTask;
  final String? suggestedText;
  final int suggestionRevision;
  final String? routerModelLabel;
  final String? routerEffortLabel;
  final int? routerContextWindow;
  final bool routerSupportsImages;

  @override
  State<TeamChat> createState() => _TeamChatState();
}

class _TeamChatState extends State<TeamChat> {
  final _draft = TextEditingController();
  final _scroll = _TeamChatScrollController();
  late final _focus = FocusNode(onKeyEvent: _onKey);
  final _attachments = <_TeamChatAttachment>[];
  bool _picking = false;
  bool _sending = false;
  bool _dragging = false;
  String? _cancellingTurnId;
  String? _sendError;
  String? _sourceError;
  ({int revision, String text})? _historyError;
  String? _receivedId;
  int? _firstVisibleSeq;
  int? _logRevision;

  SuperAgentTeamController get _team => widget.controller;
  bool get _canRead => _team.connected && _team.initialized;
  bool get _canSend =>
      _canRead &&
      _team.available &&
      !_sending &&
      !_picking &&
      _attachments.every((source) => source.id != null);
  bool get _hasDraftPayload =>
      _draft.text.trim().isNotEmpty || _attachments.isNotEmpty;

  @override
  void initState() {
    super.initState();
    _seedDraft();
  }

  @override
  void didUpdateWidget(covariant TeamChat oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) _logRevision = null;
    if (oldWidget.suggestedText != widget.suggestedText ||
        oldWidget.suggestionRevision != widget.suggestionRevision) {
      _seedDraft();
    }
  }

  void _seedDraft() {
    final suggestion = widget.suggestedText;
    if (suggestion != null && _draft.text.trim().isEmpty) {
      _draft.value = TextEditingValue(
        text: suggestion,
        selection: TextSelection.collapsed(offset: suggestion.length),
      );
      if (widget.docked && widget.visible) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _focus.requestFocus();
        });
      }
    }
  }

  @override
  void dispose() {
    _draft.dispose();
    _focus.dispose();
    _scroll.dispose();
    super.dispose();
  }

  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    if (event is KeyDownEvent &&
        event.logicalKey == LogicalKeyboardKey.keyV &&
        HeldKeys.primary) {
      // Clipboard images/files attach automatically while normal text still pastes.
      unawaited(_pasteAttachments());
      return KeyEventResult.ignored;
    }
    if (event is! KeyDownEvent ||
        (event.logicalKey != LogicalKeyboardKey.enter &&
            event.logicalKey != LogicalKeyboardKey.numpadEnter) ||
        HeldKeys.shift ||
        _draft.value.composing.isValid) {
      return KeyEventResult.ignored;
    }
    unawaited(_send());
    return KeyEventResult.handled;
  }

  Future<void> _send() async {
    final rawText = _draft.text;
    final text = rawText.trim().isEmpty && _attachments.isNotEmpty
        ? '请查看附件。'
        : rawText;
    if (!_canSend || text.trim().isEmpty) return;
    if (text.length > _messageLimit || text.contains('\x00')) {
      setState(() {
        _sendError = '消息需为 48,000 字符以内的文本。';
      });
      return;
    }
    final sourceIds = _attachments.map((source) => source.id!).toSet().toList();
    setState(() {
      _sendError = null;
      _sending = true;
    });
    try {
      final receipt = await _team.send(text, sourceIds: sourceIds);
      if (!mounted) return;
      if (_draft.text == rawText) _draft.clear();
      setState(() {
        _receivedId = receipt['messageId'] as String;
        _attachments.clear();
        _sourceError = null;
      });
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _scroll.toLatest();
      });
    } catch (error) {
      if (mounted) setState(() => _sendError = '发送失败。 ${teamErrorText(error)}');
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _cancelRouter(String turnId) async {
    if (!_canRead ||
        _cancellingTurnId != null ||
        _team.activeRouterTurnId != turnId ||
        _team.routerStopping) {
      return;
    }
    setState(() {
      _cancellingTurnId = turnId;
      _sendError = null;
    });
    try {
      await _team.cancelRouter(turnId: turnId);
    } catch (error) {
      if (mounted) setState(() => _sendError = '停止失败。 ${teamErrorText(error)}');
    } finally {
      if (mounted) setState(() => _cancellingTurnId = null);
    }
  }

  Future<void> _loadHistory() async {
    final revision = _team.snapshotRevision;
    setState(() => _historyError = null);
    try {
      await _team.loadOlderMessages();
    } catch (error) {
      if (mounted && revision == _team.snapshotRevision) {
        setState(() => _historyError = (revision: revision, text: teamErrorText(error)));
      }
    }
  }

  Future<void> _pickAttachments() async {
    setState(() {
      _picking = true;
      _sourceError = null;
    });
    try {
      final files = await openFiles(confirmButtonText: '添加资料或图片');
      if (!mounted) return;
      await _enqueueFiles(files);
    } catch (error) {
      if (mounted) {
        setState(() => _sourceError = '无法选择资料。 ${teamErrorText(error)}');
      }
    } finally {
      if (mounted) setState(() => _picking = false);
    }
  }

  Future<void> _addPaths(List<String> paths) async {
    if (paths.isEmpty || !_canRead || _sending || _picking) return;
    setState(() {
      _picking = true;
      _sourceError = null;
    });
    try {
      final files = <XFile>[];
      for (final path in paths) {
        if (path.isEmpty) continue;
        if (Directory(path).existsSync()) {
          _sourceError = '暂不支持直接拖入文件夹，请选择其中的文本、文档或图片文件。';
          continue;
        }
        files.add(XFile(path));
      }
      if (files.isNotEmpty) {
        await _enqueueFiles(files);
      } else {
        setState(() {});
      }
    } finally {
      if (mounted) setState(() => _picking = false);
    }
  }

  Future<void> _pasteAttachments() async {
    if (!_canRead || _sending || _picking) return;
    try {
      final files = await Pasteboard.files();
      if (files.isNotEmpty) {
        await _addPaths(files);
        return;
      }
      var image = await Pasteboard.image;
      if (image == null || !mounted || !_canRead || _sending || _picking) {
        return;
      }
      if (_attachments.length >= _attachmentLimit) {
        setState(() => _sourceError = '每条消息最多附 $_attachmentLimit 份资料。');
        return;
      }
      var extension = _clipboardImageExtension(image);
      if (extension == 'bmp') {
        // The Windows pasteboard plugin wraps CF_DIB as a BMP file.
        setState(() => _picking = true);
        try {
          image = await _encodeClipboardBitmap(image);
          extension = 'png';
        } finally {
          if (mounted) setState(() => _picking = false);
        }
      }
      if (!mounted || !_canRead) return;
      if (image.length > _maxImageBytes) {
        setState(() => _sourceError = '剪贴板图片超过 8 MiB，无法添加。');
        return;
      }
      if (extension == null) {
        throw const FormatException('无法读取剪贴板图片。');
      }
      final name = '粘贴的图片.$extension';
      final attachment = _TeamChatAttachment(
        // Desktop XFile derives its name from the path, even for in-memory data.
        XFile.fromData(image, path: name, name: name),
        kind: 'image',
        mimeType: _mimeOf(name),
        bytes: image,
      );
      setState(() {
        _sourceError = null;
        _attachments.add(attachment);
      });
      await _importAttachment(attachment);
    } on FormatException catch (error) {
      if (mounted) setState(() => _sourceError = error.message);
    } catch (_) {
      // An unavailable clipboard plugin should never interrupt normal text paste.
    }
  }

  static String? _clipboardImageExtension(Uint8List bytes) {
    final header = String.fromCharCodes(bytes.take(12));
    if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
    if (header.startsWith('\xff\xd8\xff')) return 'jpg';
    if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'gif';
    if (header.length == 12 &&
        header.startsWith('RIFF') &&
        header.startsWith('WEBP', 8)) {
      return 'webp';
    }
    if (header.startsWith('BM')) return 'bmp';
    return null;
  }

  Future<Uint8List> _encodeClipboardBitmap(Uint8List bitmap) async {
    const invalidImage = FormatException('无法读取剪贴板图片。');
    const oversizedBitmap = FormatException('剪贴板位图尺寸过大，无法添加。');
    if (bitmap.length > _maxClipboardBitmapPixels * 4 + 1024) {
      throw oversizedBitmap;
    }
    ui.ImmutableBuffer? buffer;
    ui.ImageDescriptor? descriptor;
    ui.Codec? codec;
    ui.Image? image;
    try {
      buffer = await ui.ImmutableBuffer.fromUint8List(bitmap);
      descriptor = await ui.ImageDescriptor.encoded(buffer);
      if (descriptor.width * descriptor.height > _maxClipboardBitmapPixels) {
        throw oversizedBitmap;
      }
      codec = await descriptor.instantiateCodec();
      image = (await codec.getNextFrame()).image;
      final png = await image.toByteData(format: ui.ImageByteFormat.png);
      if (png == null) throw invalidImage;
      return Uint8List.sublistView(png);
    } on FormatException {
      rethrow;
    } catch (_) {
      throw invalidImage;
    } finally {
      image?.dispose();
      codec?.dispose();
      descriptor?.dispose();
      buffer?.dispose();
    }
  }

  Future<void> _enqueueFiles(List<XFile> files) async {
    final room = _attachmentLimit - _attachments.length;
    if (room <= 0) {
      setState(() => _sourceError = '每条消息最多附 $_attachmentLimit 份资料。');
      return;
    }
    final added = files.take(room).map(_TeamChatAttachment.new).toList();
    setState(() {
      _attachments.addAll(added);
      if (files.length > room) {
        _sourceError = '每条消息最多附 $_attachmentLimit 份资料。已添加前 $room 份。';
      }
    });
    for (final attachment in added) {
      if (!mounted) break;
      await _importAttachment(attachment);
    }
  }

  static String _mimeOf(String name) =>
      switch (p.extension(name).toLowerCase().replaceFirst('.', '')) {
        'jpg' || 'jpeg' => 'image/jpeg',
        'gif' => 'image/gif',
        'webp' => 'image/webp',
        _ => 'image/png',
      };

  Future<void> _importAttachment(_TeamChatAttachment attachment) async {
    setState(() {
      attachment.loading = true;
      attachment.error = null;
    });
    try {
      final file = attachment.file;
      if (file.name.length > 100) {
        throw const FormatException('文件名最多 100 个字符。');
      }
      final ext = p
          .extension(file.name)
          .toLowerCase()
          .replaceFirst('.', '');
      if (attachment.kind == 'image' || _imageExtensions.contains(ext)) {
        final raw = attachment.bytes ??= await _readImageBytes(file);
        final mime = attachment.mimeType ??= _mimeOf(file.name);
        attachment.kind = 'image';
        final encoded = attachment.base64Data ??= base64Encode(raw);
        final source = await _team.addImageSource(file.name, encoded, mime);
        if (!mounted) return;
        setState(() {
          attachment.id = source['id'] as String;
          if (!widget.routerSupportsImages) {
            _sourceError = '当前总协调模型不支持直接看图，可在模型设置中切换视觉模型。';
          }
        });
        return;
      }

      if (attachment.content == null &&
          _convertedDocExtensions.contains(ext)) {
        if (file.path.isEmpty || !File(file.path).existsSync()) {
          throw const FormatException('无法读取该文档文件路径。');
        }
        attachment.content = await _readConvertedSource(file.path);
      }

      late final String content;
      if (attachment.content != null) {
        content = attachment.content!;
      } else {
        try {
          content = attachment.content = await _readSource(file);
        } on FormatException {
          if (file.path.isNotEmpty &&
              File(file.path).existsSync() &&
              documentExtensions.contains(ext)) {
            content = attachment.content = await _readConvertedSource(file.path);
          } else {
            rethrow;
          }
        }
      }

      if (!mounted) return;
      final source = await _team.addSource(file.name, content);
      if (!mounted) return;
      setState(() {
        attachment.id = source['id'] as String;
        attachment.content = null;
      });
    } on FormatException catch (error) {
      if (mounted) setState(() => attachment.error = error.message);
    } catch (error) {
      if (mounted) setState(() => attachment.error = teamErrorText(error));
    } finally {
      if (mounted) setState(() => attachment.loading = false);
    }
  }

  Future<Uint8List> _readImageBytes(XFile file) async {
    const tooBig = FormatException('请选择 8 MiB 以内的图片文件。');
    if (await file.length() > _maxImageBytes) throw tooBig;
    final builder = BytesBuilder(copy: false);
    await for (final chunk in file.openRead()) {
      if (builder.length + chunk.length > _maxImageBytes) throw tooBig;
      builder.add(chunk);
    }
    final data = builder.takeBytes();
    if (data.isEmpty) throw const FormatException('图片文件为空。');
    return data;
  }

  Future<String> _readConvertedSource(String path) async {
    final converted = await _team.convertDocument(path);
    final text = converted['text'];
    if (converted['truncated'] == true ||
        (text is String && utf8.encode(text).length > _sourceByteLimit)) {
      throw const FormatException('文档转成文本后超过大小上限，请分拆成更小的文件再添加。');
    }
    if (text is! String) throw const FormatException('无法读取文档正文。');
    return text;
  }

  Future<String> _readSource(XFile file) async {
    if (file.name.length > 100) {
      throw const FormatException('文件名最多 100 个字符。');
    }
    const invalidText = FormatException('请选择 512 KiB 以内的 UTF-8 文本。');
    if (await file.length() > _sourceByteLimit) throw invalidText;
    final bytes = BytesBuilder(copy: false);
    await for (final chunk in file.openRead()) {
      if (bytes.length + chunk.length > _sourceByteLimit) throw invalidText;
      bytes.add(chunk);
    }
    final data = bytes.takeBytes();
    try {
      final content = utf8.decode(data);
      if (!content.contains('\x00')) {
        // Utf8Decoder consumes the BOM. Preserve it in the stored original.
        final hasBom =
            data.length >= 3 &&
            data[0] == 0xef &&
            data[1] == 0xbb &&
            data[2] == 0xbf;
        return hasBom ? '\ufeff$content' : content;
      }
    } on FormatException {
      throw invalidText;
    }
    throw invalidText;
  }

  void _inspectMessage(String id) => unawaited(
    _inspect(
      title: '消息原话',
      load: () async {
        final message = await _team.message(id);
        final taskId = message['taskId'];
        final task = taskId == null
            ? null
            : _team.tasks.where((row) => row['id'] == taskId).firstOrNull;
        final title = task?['title'];
        final role = _messageRole(message);
        return (
          heading: title is String && title.isNotEmpty
              ? '$role · $title'
              : role,
          text: teamMessageRecordText(message),
          imageBase64: null,
        );
      },
    ),
  );

  void _inspectSource(String id) {
    final team = _team;
    unawaited(_inspect(
      title: '原始资料',
      load: () async {
        final record = await team.source(id);
        final source = asJsonMap(record['source']);
        final isImage = source['kind'] == 'image';
        final content = record['content'] as String? ?? '';
        return (
          heading: teamSourceLabel(
            source['name'] as String,
            teamSourceOrdinals(team.sources)[id],
          ),
          text: isImage ? '' : content,
          imageBase64: isImage ? content : null,
        );
      },
    ));
  }

  Future<void> _inspect({
    required String title,
    required Future<({String heading, String text, String? imageBase64})>
        Function() load,
  }) => showDialog<void>(
    context: context,
    builder: (_) => _TeamChatRecordDialog(title: title, load: load),
  );

  @override
  Widget build(BuildContext context) {
    if (!widget.visible) return const SizedBox.shrink();
    return DropTarget(
      enable: widget.visible && _canRead && !_sending && !_picking && showsOnScreen(context),
      onDragEntered: (_) => setState(() => _dragging = true),
      onDragExited: (_) => setState(() => _dragging = false),
      onDragDone: (details) {
        setState(() => _dragging = false);
        unawaited(_addPaths([for (final f in details.files) f.path]));
      },
      child: ListenableBuilder(
        listenable: _team,
        builder: (context, _) {
          final rows = _TeamChatRows(
            messages: _team.messages,
            tasks: _team.tasks,
            attempts: _team.attempts,
            sources: _team.sources,
          );
          final empty =
              rows.messages.isEmpty &&
              !_team.hasMoreHistory &&
              _team.initialized &&
              !_team.loading;
          if (empty && !widget.docked) {
            return PaintingBackdrop(
              surface: PaintingSurface.home,
              animate: true,
              child: Center(
                child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(20, 16, 20, 36),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const HomeButterflyMark(),
                      const SizedBox(height: 14),
                      const ShellGreeting('把任务交给总协调'),
                      const SizedBox(height: 22),
                      _composer(context, rows.messages, home: true),
                    ],
                  ),
                ),
              ),
            );
          }

          return LayoutBuilder(
            builder: (context, bounds) {
              final height = math.max(
                0.0,
                bounds.maxHeight - (widget.docked ? _dockHeaderHeight : 0),
              );
              // Keep some of the conversation visible even with a full draft.
              final historySpace = math.min(24.0, height / 10);
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (widget.docked) _dockHeader(context),
                  Expanded(
                    child: empty
                        ? _dockEmptyPrompt(context)
                        : _history(context, rows),
                  ),
                  _composer(
                    context,
                    rows.messages,
                    maxHeight: height - historySpace,
                  ),
                ],
              );
            },
          );
        },
      ),
    );
  }

  Widget _dockHeader(BuildContext context) {
    final colors = context.colors;
    return Container(
      height: _dockHeaderHeight,
      padding: const EdgeInsets.symmetric(horizontal: 14),
      decoration: BoxDecoration(
        color: colors.sidebar.withValues(alpha: 0.55),
        border: Border(bottom: BorderSide(color: colors.hairline)),
      ),
      child: Row(
        children: [
          ButterflyMark(
            size: 16 * 625.38 / 1024,
            semanticLabel: '总协调',
          ),
          const SizedBox(width: 8),
          Text('总协调', style: context.text.titleSmall),
          const Spacer(),
          if (widget.onToggleDock != null)
            IconButton(
              key: const ValueKey('team-chat-toggle-dock'),
              tooltip: widget.dockMode == 'right' ? '移至下方' : '移至右侧',
              onPressed: widget.onToggleDock,
              style: IconButton.styleFrom(
                fixedSize: const Size(28, 28),
                minimumSize: const Size(28, 28),
                padding: EdgeInsets.zero,
              ),
              icon: Transform.rotate(
                angle: widget.dockMode == 'right' ? math.pi / 2 : 0,
                child: ProtoIcon('panel', size: 15, color: colors.ink2),
              ),
            ),
        ],
      ),
    );
  }

  Widget _dockEmptyPrompt(BuildContext context) {
    final colors = context.colors;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const ButterflyMark(size: 28),
            const SizedBox(height: 10),
            Text(
              '把任务交给总协调',
              style: context.text.titleMedium?.copyWith(color: colors.ink),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 6,
              runSpacing: 6,
              alignment: WrapAlignment.center,
              children: [
                for (final prompt in const ['并行调研这两份资料', '核对并汇总关键结论'])
                  ShellExample(
                    prompt,
                    onPressed: () {
                      _draft.value = TextEditingValue(
                        text: prompt,
                        selection: TextSelection.collapsed(
                          offset: prompt.length,
                        ),
                      );
                      _focus.requestFocus();
                    },
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _history(BuildContext context, _TeamChatRows rows) {
    if (rows.messages.isEmpty && !_team.hasMoreHistory) {
      return Center(
        child: _team.loading
            ? const CircularProgressIndicator(semanticsLabel: '正在读取对话')
            : const SizedBox.shrink(),
      );
    }
    final count = rows.messages.length;
    final canPage = _team.hasMoreHistory;
    final horizontalPad = widget.docked ? 14.0 : 24.0;
    if (_logRevision != _team.snapshotRevision) {
      _logRevision = _team.snapshotRevision;
      _firstVisibleSeq = null;
    }
    _firstVisibleSeq ??= rows.messages.firstOrNull?['createdSeq'] as int?;
    // The first visible record starts the centered sliver. Loading history
    // grows above this point and new replies grow below it.
    final firstVisibleSeq = _firstVisibleSeq;
    final olderCount = firstVisibleSeq == null
        ? 0
        : rows.messages.takeWhile((row) => (row['createdSeq'] as int) < firstVisibleSeq).length;
    const center = ValueKey('team-chat-center');
    final log = SelectionArea(
      child: Builder(
        builder: (context) {
          final registrar = SelectionContainer.maybeOf(context)!;
          Widget messageRow(int index) {
            final message = rows.messages[index];
            final preceding = index > 0 ? rows.messages[index - 1] : null;
            return SelectionRegistrarScope(
              key: ValueKey('team-chat-message-${message['id']}'),
              registrar: registrar,
              child: Center(
                child: SizedBox(
                  // Short messages still align to the full reading column.
                  width: widget.docked
                      ? double.infinity
                      : AppTokens.contentMaxWidth,
                  child: Padding(
                    padding: EdgeInsets.symmetric(horizontal: horizontalPad),
                    child: _TeamChatMessage(
                      message: message,
                      rows: rows,
                      precedingQuestionId: switch (preceding) {
                        {'role': 'user', 'id': final String id} => id,
                        _ => null,
                      },
                      stopping:
                          _cancellingTurnId != null &&
                          _cancellingTurnId == message['turnId'],
                      onOpenTask: widget.onOpenTask,
                      onOpenMessage: _canRead ? _inspectMessage : null,
                      onOpenSource: _canRead ? _inspectSource : null,
                    ),
                  ),
                ),
              ),
            );
          }

          int? messageIndex(Key key) => key is ValueKey<String> ? rows.messagePositions[key.value] : null;

          return SelectionContainer.disabled(
            child: _TeamChatScrollView(
              key: const ValueKey('team-chat-log'),
              controller: _scroll,
              center: center,
              slivers: [
                if (canPage) SliverToBoxAdapter(child: _historyHeader(context)),
                if (olderCount > 0)
                  SliverList.builder(
                    itemCount: olderCount,
                    itemBuilder: (_, index) => messageRow(olderCount - 1 - index),
                    findChildIndexCallback: (key) {
                      final index = messageIndex(key);
                      return index != null && index < olderCount ? olderCount - 1 - index : null;
                    },
                  ),
                SliverList.builder(
                  key: center,
                  itemCount: count - olderCount,
                  itemBuilder: (_, index) => messageRow(index + olderCount),
                  findChildIndexCallback: (key) {
                    final index = messageIndex(key);
                    return index != null && index >= olderCount ? index - olderCount : null;
                  },
                ),
                const SliverToBoxAdapter(child: SizedBox(height: 14)),
              ],
            ),
          );
        },
      ),
    );
    return Stack(
      fit: StackFit.expand,
      children: [
        NotificationListener<ScrollMetricsNotification>(
          onNotification: (_) {
            _scroll.updateFollowing();
            return false;
          },
          child: log,
        ),
        Positioned(
          right: horizontalPad,
          bottom: 6,
          child: ValueListenableBuilder(
            valueListenable: _scroll.following,
            builder: (context, atLatest, _) => atLatest
                ? const SizedBox.shrink()
                : IconButton(
                    key: const ValueKey('team-chat-latest'),
                    tooltip: '回到底部，并跟着新内容',
                    onPressed: _scroll.toLatest,
                    icon: const Icon(Icons.arrow_downward_rounded, size: 18),
                    style: IconButton.styleFrom(
                      backgroundColor: context.colors.card,
                      foregroundColor: context.colors.ink,
                      side: BorderSide(color: context.colors.border),
                    ),
                  ),
          ),
        ),
      ],
    );
  }

  Widget _historyHeader(BuildContext context) {
    final error = _historyError;
    final retry = error != null && error.revision == _team.snapshotRevision;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        children: [
          if (retry) _notice(context, error.text, danger: true),
          ShellButton(
            _team.loadingHistory
                ? '正在读取较早消息…'
                : retry
                ? '重新读取更早消息'
                : '查看更早消息',
            key: const ValueKey('team-chat-history'),
            small: true,
            icon: Icons.keyboard_arrow_up,
            onPressed: _canRead && !_team.loadingHistory ? _loadHistory : null,
          ),
        ],
      ),
    );
  }

  Widget _composer(
    BuildContext context,
    List<Json> messages, {
    bool home = false,
    double maxHeight = double.infinity,
  }) {
    final colors = context.colors;
    final reason = _team.availability['reason'] as String?;
    final unavailable = _team.initialized && !_team.available;
    final received = _receivedId;
    final compact = maxHeight < 240;
    final pad = home
        ? EdgeInsets.zero
        : compact
        ? const EdgeInsets.fromLTRB(12, 2, 12, 6)
        : widget.docked
        ? const EdgeInsets.fromLTRB(12, 4, 12, 12)
        : const EdgeInsets.fromLTRB(24, 6, 24, 18);
    final notices = [
      if (unavailable)
        _notice(
          context,
          reason == null ? '仍可查看记录。恢复记忆后可继续发送。' : '$reason 仍可查看记录。',
        ),
      if (_sendError case final error?) _notice(context, error, danger: true),
      if (_sourceError case final error?) _notice(context, error, danger: true),
      if (_sending)
        _notice(context, '正在发送…')
      else if (received != null &&
          !messages.any((row) => row['id'] == received))
        _notice(context, '已收件，正在同步对话记录。'),
    ];
    final dragHint = _dragging
        ? Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(
              '松开以添加资料或图片',
              style: context.text.bodySmall?.copyWith(color: colors.accent),
            ),
          )
        : null;
    final compactNotices = [
      if (compact) ...notices,
      if (compact && dragHint != null) dragHint,
    ];
    final showTray =
        _attachments.isNotEmpty || dragHint != null || compactNotices.isNotEmpty;
    final tray = showTray
        ? _attachmentTray(
            context,
            compact: compact,
            leading: compact ? null : dragHint,
            notices: compactNotices,
          )
        : null;
    final input = TextField(
      key: const ValueKey('team-chat-input'),
      controller: _draft,
      focusNode: _focus,
      minLines: compact ? 1 : 2,
      maxLines: 4,
      keyboardType: TextInputType.multiline,
      style: context.text.bodyMedium?.copyWith(
        height: 1.6,
        fontFamily: AppTokens.kaiFamily,
        fontFamilyFallback: AppTokens.kaiFallback,
        fontStyle: FontStyle.normal,
      ),
      decoration: InputDecoration(
        hintText: '交代一件事，或问问进展',
        border: InputBorder.none,
        enabledBorder: InputBorder.none,
        focusedBorder: InputBorder.none,
        disabledBorder: InputBorder.none,
        filled: false,
        contentPadding: EdgeInsets.symmetric(vertical: compact ? 4 : 6),
      ),
    );
    final toolbar = _composerToolbar(context);
    final panel = ListenableBuilder(
      listenable: _focus,
      builder: (context, child) => AnimatedContainer(
        duration: AppTokens.motion(context, AppTokens.fast),
        curve: AppTokens.curve,
        decoration: conversationComposerDecoration(
          context,
          focused: _focus.hasFocus,
          dragging: _dragging,
        ),
        padding: EdgeInsets.fromLTRB(
          widget.docked ? 14 : 20,
          compact ? 4 : 10,
          widget.docked ? 14 : 20,
          compact ? 4 : 8,
        ),
        child: child,
      ),
      child: LayoutBuilder(
        builder: (context, bounds) {
          const toolbarHeight = 42.0;
          const toolbarGap = 4.0;
          // The editor and the details each get a scrollable viewport.
          final traySpace = tray == null
              ? 0.0
              : math.min(48.0, bounds.maxHeight / 4);
          final inputHeight = math.max(
            0.0,
            bounds.maxHeight - toolbarHeight - toolbarGap - traySpace,
          );
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (tray != null)
                if (home) tray else Flexible(child: tray),
              ConstrainedBox(
                constraints: BoxConstraints(maxHeight: inputHeight),
                child: input,
              ),
              const SizedBox(height: toolbarGap),
              ConstrainedBox(
                constraints: const BoxConstraints(maxHeight: toolbarHeight),
                child: toolbar,
              ),
            ],
          );
        },
      ),
    );

    return Align(
      alignment: Alignment.bottomCenter,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxWidth: home
              ? homeContentMaxWidth
              : widget.docked
              ? double.infinity
              : AppTokens.contentMaxWidth,
          maxHeight: maxHeight,
        ),
        child: Padding(
          padding: pad,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (!compact && notices.isNotEmpty)
                ConstrainedBox(
                  constraints: BoxConstraints(maxHeight: maxHeight / 5),
                  child: SingleChildScrollView(
                    primary: false,
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: notices,
                    ),
                  ),
                ),
              if (home) panel else Flexible(child: panel),
            ],
          ),
        ),
      ),
    );
  }

  Widget _composerToolbar(BuildContext context) {
    final routerTurnId = _team.activeRouterTurnId;
    final pillParts = [
      if (widget.routerModelLabel case final model? when model.isNotEmpty)
        model,
      if (widget.routerEffortLabel case final effort? when effort.isNotEmpty)
        effort,
    ];
    final settingsLabel = pillParts.isEmpty ? '模型设置' : pillParts.join(' · ');
    final usage = _team.routerUsage;
    final showRing =
        usage != null ||
        (widget.routerContextWindow != null && widget.onOpenSettings != null);

    return Row(
      children: [
        ComposerToolbarButton(
          key: const ValueKey('team-chat-add-source'),
          icon: 'attach',
          tooltip: '添加文本、文档或图片（支持拖入或 ${HeldKeys.primaryLabel}+V 粘贴）',
          onTap:
              _canRead &&
                  !_sending &&
                  !_picking &&
                  _attachments.length < _attachmentLimit
              ? _pickAttachments
              : null,
        ),
        if (widget.onOpenSettings != null)
          Expanded(
            child: Align(
              alignment: Alignment.centerRight,
              child: TextButton(
                key: const ValueKey('team-chat-settings'),
                style: shellButtonStyle(
                  context,
                  ShellButtonKind.ghost,
                  small: true,
                ),
                onPressed: widget.onOpenSettings,
                child: Text(
                  settingsLabel,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ),
          )
        else
          const Spacer(),
        if (showRing) ...[
          const SizedBox(width: 4),
          _TeamContextRing(
            usage: usage,
            fallbackWindow: widget.routerContextWindow,
            onTap: widget.onOpenSettings,
          ),
        ],
        const SizedBox(width: 6),
        ValueListenableBuilder(
          valueListenable: _draft,
          builder: (context, _, _) {
            final stopTurnId = _hasDraftPayload ? null : routerTurnId;
            final stopping =
                stopTurnId != null &&
                (_cancellingTurnId == stopTurnId || _team.routerStopping);
            return ConversationSendButton(
              buttonKey: const ValueKey('team-chat-send'),
              stop: stopTurnId != null,
              tooltip: stopTurnId == null
                  ? '发送（Enter）'
                  : stopping
                  ? '正在停止…'
                  : '停止当前回复',
              onPressed: stopTurnId != null
                  ? (_canRead && !stopping && _cancellingTurnId == null
                      ? () => _cancelRouter(stopTurnId)
                      : null)
                  : (_canSend && _hasDraftPayload ? _send : null),
            );
          },
        ),
      ],
    );
  }

  Widget _attachmentTray(
    BuildContext context, {
    required bool compact,
    Widget? leading,
    required List<Widget> notices,
  }) {
    final colors = context.colors;
    final sourceOrdinals = teamSourceOrdinals(_team.sources);
    return Padding(
      padding: EdgeInsets.only(
        bottom: compact ? 4 : (_attachments.isNotEmpty ? 8 : 0),
      ),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxHeight: compact ? double.infinity : 120),
        child: SingleChildScrollView(
          // Show a new error even when the user has been reading older attachments.
          key: compact ? ValueKey((_sendError, _sourceError)) : null,
          primary: false,
          reverse: compact,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              ?leading,
              for (final attachment in _attachments)
                Row(
                  children: [
                    if (attachment.loading)
                      const SizedBox.square(
                        dimension: 16,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          semanticsLabel: '正在登记资料',
                        ),
                      )
                    else if (attachment.base64Data case final encoded?)
                      SizedBox.square(
                        dimension: 28,
                        child: ImageThumb(
                          key: attachment.id == null
                              ? ObjectKey(attachment)
                              : ValueKey('team-chat-draft-image-${attachment.id}'),
                          base64: encoded,
                          height: 28,
                        ),
                      ),
                    if (attachment.loading || attachment.base64Data != null)
                      const SizedBox(width: 8),
                    Expanded(
                      child: attachment.id != null
                          ? TextButton(
                              key: ValueKey(
                                'team-chat-draft-source-${attachment.id}',
                              ),
                              style: TextButton.styleFrom(
                                alignment: Alignment.centerLeft,
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 4,
                                  vertical: 2,
                                ),
                              ),
                              onPressed: _canRead
                                  ? () => _inspectSource(attachment.id!)
                                  : null,
                              child: Text(
                                teamSourceLabel(
                                  attachment.file.name,
                                  sourceOrdinals[attachment.id],
                                ),
                                overflow: TextOverflow.ellipsis,
                              ),
                            )
                          : Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  attachment.file.name,
                                  overflow: TextOverflow.ellipsis,
                                  style: context.text.bodySmall?.copyWith(
                                    color: colors.ink,
                                  ),
                                ),
                                if (attachment.error case final error?)
                                  _notice(context, error, danger: true),
                              ],
                            ),
                    ),
                    if (attachment.error != null)
                      IconButton(
                        tooltip: '重新添加 ${attachment.file.name}',
                        onPressed: _canRead && !_picking
                            ? () => _importAttachment(attachment)
                            : null,
                        icon: const Icon(Icons.refresh, size: 18),
                      ),
                    IconButton(
                      tooltip: '从消息移除 ${attachment.file.name}',
                      onPressed: _picking || _sending || attachment.loading
                          ? null
                          : () => setState(() {
                              _attachments.remove(attachment);
                              _sourceError = null;
                            }),
                      icon: const Icon(Icons.close, size: 18),
                    ),
                  ],
                ),
              ...notices,
            ],
          ),
        ),
      ),
    );
  }

  Widget _notice(BuildContext context, String text, {bool danger = false}) =>
      Semantics(
        liveRegion: true,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 3),
          child: Text(
            text,
            style: context.text.bodySmall?.copyWith(
              color: danger ? context.colors.danger : context.colors.muted,
            ),
          ),
        ),
      );
}

class _TeamChatScrollView extends CustomScrollView {
  const _TeamChatScrollView({super.key, super.controller, super.center, required super.slivers});

  @override
  Widget buildViewport(
    BuildContext context,
    ViewportOffset offset,
    AxisDirection axisDirection,
    List<Widget> slivers,
  ) => _TeamChatViewport(center: center, offset: offset, slivers: slivers);
}

class _TeamChatViewport extends Viewport {
  _TeamChatViewport({required super.center, required super.offset, required super.slivers})
      : super(anchor: 1);

  @override
  RenderViewport createRenderObject(BuildContext context) => _TeamChatRenderViewport(
    crossAxisDirection: Viewport.getDefaultCrossAxisDirection(context, axisDirection),
    offset: offset,
    anchor: anchor,
  );
}

class _TeamChatRenderViewport extends RenderViewport {
  _TeamChatRenderViewport({required super.crossAxisDirection, required super.offset, required super.anchor});

  @override
  double scrollOffsetOf(RenderSliver child, double scrollOffsetWithinChild) {
    // Flutter's reveal calculation uses the sliver origin and assumes it is
    // at the top. Include the bottom anchor for focus and ensureVisible.
    return super.scrollOffsetOf(child, scrollOffsetWithinChild) + size.height * anchor;
  }
}

class _TeamChatScrollController extends ScrollController {
  _TeamChatScrollController() {
    addListener(updateFollowing);
  }

  final following = ValueNotifier(true);

  void updateFollowing() {
    if (hasClients && position.hasContentDimensions) {
      following.value = position.maxScrollExtent - offset <= 2;
    }
  }

  void toLatest() {
    following.value = true;
    if (hasClients && position.hasContentDimensions) jumpTo(position.maxScrollExtent);
  }

  @override
  ScrollPosition createScrollPosition(
    ScrollPhysics physics,
    ScrollContext context,
    ScrollPosition? oldPosition,
  ) => _TeamChatScrollPosition(this, physics: physics, context: context, oldPosition: oldPosition);

  @override
  void dispose() {
    following.dispose();
    super.dispose();
  }
}

class _TeamChatScrollPosition extends ScrollPositionWithSingleContext {
  _TeamChatScrollPosition(
    this.owner, {
    required super.physics,
    required super.context,
    super.oldPosition,
  });

  final _TeamChatScrollController owner;

  @override
  bool applyContentDimensions(double minScrollExtent, double maxScrollExtent) {
    final settled = super.applyContentDimensions(minScrollExtent, maxScrollExtent);
    if (owner.following.value && hasPixels && pixels != maxScrollExtent &&
        activity is! DragScrollActivity && activity is! BallisticScrollActivity) {
      // Follow during layout so streaming text paints in its final position.
      correctPixels(maxScrollExtent);
      return false;
    }
    return settled;
  }
}

class _TeamContextRing extends StatelessWidget {
  const _TeamContextRing({
    required this.usage,
    this.fallbackWindow,
    this.onTap,
  });

  final Json? usage;
  final int? fallbackWindow;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final total = usage?['totalTokens'] as int?;
    final input = usage?['inputTokens'] as int?;
    final output = usage?['outputTokens'] as int?;
    final window = (usage?['contextWindow'] as int?) ?? fallbackWindow;
    final used = total ?? ((input != null && output != null) ? input + output : null);
    final double? fraction = (used != null && window != null && window > 0)
        ? (used / window).clamp(0.0, 1.0)
        : null;
    final tip = fraction == null
        ? (window == null ? '总协调上下文用量' : '总协调上下文上限 $window token')
        : '总协调已用 ${(fraction * 100).toStringAsFixed(fraction < 0.1 ? 1 : 0)}%（$used / $window token）';
    return Tooltip(
      message: tip,
      child: InkWell(
        key: const ValueKey('team-chat-context-ring'),
        customBorder: const CircleBorder(),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.all(5),
          child: ContextUsageRing(value: fraction),
        ),
      ),
    );
  }
}

class _TeamChatAttachment {
  _TeamChatAttachment(
    this.file, {
    this.kind = 'text',
    this.mimeType,
    this.bytes,
  });

  final XFile file;
  String kind;
  String? mimeType;
  Uint8List? bytes;
  String? base64Data;
  String? content;
  String? id;
  String? error;
  bool loading = false;
}
