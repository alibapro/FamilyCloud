import 'package:flutter/material.dart';
import 'package:photo_manager/photo_manager.dart';

import '../api.dart';
import '../background.dart';
import '../store.dart';
import '../sync.dart';
import 'common.dart';

/// Выгрузка фото с телефона на домашний сервер.
class BackupTab extends StatefulWidget {
  final Api api;
  final LocalState st;
  const BackupTab({super.key, required this.api, required this.st});
  @override
  State<BackupTab> createState() => _BackupTabState();
}

class _BackupTabState extends State<BackupTab> {
  late final SyncEngine engine = SyncEngine(widget.api, widget.st);
  Map<String, dynamic>? server;
  BackupStats? stats;
  SyncProgress? prog;
  bool running = false, cancel = false;
  String? error;

  LocalState get st => widget.st;

  @override
  void initState() {
    super.initState();
    _refresh();
  }

  Future<void> _refresh() async {
    try {
      final s = await engine.stats();
      if (mounted) setState(() => stats = s);
    } catch (_) {}
    try {
      final m = await widget.api.me();
      if (mounted) setState(() => server = m);
    } catch (e) {
      if (mounted) setState(() => error = 'Сервер недоступен: $e');
    }
  }

  Future<void> _sync() async {
    setState(() {
      running = true;
      cancel = false;
      error = null;
      prog = null;
    });
    try {
      final n = await engine.sync(onProgress: (p) {
        if (mounted) setState(() => prog = p);
      }, cancelled: () => cancel);
      if (mounted) snack(context, n == 0 ? 'Всё уже сохранено в облаке ✓' : 'Сохранено новых файлов: $n');
    } catch (e) {
      if (mounted) setState(() => error = 'Ошибка: $e');
    } finally {
      if (mounted) setState(() => running = false);
      await _refresh();
    }
  }

  Future<void> _saveSettings() async {
    await st.save();
    if (st.autoBackup) {
      await registerBackground(st);
    } else {
      await cancelBackground();
    }
    setState(() {});
    _refresh();
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final s = stats;
    final done = s != null && s.pending == 0;
    return Scaffold(
      appBar: AppBar(title: const Text('Выгрузка на сервер')),
      body: RefreshIndicator(
        onRefresh: _refresh,
        child: ListView(padding: const EdgeInsets.all(16), children: [
          // ---- главное состояние
          Card(
            elevation: 0,
            color: done ? Colors.green.withValues(alpha: 0.12) : cs.primaryContainer,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
            child: Padding(
              padding: const EdgeInsets.all(20),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(children: [
                  Icon(done ? Icons.check_circle : Icons.cloud_upload, size: 36, color: done ? Colors.green : cs.primary),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Text(
                      s == null
                          ? 'Считаю фото на телефоне…'
                          : done
                              ? 'Все фото и видео сохранены'
                              : 'Не сохранено: ${fmtNum(s.pending)} ${plural(s.pending, 'файл', 'файла', 'файлов')}',
                      style: Theme.of(context).textTheme.titleLarge,
                    ),
                  ),
                ]),
                if (s != null) ...[
                  const SizedBox(height: 8),
                  Text('На телефоне ${fmtNum(s.onPhone)} · в облаке ${fmtNum(s.uploaded)} · последняя выгрузка: ${fmtAgo(st.lastSyncMs)}'),
                ],
                if (running) ...[
                  const SizedBox(height: 16),
                  LinearProgressIndicator(value: prog?.overall, minHeight: 8, borderRadius: BorderRadius.circular(4)),
                  const SizedBox(height: 8),
                  Text(prog == null
                      ? 'Подготовка…'
                      : prog!.name.isEmpty
                          ? 'Завершаю…'
                          : '${prog!.done + 1} из ${prog!.total}: ${prog!.name} (${(prog!.fileFraction * 100).round()}%)'),
                ],
                const SizedBox(height: 16),
                Row(children: [
                  Expanded(
                    child: running
                        ? OutlinedButton.icon(onPressed: () => setState(() => cancel = true), icon: const Icon(Icons.stop), label: const Text('Остановить'))
                        : FilledButton.icon(onPressed: _sync, icon: const Icon(Icons.cloud_upload), label: const Text('Выгрузить сейчас')),
                  ),
                ]),
                if (error != null) ...[
                  const SizedBox(height: 10),
                  Text(error!, style: TextStyle(color: cs.error)),
                ],
              ]),
            ),
          ),
          const SizedBox(height: 12),
          // ---- сервер
          if (server != null)
            Section(
              icon: Icons.dns_outlined,
              title: 'Облако',
              child: Wrap(spacing: 28, runSpacing: 12, children: [
                BigStat(fmtNum((server!['files'] as num).toInt()), 'ваших файлов'),
                BigStat(fmtBytes(server!['bytes'] as num), 'занято'),
                BigStat(fmtBytes(server!['free_bytes'] as num), 'свободно на дисках'),
                BigStat(server!['mirror'] == true ? '2 копии' : '1 копия', server!['mirror'] == true ? 'на разных дисках' : 'второй диск не подключён'),
              ]),
            ),
          // ---- настройки выгрузки
          Section(
            icon: Icons.tune,
            title: 'Как выгружать',
            child: Column(children: [
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Автоматически'),
                subtitle: const Text('Примерно каждые 6 часов, сама, в фоне'),
                value: st.autoBackup,
                onChanged: (v) {
                  st.autoBackup = v;
                  _saveSettings();
                },
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Только по Wi-Fi'),
                subtitle: const Text('Не тратить мобильный интернет'),
                value: st.wifiOnly,
                onChanged: (v) {
                  st.wifiOnly = v;
                  _saveSettings();
                },
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Только во время зарядки'),
                value: st.chargingOnly,
                onChanged: (v) {
                  st.chargingOnly = v;
                  _saveSettings();
                },
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: const Text('Выгружать видео'),
                subtitle: const Text('Видео занимают много места и трафика'),
                value: st.includeVideos,
                onChanged: (v) {
                  st.includeVideos = v;
                  _saveSettings();
                },
              ),
              ListTile(
                contentPadding: EdgeInsets.zero,
                leading: const Icon(Icons.folder_copy_outlined),
                title: const Text('Какие альбомы выгружать'),
                subtitle: Text(st.albums == null ? 'Все фото телефона' : 'Выбрано альбомов: ${st.albums!.length}'),
                trailing: const Icon(Icons.chevron_right),
                onTap: () async {
                  await Navigator.of(context).push(MaterialPageRoute(builder: (_) => AlbumsPicker(st: st)));
                  _saveSettings();
                },
              ),
            ]),
          ),
        ]),
      ),
    );
  }
}

/// Выбор альбомов телефона (например, без WhatsApp и скриншотов).
class AlbumsPicker extends StatefulWidget {
  final LocalState st;
  const AlbumsPicker({super.key, required this.st});
  @override
  State<AlbumsPicker> createState() => _AlbumsPickerState();
}

class _AlbumsPickerState extends State<AlbumsPicker> {
  List<AssetPathEntity>? albums;
  final counts = <String, int>{};
  late Set<String> selected;
  late bool all = widget.st.albums == null;

  @override
  void initState() {
    super.initState();
    selected = {...?widget.st.albums};
    _load();
  }

  Future<void> _load() async {
    final list = await SyncEngine.phoneAlbums();
    for (final a in list) {
      counts[a.id] = await a.assetCountAsync;
    }
    list.sort((a, b) => (counts[b.id] ?? 0).compareTo(counts[a.id] ?? 0));
    if (all) selected = list.map((a) => a.id).toSet();
    if (mounted) setState(() => albums = list);
  }

  Future<void> _save() async {
    final list = albums ?? [];
    widget.st.albums = (all || selected.length == list.length) ? null : selected.toList();
    await widget.st.save();
  }

  @override
  Widget build(BuildContext context) {
    final list = albums;
    return PopScope(
      onPopInvokedWithResult: (didPop, _) => _save(),
      child: Scaffold(
        appBar: AppBar(title: const Text('Альбомы для выгрузки')),
        body: list == null
            ? const Center(child: CircularProgressIndicator())
            : ListView(children: [
                SwitchListTile(
                  title: const Text('Все фото телефона'),
                  subtitle: const Text('Включая новые альбомы, которые появятся позже'),
                  value: all,
                  onChanged: (v) => setState(() {
                    all = v;
                    if (v) selected = list.map((a) => a.id).toSet();
                  }),
                ),
                const Divider(),
                for (final a in list)
                  CheckboxListTile(
                    title: Text(a.name.isEmpty ? 'Без названия' : a.name),
                    subtitle: Text('${fmtNum(counts[a.id] ?? 0)} файлов'),
                    value: selected.contains(a.id),
                    onChanged: all
                        ? null
                        : (v) => setState(() {
                              if (v == true) {
                                selected.add(a.id);
                              } else {
                                selected.remove(a.id);
                              }
                            }),
                  ),
                const Padding(
                  padding: EdgeInsets.all(16),
                  child: Text('Совет: отключите «WhatsApp» и «Скриншоты», если не хотите хранить их в семейном альбоме.'),
                ),
              ]),
      ),
    );
  }
}
