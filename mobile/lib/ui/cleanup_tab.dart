import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:photo_manager/photo_manager.dart';

import '../api.dart';
import '../store.dart';
import '../sync.dart';
import 'common.dart';

/// Освободить место: удалить с телефона то, что уже надёжно лежит на сервере.
class CleanupTab extends StatefulWidget {
  final Api api;
  final LocalState st;
  const CleanupTab({super.key, required this.api, required this.st});
  @override
  State<CleanupTab> createState() => _CleanupTabState();
}

class _CleanupTabState extends State<CleanupTab> {
  late final SyncEngine engine = SyncEngine(widget.api, widget.st);
  CleanupPlan? plan;
  bool busy = false;
  String status = '';

  LocalState get st => widget.st;

  Future<void> _check() async {
    setState(() {
      busy = true;
      plan = null;
      status = 'Сначала сохраняю новые фото…';
    });
    try {
      await engine.sync(onProgress: (p) {
        if (mounted) setState(() => status = p.name.isEmpty ? 'Проверяю файлы на сервере…' : 'Сохраняю ${p.done + 1} из ${p.total}…');
      });
      if (mounted) setState(() => status = 'Проверяю файлы на сервере…');
      final pl = await engine.planCleanup();
      if (mounted) {
        setState(() {
          plan = pl;
          status = '';
        });
      }
    } catch (e) {
      if (mounted) setState(() => status = 'Ошибка: $e');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _delete() async {
    final p = plan!;
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Удалить с телефона?'),
        content: Text('${fmtNum(p.assets.length)} ${plural(p.assets.length, 'файл', 'файла', 'файлов')} (${fmtBytes(p.bytes)}).\n\n'
            'Каждый файл проверен: он лежит в облаке${p.skippedNotOnServer > 0 ? '' : ' на обоих дисках'}. В облаке они останутся.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Отмена')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Удалить с телефона')),
        ],
      ),
    );
    if (ok != true) return;
    setState(() {
      busy = true;
      status = 'Удаляю… Подтвердите в окне телефона.';
    });
    try {
      final n = await engine.executeCleanup(p);
      if (mounted) {
        setState(() {
          plan = null;
          status = '';
        });
        snack(context, 'Освобождено: ${fmtNum(n)} ${plural(n, 'файл', 'файла', 'файлов')}');
      }
    } catch (e) {
      if (mounted) setState(() => status = 'Ошибка: $e');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final p = plan;
    return Scaffold(
      appBar: AppBar(title: const Text('Освободить место')),
      body: ListView(padding: const EdgeInsets.all(16), children: [
        Section(
          icon: Icons.history,
          title: 'Удалять с телефона фото старше',
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            SegmentedButton<int>(
              segments: const [
                ButtonSegment(value: 30, label: Text('1 мес')),
                ButtonSegment(value: 90, label: Text('3 мес')),
                ButtonSegment(value: 180, label: Text('6 мес')),
                ButtonSegment(value: 365, label: Text('1 год')),
              ],
              selected: {st.cutoffDays},
              onSelectionChanged: (v) async {
                st.cutoffDays = v.first;
                await st.save();
                setState(() => plan = null);
              },
            ),
            const SizedBox(height: 10),
            Text('Свежие фото останутся на телефоне. Последняя очистка: ${fmtAgo(st.lastCleanupMs)}.',
                style: Theme.of(context).textTheme.bodySmall),
          ]),
        ),
        if (p == null)
          FilledButton.icon(
            onPressed: busy ? null : _check,
            icon: busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.search),
            label: const Padding(padding: EdgeInsets.symmetric(vertical: 12), child: Text('Посчитать, сколько можно освободить')),
          ),
        if (status.isNotEmpty) Padding(padding: const EdgeInsets.all(12), child: Text(status, textAlign: TextAlign.center)),
        if (p != null && p.assets.isEmpty)
          const Card(child: ListTile(leading: Icon(Icons.check_circle, color: Colors.green), title: Text('Удалять нечего'), subtitle: Text('Нет старых фото, которые уже сохранены в облаке.'))),
        if (p != null && p.assets.isNotEmpty) ...[
          Card(
            elevation: 0,
            color: cs.primaryContainer,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
            child: Padding(
              padding: const EdgeInsets.all(20),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text('Можно освободить ${fmtBytes(p.bytes)}', style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w700)),
                const SizedBox(height: 4),
                Text('${fmtNum(p.assets.length)} ${plural(p.assets.length, 'файл', 'файла', 'файлов')} — все проверены и лежат в облаке.'
                    '${p.skippedNotOnServer > 0 ? '\n${fmtNum(p.skippedNotOnServer)} ещё не подтверждены сервером — они останутся на телефоне.' : ''}'),
                const SizedBox(height: 14),
                FilledButton.icon(
                  onPressed: busy ? null : _delete,
                  icon: const Icon(Icons.delete_sweep),
                  label: const Text('Освободить место'),
                ),
                if (Platform.isIOS)
                  const Padding(padding: EdgeInsets.only(top: 8), child: Text('После этого очистите «Недавно удалённые» в приложении «Фото».')),
              ]),
            ),
          ),
          const SizedBox(height: 12),
          Text('Будут удалены с телефона (первые ${p.assets.length > 60 ? 60 : p.assets.length}):', style: Theme.of(context).textTheme.titleSmall),
          const SizedBox(height: 8),
          GridView.count(
            crossAxisCount: 4,
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            mainAxisSpacing: 3,
            crossAxisSpacing: 3,
            children: [for (final a in p.assets.take(60)) _Thumb(a)],
          ),
        ],
      ]),
    );
  }
}

class _Thumb extends StatelessWidget {
  final AssetEntity a;
  const _Thumb(this.a);
  @override
  Widget build(BuildContext context) => FutureBuilder<Uint8List?>(
        future: a.thumbnailDataWithSize(const ThumbnailSize.square(200)),
        builder: (c, snap) => ClipRRect(
          borderRadius: BorderRadius.circular(6),
          child: Stack(fit: StackFit.expand, children: [
            snap.data == null ? Container(color: Colors.black12) : Image.memory(snap.data!, fit: BoxFit.cover, gaplessPlayback: true),
            if (a.type == AssetType.video) const Align(alignment: Alignment.bottomRight, child: Padding(padding: EdgeInsets.all(4), child: Icon(Icons.videocam, color: Colors.white, size: 18))),
          ]),
        ),
      );
}
