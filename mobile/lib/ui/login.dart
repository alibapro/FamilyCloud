import 'dart:io';

import 'package:flutter/material.dart';
import 'package:photo_manager/photo_manager.dart';

import '../api.dart';
import '../background.dart';
import '../store.dart';
import 'home.dart';

/// Первый запуск: адрес облака, логин и пароль — с подсказками.
class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key});
  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final url = TextEditingController(text: 'https://');
  final user = TextEditingController();
  final pass = TextEditingController();
  bool busy = false, hide = true;
  String? error;

  Future<void> _login() async {
    setState(() {
      busy = true;
      error = null;
    });
    try {
      var u = url.text.trim();
      if (!u.startsWith('http')) u = 'https://$u';
      final api = Api(u);
      final res = await api.login(user.text.trim(), pass.text, Platform.isIOS ? 'iPhone' : 'Android');
      final creds = Creds(api.baseUrl, res['token'] as String, res['username'] as String);
      await creds.save();
      pass.clear();
      if (!mounted) return;
      Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => PermissionsScreen(creds: creds)));
    } on ApiException catch (e) {
      setState(() => error = e.status == 0 ? e.message : e.message);
    } on SocketException {
      setState(() => error = 'Сервер не отвечает. Проверьте адрес и что компьютер с облаком включён.');
    } catch (e) {
      setState(() => error = 'Не удалось подключиться: $e');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Scaffold(
      body: SafeArea(
        child: ListView(padding: const EdgeInsets.fromLTRB(24, 32, 24, 24), children: [
          Icon(Icons.cloud_rounded, size: 72, color: cs.primary),
          const SizedBox(height: 12),
          Text('FamilyCloud', textAlign: TextAlign.center, style: Theme.of(context).textTheme.headlineMedium?.copyWith(fontWeight: FontWeight.w700)),
          const SizedBox(height: 6),
          Text('Семейный альбом на вашем компьютере.\nФото с телефона сохраняются туда автоматически.',
              textAlign: TextAlign.center, style: Theme.of(context).textTheme.bodyMedium),
          const SizedBox(height: 28),
          TextField(
            controller: url,
            keyboardType: TextInputType.url,
            autocorrect: false,
            decoration: const InputDecoration(
              labelText: 'Адрес облака',
              helperText: 'Например https://fc-xxxxxx.tailxxxx.ts.net — он есть в файле address.txt на компьютере',
              helperMaxLines: 2,
              prefixIcon: Icon(Icons.link),
              border: OutlineInputBorder(),
            ),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: user,
            autocorrect: false,
            decoration: const InputDecoration(labelText: 'Логин', prefixIcon: Icon(Icons.person_outline), border: OutlineInputBorder()),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: pass,
            obscureText: hide,
            onSubmitted: (_) => busy ? null : _login(),
            decoration: InputDecoration(
              labelText: 'Пароль',
              prefixIcon: const Icon(Icons.lock_outline),
              border: const OutlineInputBorder(),
              suffixIcon: IconButton(icon: Icon(hide ? Icons.visibility : Icons.visibility_off), onPressed: () => setState(() => hide = !hide)),
            ),
          ),
          const SizedBox(height: 18),
          if (error != null)
            Card(
              color: cs.errorContainer,
              child: Padding(padding: const EdgeInsets.all(12), child: Text(error!, style: TextStyle(color: cs.onErrorContainer))),
            ),
          const SizedBox(height: 8),
          FilledButton.icon(
            onPressed: busy ? null : _login,
            icon: busy ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.login),
            label: const Padding(padding: EdgeInsets.symmetric(vertical: 12), child: Text('Войти')),
          ),
        ]),
      ),
    );
  }
}

/// Объясняем, зачем нужны разрешения, и запрашиваем их.
class PermissionsScreen extends StatefulWidget {
  final Creds creds;
  const PermissionsScreen({super.key, required this.creds});
  @override
  State<PermissionsScreen> createState() => _PermissionsScreenState();
}

class _PermissionsScreenState extends State<PermissionsScreen> {
  bool busy = false;
  String? note;

  Future<void> _go() async {
    setState(() => busy = true);
    final perm = await PhotoManager.requestPermissionExtend();
    if (!perm.hasAccess) {
      setState(() {
        busy = false;
        note = 'Без доступа к фото приложение не сможет их сохранять. Разрешите доступ в настройках телефона.';
      });
      return;
    }
    await requestNotificationPermission();
    final st = await LocalState.load();
    if (st.lastCleanupMs == 0) st.lastCleanupMs = DateTime.now().millisecondsSinceEpoch;
    st.onboarded = true;
    await st.save();
    await registerBackground(st);
    if (!mounted) return;
    Navigator.of(context).pushAndRemoveUntil(
        MaterialPageRoute(builder: (_) => HomeShell(creds: widget.creds, st: st)), (_) => false);
  }

  @override
  Widget build(BuildContext context) {
    Widget item(IconData i, String t, String d) => ListTile(
          leading: CircleAvatar(child: Icon(i)),
          title: Text(t, style: const TextStyle(fontWeight: FontWeight.w600)),
          subtitle: Text(d),
        );
    return Scaffold(
      body: SafeArea(
        child: ListView(padding: const EdgeInsets.all(24), children: [
          Text('Почти готово', style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w700)),
          const SizedBox(height: 8),
          const Text('Приложению нужны два разрешения:'),
          const SizedBox(height: 16),
          item(Icons.photo_library_outlined, 'Доступ ко всем фото и видео',
              'Чтобы сохранять их в облако. Выберите «Разрешить всё», а не «Выбранные».'),
          item(Icons.notifications_outlined, 'Уведомления',
              'Раз в месяц напомним освободить место на телефоне.'),
          item(Icons.lock_outline, 'Ваши фото остаются вашими',
              'Они хранятся только на вашем компьютере, передаются в зашифрованном виде.'),
          const SizedBox(height: 16),
          if (note != null) Text(note!, style: TextStyle(color: Theme.of(context).colorScheme.error)),
          const SizedBox(height: 8),
          FilledButton(
            onPressed: busy ? null : _go,
            child: const Padding(padding: EdgeInsets.symmetric(vertical: 12), child: Text('Разрешить и начать')),
          ),
          if (note != null)
            TextButton(onPressed: () => PhotoManager.openSetting(), child: const Text('Открыть настройки телефона')),
        ]),
      ),
    );
  }
}
