import 'dart:async';

import 'package:flutter/material.dart';
import 'package:local_auth/local_auth.dart';

import 'background.dart';
import 'store.dart';
import 'ui/home.dart';
import 'ui/login.dart';

void main() {
  runZonedGuarded(() async {
    WidgetsFlutterBinding.ensureInitialized();
    try {
      await initNotifications();
    } catch (e) {
      debugPrint('Уведомления недоступны: $e');
    }
    runApp(const FamilyCloudApp());
  }, (error, stack) {
    debugPrint('Необработанная ошибка: $error\n$stack');
  });
}

class FamilyCloudApp extends StatelessWidget {
  const FamilyCloudApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
        title: 'FamilyCloud',
        debugShowCheckedModeBanner: false,
        theme: ThemeData(colorSchemeSeed: const Color(0xFF3B5BDB), useMaterial3: true),
        darkTheme: ThemeData(colorSchemeSeed: const Color(0xFF3B5BDB), useMaterial3: true, brightness: Brightness.dark),
        home: const StartScreen(),
      );
}

/// Проверяет вход и биометрию, затем открывает главный экран.
class StartScreen extends StatefulWidget {
  const StartScreen({super.key});
  @override
  State<StartScreen> createState() => _StartScreenState();
}

class _StartScreenState extends State<StartScreen> {
  String? error;

  @override
  void initState() {
    super.initState();
    _go();
  }

  Future<void> _go() async {
    try {
      await _start();
    } catch (e) {
      if (mounted) setState(() => error = 'Ошибка запуска: $e');
    }
  }

  Future<void> _start() async {
    Creds? creds;
    try {
      creds = await Creds.load();
    } catch (_) {
      // повреждённое защищённое хранилище (бывает на Xiaomi) — просто войти заново
      await Creds.clear();
    }
    final st = await LocalState.load();
    if (!mounted) return;
    if (creds == null) {
      Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => const LoginScreen()));
      return;
    }
    if (st.biometric) {
      final ok = await LocalAuthentication().authenticate(localizedReason: 'Подтвердите вход в FamilyCloud');
      if (!ok) {
        if (mounted) setState(() => error = 'Вход не подтверждён');
        return;
      }
    }
    if (!mounted) return;
    final c = creds;
    if (!st.onboarded) {
      Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => PermissionsScreen(creds: c)));
      return;
    }
    Navigator.of(context).pushReplacement(MaterialPageRoute(builder: (_) => HomeShell(creds: c, st: st)));
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        body: Center(
          child: error == null
              ? const CircularProgressIndicator()
              : Column(mainAxisSize: MainAxisSize.min, children: [
                  Text(error!),
                  const SizedBox(height: 12),
                  FilledButton(
                    onPressed: () {
                      setState(() => error = null);
                      _go();
                    },
                    child: const Text('Повторить'),
                  ),
                ]),
        ),
      );
}
