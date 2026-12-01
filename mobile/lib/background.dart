import 'dart:ui';

import 'package:flutter/widgets.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:photo_manager/photo_manager.dart';
import 'package:workmanager/workmanager.dart';

import 'api.dart';
import 'store.dart';
import 'sync.dart';

const syncTask = 'familycloud.sync';

final _notifications = FlutterLocalNotificationsPlugin();

Future<void> initNotifications() async {
  await _notifications.initialize(const InitializationSettings(
    android: AndroidInitializationSettings('@mipmap/ic_launcher'),
    iOS: DarwinInitializationSettings(),
  ));
}

/// Android 13+: разрешение на уведомления нужно запросить явно.
Future<void> requestNotificationPermission() async {
  await _notifications
      .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()
      ?.requestNotificationsPermission();
}

Future<void> showCleanupReminder() async {
  await initNotifications();
  await _notifications.show(
    1,
    'Пора освободить место',
    'Фото и видео старше месяца уже на домашнем сервере. Откройте FamilyCloud → «Освободить место».',
    const NotificationDetails(
      android: AndroidNotificationDetails('cleanup', 'Ежемесячная очистка'),
      iOS: DarwinNotificationDetails(),
    ),
  );
}

/// Фоновая задача: загрузка новых файлов + напоминание раз в месяц.
@pragma('vm:entry-point')
void callbackDispatcher() {
  Workmanager().executeTask((task, input) async {
    WidgetsFlutterBinding.ensureInitialized();
    DartPluginRegistrant.ensureInitialized();
    try {
      final creds = await Creds.load();
      if (creds == null) return true;
      final perm = await PhotoManager.requestPermissionExtend();
      if (!perm.hasAccess) return true;
      final st = await LocalState.load();
      if (st.autoBackup) await SyncEngine(Api(creds.url, token: creds.token), st).sync();
      if (st.reminders && st.cleanupDue) await showCleanupReminder();
      return true;
    } catch (_) {
      return false; // система повторит позже
    }
  });
}

/// Регистрирует фоновую выгрузку с учётом настроек (Wi-Fi, зарядка).
Future<void> registerBackground([LocalState? st]) async {
  st ??= await LocalState.load();
  await Workmanager().initialize(callbackDispatcher);
  await Workmanager().cancelByUniqueName(syncTask);
  await Workmanager().registerPeriodicTask(
    syncTask,
    syncTask,
    frequency: const Duration(hours: 6),
    constraints: Constraints(
      networkType: st.wifiOnly ? NetworkType.unmetered : NetworkType.connected,
      requiresCharging: st.chargingOnly,
      requiresBatteryNotLow: true,
    ),
  );
}

Future<void> cancelBackground() => Workmanager().cancelAll();
