import 'package:flutter/material.dart';
import 'package:local_auth/local_auth.dart';
import 'package:photo_manager/photo_manager.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api.dart';
import '../background.dart';
import '../store.dart';
import 'common.dart';
import 'login.dart';

class SettingsTab extends StatefulWidget {
  final Api api;
  final Creds creds;
  final LocalState st;
  const SettingsTab({super.key, required this.api, required this.creds, required this.st});
  @override
  State<SettingsTab> createState() => _SettingsTabState();
}

class _SettingsTabState extends State<SettingsTab> {
  String? conn;
  bool checking = false;
  LocalState get st => widget.st;

  Future<void> _check() async {
    setState(() {
      checking = true;
      conn = null;
    });
    final t0 = DateTime.now();
    try {
      final me = await widget.api.me();
      final ms = DateTime.now().difference(t0).inMilliseconds;
      setState(() => conn = '✓ Связь есть (${ms} мс). В облаке ${fmtNum((me['files'] as num).toInt())} ваших файлов.');
    } catch (e) {
      setState(() => conn = '✗ Нет связи: $e');
    } finally {
      setState(() => checking = false);
    }
  }

  Future<void> _logout() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Выйти из аккаунта?'),
        content: const Text('Автоматическая выгрузка остановится. Файлы в облаке и на телефоне не удаляются.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Отмена')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Выйти')),
        ],
      ),
    );
    if (ok != true) return;
    await widget.api.logout();
    await cancelBackground();
    await Creds.clear();
    if (!mounted) return;
    Navigator.of(context).pushAndRemoveUntil(MaterialPageRoute(builder: (_) => const LoginScreen()), (_) => false);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Настройки')),
      body: ListView(padding: const EdgeInsets.all(16), children: [
        Section(
          icon: Icons.account_circle_outlined,
          title: 'Аккаунт',
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(widget.creds.username, style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 4),
            SelectableText(widget.creds.url, style: Theme.of(context).textTheme.bodySmall),
            const SizedBox(height: 12),
            Wrap(spacing: 8, runSpacing: 8, children: [
              OutlinedButton.icon(
                onPressed: checking ? null : _check,
                icon: const Icon(Icons.network_check),
                label: const Text('Проверить связь'),
              ),
              OutlinedButton.icon(
                onPressed: () => launchUrl(Uri.parse(widget.creds.url), mode: LaunchMode.externalApplication),
                icon: const Icon(Icons.open_in_browser),
                label: const Text('Открыть в браузере'),
              ),
            ]),
            if (conn != null) Padding(padding: const EdgeInsets.only(top: 10), child: Text(conn!)),
          ]),
        ),
        Section(
          icon: Icons.security,
          title: 'Защита и уведомления',
          child: Column(children: [
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Вход по отпечатку / лицу'),
              subtitle: const Text('Спрашивать при открытии приложения'),
              value: st.biometric,
              onChanged: (v) async {
                if (v && !await LocalAuthentication().authenticate(localizedReason: 'Включить защиту FamilyCloud')) return;
                st.biometric = v;
                await st.save();
                setState(() {});
              },
            ),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Напоминать освободить место'),
              subtitle: const Text('Раз в месяц'),
              value: st.reminders,
              onChanged: (v) async {
                st.reminders = v;
                await st.save();
                setState(() {});
              },
            ),
          ]),
        ),
        Section(
          icon: Icons.battery_charging_full,
          title: 'Чтобы выгрузка работала в фоне',
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Text('На Xiaomi, Samsung и Huawei система «усыпляет» приложения. Откройте настройки приложения и:\n'
                '• Контроль активности / Батарея → «Нет ограничений»\n'
                '• Автозапуск → включить'),
            const SizedBox(height: 10),
            OutlinedButton.icon(onPressed: () => PhotoManager.openSetting(), icon: const Icon(Icons.settings_applications), label: const Text('Открыть настройки приложения')),
          ]),
        ),
        Section(
          icon: Icons.info_outline,
          title: 'О приложении',
          child: Text('FamilyCloud $appVersion\nФото хранятся на вашем компьютере, связь зашифрована.'),
        ),
        const SizedBox(height: 4),
        OutlinedButton.icon(
          onPressed: _logout,
          icon: const Icon(Icons.logout),
          label: const Text('Выйти из аккаунта'),
          style: OutlinedButton.styleFrom(foregroundColor: Theme.of(context).colorScheme.error),
        ),
      ]),
    );
  }
}
