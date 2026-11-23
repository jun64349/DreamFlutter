import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:path/path.dart' as p;
import 'package:pi_rpc/pi_rpc.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'package:window_manager/window_manager.dart';

import 'desktop_shell.dart';
import 'state/agent_controller.dart';
import 'state/build_version.dart';
import 'state/file_preferences_store.dart';
import 'state/preferences.dart';
import 'state/installation.dart';
import 'state/beta_edition.dart';
import 'theme.dart';
import 'ui/agent_scope.dart';
import 'ui/desktop_module_views.dart';
import 'ui/home_page.dart';
import 'ui/notes.dart';
import 'ui/web_surface.dart';
import 'ui/window_frame.dart';
import 'ui/zoom.dart';
import 'ui/close_window_dialog.dart';
import 'ui/setup_wizard.dart';
import 'ui/onboarding_tour.dart';
import 'update_bootstrap.dart';

export 'state/build_version.dart' show appVersion, appBuild;

Future<void> main([List<String> args = const []]) async {
  WidgetsFlutterBinding.ensureInitialized();
  if (await bootstrapUpdate(Installation.dataRoot(), appVersion, () => startApplication(args))) return;
  await startApplication(args);
}

Future<void> startApplication(List<String> args) async {
  LicenseRegistry.addLicense(() async* {
    yield LicenseEntryWithLineBreaks([
      'Ma Shan Zheng',
    ], await rootBundle.loadString('assets/fonts/OFL-MaShanZheng.txt'));
    yield LicenseEntryWithLineBreaks([
      'LXGW WenKai',
    ], await rootBundle.loadString('assets/fonts/OFL-LXGWWenKai.txt'));
  });
  // Everything the window keeps goes to the app's data folder too (v0.3.2), next to the core's.
  final dataDir = Installation.dataRoot();
  // 内测版：数据跟软件放在一起，不问，直接到输入激活码（用户 2026-11-19 定）。
  if (kBetaEdition && !Installation.hasData(dataDir)) {
    await Directory(dataDir).create(recursive: true);
    await Installation.remember(dataDir);
    await launchApplication(args, dataDir);
    return;
  }
  if (!Installation.hasData(dataDir)) {
    // Our own title strip from the first screen on, like the app after it (DesktopShell does the same later).
    await windowManager.ensureInitialized();
    await windowManager.setTitleBarStyle(TitleBarStyle.hidden, windowButtonVisibility: Platform.isMacOS);
    runApp(FreshApp(home:FreshInstallation(initialRoot:dataDir,launch:(root)=>launchApplication(args,root,initialStep:2))));
    return;
  }
  await launchApplication(args,dataDir);
}

Future<void> launchApplication(List<String> args,String dataDir,{int initialStep=0}) async {
  // The pre-0.3.2 %APPDATA%\com.dreamflutter preferences are not imported (user 2026-11-18).
  SharedPreferencesStorePlatform.instance = await FilePreferencesStore.open(p.join(dataDir, 'window', 'prefs.json'));
  WebSurfaces.userDataFolder = p.join(dataDir, 'webview2');
  final controller = AgentController(
    preferences: await Preferences.load(),
    backend: CoreBackend(dataDir: dataDir),
    sessionStore: SessionStore(sessionsDir: SessionStore.defaultSessionsDir(dataDir)),
    registeredModuleViews: desktopModuleViews.keys.toSet(),
  );
  final navigatorKey = GlobalKey<NavigatorState>();
  await DesktopShell(controller, confirmExit: () async {
    final context = navigatorKey.currentContext;
    if (context == null) return false;
    return await showDialog<bool>(context: context, builder: (context) => AlertDialog(
      title: const Text('退出并停止后台？'), content: const Text('还有对话或记忆任务正在进行。退出会停止这些任务。'),
      actions: [TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('继续运行')), FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('退出程序'))],
    )) ?? false;
    },
    chooseCloseBehavior: () async {
      final context = navigatorKey.currentContext;
      if (context == null) return null;
      return chooseWindowCloseBehavior(context);
  }).init(startHidden: args.contains('--start-hidden'));
  final setupVisible=ValueNotifier(true);
  runApp(DreamFlutterApp(controller: controller,setupVisible:setupVisible, ownTitleBar: true, navigatorKey: navigatorKey,home:SetupGate(dataRoot:dataDir,initialStep:initialStep,onSetupVisible:(visible)=>setupVisible.value=visible)));
  // Connect after the first frame, so the UI can answer a trust prompt.
  WidgetsBinding.instance.addPostFrameCallback((_) => controller.init());
}

/// The first screen of a new installation, before there is a data folder (and so no preferences or
/// core): the same frame as [DreamFlutterApp] with its defaults (theme, zoom, text size, title strip),
/// so the screen and the wizard after it look alike (0.13.1 step 3).
class FreshApp extends StatelessWidget {
  const FreshApp({super.key, required this.home, this.ownTitleBar = true});
  final Widget home;
  final bool ownTitleBar;

  @override
  Widget build(BuildContext context) {
    AppTitleBar.realWindow = ownTitleBar;
    return MaterialApp(
      title: 'DreamFlutter',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(Brightness.light, painting: PaintingTheme.byId(null, Brightness.light)),
      darkTheme: buildTheme(Brightness.dark, painting: PaintingTheme.byId(null, Brightness.dark)),
      themeMode: ThemeMode.system,
      // Like DreamFlutterApp: the title strip is above the navigator, so it brings its own overlay (tooltips).
      builder: (context, child) => Overlay.wrap(child: Column(children: [
        AppTitleBar(windowButtons: ownTitleBar, brandOnly: true),
        Expanded(child: AppZoom(zoom: Preferences.defaultZoom, textScale: Preferences.defaultTextScale, child: child!)),
      ])),
      home: home,
    );
  }
}

class DreamFlutterApp extends StatelessWidget {
  const DreamFlutterApp({super.key, required this.controller, this.ownTitleBar = false, this.navigatorKey,this.home,this.setupVisible});

  final Widget? home;
  final ValueListenable<bool>? setupVisible;

  final GlobalKey<NavigatorState>? navigatorKey;

  final AgentController controller;

  /// The system title bar is hidden: [AppTitleBar] drags the window and has its buttons (the real window; tests leave them off).
  final bool ownTitleBar;

  @override
  Widget build(BuildContext context) {
    AppTitleBar.realWindow = ownTitleBar;
    return AgentScope(
      controller: controller,
      child: ValueListenableBuilder(
        valueListenable: controller.appearance,
        builder: (context, appearance, _) {
          return MaterialApp(
            navigatorKey: navigatorKey,
            navigatorObservers: [_pageDepth],
            title: 'DreamFlutter',
            debugShowCheckedModeBanner: false,
            theme: buildTheme(Brightness.light, painting: PaintingTheme.byId(appearance.lightTheme, Brightness.light)),
            darkTheme: buildTheme(Brightness.dark, painting: PaintingTheme.byId(appearance.darkTheme, Brightness.dark)),
            themeMode: appearance.themeMode,
            themeAnimationDuration: MediaQuery.maybeDisableAnimationsOf(context) == true ? Duration.zero : AppTokens.medium, themeAnimationCurve: AppTokens.curve,
            builder: (context, child) {
              // Notes (「已复制」「已保存」…) sit above every page and route, zoomed with the interface.
              final app = AppZoom(controller: controller, zoom: appearance.zoom, textScale: appearance.textScale, child: withNoteLayer(context, child));
              // The title bar stays the same size when the interface is zoomed, and is on every page;
              // its own overlay holds its menus and tooltips (it is above the navigator).
              return MediaQuery(
                data: MediaQuery.of(context).copyWith(disableAnimations: MediaQuery.disableAnimationsOf(context) || !appearance.decorativeMotion),
                child: Overlay.wrap(
                child: Column(
                  children: [
                    // T-143（用户 2026-11-16「照原型改」）：主界面的栏在页面那一栏上方（HomePage 自己放，侧栏通顶）；
                    // 这里只在首次启动和盖住整个窗口的子页面（渠道、模型组编辑）时放带字标的栏，好有窗口按钮。
                    ListenableBuilder(listenable: Listenable.merge([_pageDepth, ?setupVisible]), builder: (context, _) {
                      final depth = _pageDepth.value;
                      final setup = setupVisible?.value ?? (home is SetupWizard || home is FreshInstallation);
                      if (setup) return AppTitleBar(windowButtons: ownTitleBar, brandOnly: true);
                      return depth > 1 ? AppTitleBar(windowButtons: ownTitleBar) : const SizedBox.shrink();
                    }),
                    // 「入门 5 课」over the whole window (route step 4).
                    Expanded(child: TourLayer(agent: controller.main, navigator: navigatorKey, child: app)),
                  ],
                ),
                ),
              );
            },
            home: home ?? const HomePage(),
          );
        },
      ),
    );
  }
}

/// 导航里叠了几层整页（PageRoute）；对话框不算。1 是主界面，大于 1 是盖住窗口的子页面。
final _pageDepth = _PageDepth();

class _PageDepth extends NavigatorObserver implements ValueListenable<int> {
  final _value = ValueNotifier(0);
  @override int get value => _value.value;
  @override void addListener(VoidCallback listener) => _value.addListener(listener);
  @override void removeListener(VoidCallback listener) => _value.removeListener(listener);
  void _post(int delta, {bool root = false}) => WidgetsBinding.instance.addPostFrameCallback((_) {
    _value.value = root ? 1 : (_value.value + delta).clamp(0, 99);
  });
  @override void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) { if (route is PageRoute) _post(1, root: previousRoute == null); }
  @override void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) { if (route is PageRoute) _post(-1); }
  @override void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) { if (route is PageRoute) _post(-1); }
}
