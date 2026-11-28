import 'package:flutter/material.dart';
import 'package:pi_rpc/pi_rpc.dart';

import '../theme.dart';
import 'common.dart' show memoryImageOf, showImagePreview;
import 'craft_surface.dart';

/// Number only duplicate names. Timestamp and ID give every entry the same
/// position in the sidebar, sand table, and messages after a snapshot reload.
Map<String, int> teamSourceOrdinals(Iterable<Json> sources) {
  final groups = <String, List<({String id, int createdAt})>>{};
  for (final source in sources) {
    if (source case {'id': final String id, 'name': final String name}) {
      (groups[name] ??= []).add((
        id: id,
        createdAt: source['createdAt'] as int? ?? 0,
      ));
    }
  }
  final ordinals = <String, int>{};
  for (final group in groups.values) {
    if (group.length < 2) continue;
    group.sort((a, b) {
      final byTime = a.createdAt.compareTo(b.createdAt);
      return byTime == 0 ? a.id.compareTo(b.id) : byTime;
    });
    for (final (index, source) in group.indexed) {
      ordinals[source.id] = index + 1;
    }
  }
  return ordinals;
}

String teamSourceLabel(String name, int? ordinal) =>
    ordinal == null ? name : '第 $ordinal 份 · $name';

/// A contained preview that opens in the platform's full-size image reader.
class TeamImagePreview extends StatelessWidget {
  const TeamImagePreview({
    super.key,
    required this.base64,
    required this.maxHeight,
  });

  final String base64;
  final double maxHeight;

  @override
  Widget build(BuildContext context) {
    const unavailable = Text('无法预览图片内容');
    final MemoryImage image;
    try {
      image = memoryImageOf(base64);
    } on FormatException {
      return unavailable;
    }
    if (image.bytes.isEmpty) return unavailable;
    return ConstrainedBox(
      constraints: BoxConstraints(
        minWidth: 48,
        minHeight: 48,
        maxHeight: maxHeight,
      ),
      child: Material(
        color: context.colors.card,
        shape: craftSurfaceShape(context, radius: 8, engraved: false),
        clipBehavior: Clip.antiAlias,
        child: Image(
          image: image,
          fit: BoxFit.contain,
          gaplessPlayback: true,
          excludeFromSemantics: true,
          frameBuilder: (context, child, frame, _) => frame == null
              ? const _ImageLoading()
              : Tooltip(
                  message: '查看大图',
                  child: InkWell(
                    onTap: () => showImagePreview(context, base64),
                    child: child,
                  ),
                ),
          errorBuilder: (_, _, _) => const Padding(
            padding: EdgeInsets.all(8), child: unavailable,
          ),
        ),
      ),
    );
  }
}

class _ImageLoading extends StatelessWidget {
  const _ImageLoading();

  @override
  Widget build(BuildContext context) => const SizedBox.square(
    dimension: 48,
    child: Center(
      child: SizedBox.square(
        dimension: 16,
        child: CircularProgressIndicator(
          strokeWidth: 2,
          semanticsLabel: '正在解码图片',
        ),
      ),
    ),
  );
}
