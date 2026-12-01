import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';
import 'package:webview_flutter/webview_flutter.dart';

import '../store.dart';

/// Семейный альбом — тот же, что в браузере (лента, колесо, темы, плейлисты, ролики), без повторного входа.
class AlbumTab extends StatefulWidget {
  final Creds creds;
  const AlbumTab({super.key, required this.creds});
  @override
  State<AlbumTab> createState() => AlbumTabState();
}

class AlbumTabState extends State<AlbumTab> {
  late final WebViewController ctrl;
  int progress = 0;
  String? error;

  Uri get _start => Uri.parse('${widget.creds.url}/#app=${Uri.encodeComponent(widget.creds.token)}');

  @override
  void initState() {
    super.initState();
    ctrl = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(NavigationDelegate(
        onProgress: (p) {
          if (mounted) setState(() => progress = p);
        },
        onPageStarted: (_) {
          if (mounted) setState(() => error = null);
        },
        onWebResourceError: (e) {
          if (e.isForMainFrame == true && mounted) {
            setState(() => error = 'Облако недоступно. Проверьте интернет и что компьютер с облаком включён.');
          }
        },
        onNavigationRequest: (req) {
          final u = Uri.parse(req.url);
          final own = req.url.startsWith(widget.creds.url);
          // скачивание файла и чужие сайты — во внешнем браузере
          if (!own || u.path.endsWith('/dl')) {
            launchUrl(u, mode: LaunchMode.externalApplication);
            return NavigationDecision.prevent;
          }
          return NavigationDecision.navigate;
        },
      ))
      ..loadRequest(_start);
  }

  /// Для кнопки «Назад»: true — если вернулись на страницу назад внутри альбома.
  Future<bool> goBack() async {
    if (await ctrl.canGoBack()) {
      await ctrl.goBack();
      return true;
    }
    return false;
  }

  void reload() => ctrl.loadRequest(_start);

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      bottom: false,
      child: Stack(children: [
        WebViewWidget(controller: ctrl),
        if (progress < 100) LinearProgressIndicator(value: progress / 100),
        if (error != null)
          Container(
            color: Theme.of(context).colorScheme.surface,
            alignment: Alignment.center,
            padding: const EdgeInsets.all(32),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              const Icon(Icons.cloud_off, size: 64),
              const SizedBox(height: 12),
              Text(error!, textAlign: TextAlign.center),
              const SizedBox(height: 16),
              FilledButton.icon(onPressed: reload, icon: const Icon(Icons.refresh), label: const Text('Повторить')),
            ]),
          ),
      ]),
    );
  }
}
