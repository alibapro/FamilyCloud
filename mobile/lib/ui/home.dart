import 'package:flutter/material.dart';

import '../api.dart';
import '../store.dart';
import 'album_tab.dart';
import 'backup_tab.dart';
import 'cleanup_tab.dart';
import 'settings_tab.dart';

/// Главный экран: 4 вкладки внизу.
class HomeShell extends StatefulWidget {
  final Creds creds;
  final LocalState st;
  const HomeShell({super.key, required this.creds, required this.st});
  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  late final Api api = Api(widget.creds.url, token: widget.creds.token);
  late int tab = widget.st.cleanupDue ? 2 : 0;
  final albumKey = GlobalKey<AlbumTabState>();

  @override
  Widget build(BuildContext context) {
    final pages = [
      AlbumTab(key: albumKey, creds: widget.creds),
      BackupTab(api: api, st: widget.st),
      CleanupTab(api: api, st: widget.st),
      SettingsTab(api: api, creds: widget.creds, st: widget.st),
    ];
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, result) async {
        if (didPop) return;
        // «Назад» в альбоме листает страницы альбома, а не закрывает приложение
        if (tab == 0 && await (albumKey.currentState?.goBack() ?? Future.value(false))) return;
        if (tab != 0) {
          setState(() => tab = 0);
        }
      },
      child: Scaffold(
        body: IndexedStack(index: tab, children: pages),
        bottomNavigationBar: NavigationBar(
          selectedIndex: tab,
          onDestinationSelected: (i) => setState(() => tab = i),
          destinations: [
            const NavigationDestination(icon: Icon(Icons.photo_library_outlined), selectedIcon: Icon(Icons.photo_library), label: 'Альбом'),
            const NavigationDestination(icon: Icon(Icons.cloud_upload_outlined), selectedIcon: Icon(Icons.cloud_upload), label: 'Выгрузка'),
            NavigationDestination(
              icon: Badge(isLabelVisible: widget.st.cleanupDue, child: const Icon(Icons.cleaning_services_outlined)),
              selectedIcon: const Icon(Icons.cleaning_services),
              label: 'Место',
            ),
            const NavigationDestination(icon: Icon(Icons.settings_outlined), selectedIcon: Icon(Icons.settings), label: 'Настройки'),
          ],
        ),
      ),
    );
  }
}
