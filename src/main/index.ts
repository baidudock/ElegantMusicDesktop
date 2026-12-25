import { app, BrowserWindow, globalShortcut } from "electron";
import fs from "fs";
import path from "path";
import { setAutoFreeze } from "immer";
import { setupGlobalContext } from "@/shared/global-context/main";
import { setupI18n } from "@/shared/i18n/main";
import { handleDeepLink } from "./deep-link";
import logger from "@shared/logger/main";
import { PlayerState } from "@/common/constant";
import ThumbBarUtil from "@/common/thumb-bar-util";
import windowManager from "@main/window-manager";
import AppConfig from "@shared/app-config/main";
import TrayManager from "@main/tray-manager";
import WindowDrag from "@shared/window-drag/main";
import WindowResize from "@shared/window-resize/main";
import VisualizationWindow from "@shared/visualization-window/main";
import { IAppConfig } from "@/types/app-config";
import PluginManager from "@shared/plugin-manager/main";
import ServiceManager from "@shared/service-manager/main";
import utils from "@shared/utils/main";
import updater from "@main/updater";
import messageBus from "@shared/message-bus/main";
import shortCut from "@shared/short-cut/main";
import voidCallback from "@/common/void-callback";
import { applySmartProxy } from "./proxy-config/index.ts";
import { startHealthProbe } from "./source-health/index.ts";
import { setupPermissionHandlers } from "./permission/index.ts";
// 开发调试：设 MUSICFREE_DEBUG_PORT=9223 可开启 CDP 远程调试端口
if (process.env.MUSICFREE_DEBUG_PORT) {
    app.commandLine.appendSwitch(
        "remote-debugging-port",
        process.env.MUSICFREE_DEBUG_PORT,
    );
}

/**
 * 禁用 GPU 加速（默认），或在开启 GPU 时禁用 GPU 合成。
 *
 * ── 现象 ──────────────────────────────────────────────────────────────
 * 2026-12-25 实测：这台机器上 Chromium 的 GPU 进程**每次启动都会崩**
 * （exit_code=-1073740791 = 0xC0000409，来自 GPU 进程内部断言失败后的
 * __fastfail）。崩溃时刻固定在**首屏合成的那一瞬**（First Screen 打点
 * 后约 340ms）。连环崩溃后 Chromium 会打出：
 *
 *   FATAL:gpu_data_manager_impl_private.cc(448)] GPU process isn't usable. Goodbye.
 *
 * 然后直接终止浏览器进程 —— 应用连同托盘、播放一起消失。更麻烦的是
 * 主进程走的是干净退出路径，Windows 事件日志里查不到任何崩溃记录，
 * GPU 进程自己的 stderr 里也没有 CHECK 消息、没有 dump。
 *
 * ── 根因 ──────────────────────────────────────────────────────────────
 * 用 10 组 flag 做对照矩阵（每个跑 26 秒，统计 GPU 崩溃次数）：
 *
 *   默认（D3D11 ANGLE）............ 崩 ×3     ← 崩溃基线
 *   --use-angle=swiftshader ........ 崩 ×3
 *   --use-angle=d3d11warp .......... 0 ✅     ← 微软软件 D3D11 不崩
 *   --use-angle=d3d9 ............... 0 ✅
 *   --use-angle=vulkan ............. 0 ✅
 *   --use-gl=swiftshader ........... 0 ✅
 *   --disable-gpu-compositing ...... 0 ✅     ← 单独就能消除崩溃
 *   --in-process-gpu ................ 0 ✅
 *   --disable-gpu-driver-bug-workarounds ... 崩 ×3
 *   --disable-accelerated-2d-canvas ........ 崩 ×3
 *
 * 三条结论：
 *   1) 崩溃点在 **viz 的 GPU 合成路径**（关掉合成即消失），不是初始化；
 *   2) 同一套 D3D11 API，换成微软的 WARP 软件实现就不崩
 *      → 指向**显卡驱动**，而不是 D3D11 API 本身；
 *   3) 本机 Intel UHD 驱动是 **2020/9/24 的 27.20.100.8783**
 *      （另有一块 2022 年的 NVIDIA MX350）。Chromium 118 是 2023 年的，
 *      其 D3D11 共享图像路径早已超出 2020 年 Intel 驱动的能力范围。
 *
 * 想彻底解决：把 Intel 显卡驱动升到 2023 年以后的版本。
 *
 * ── 本应用的做法 ──────────────────────────────────────────────────────
 * 本应用用不到 GPU 加速：可视化走的是 Canvas 2D
 * （src/renderer-visualization/core/engine.ts 的 canvas.getContext("2d")），
 * 没有 WebGL、没有视频。实测关掉 GPU 反而更快 —— 首屏 2.34s，
 * 而开着 GPU 时是 2.46~3.96s，因为省掉了 GPU 进程的启动开销。
 *
 * 需要硬件加速的机器可设 MUSICFREE_ENABLE_GPU=1 打开。这种情况下
 * 额外关掉「GPU 合成」—— 合成路径正是崩溃点所在，而其余 GPU 能力
 * （解码、显存分配等）仍然可用。
 */
if (!process.env.MUSICFREE_ENABLE_GPU) {
    app.commandLine.appendSwitch("disable-gpu");
} else {
    app.commandLine.appendSwitch("disable-gpu-compositing");
}

/**
 * 把音频服务收回主进程（Chromium 的 AudioServiceOutOfProcess 特性）。
 *
 * ── 现象 ──────────────────────────────────────────────────────────────
 * 2026-12-25 实测：这台机器上 Chromium 的 Audio Service 工具进程会**崩溃循环**
 * —— 连续崩溃后被 Chromium 杀掉重启（reason=crashed，exitCode=5 即
 * content::RESULT_CODE_KILLED）。日志里记录到的最坏一次是**一秒内 2893 次**
 * （22:24:44），之后自行恢复。播放被反复打断，机器负载也被这条循环拉高。
 *
 * ── 根因 ──────────────────────────────────────────────────────────────
 * 与 GPU 无关：开 GPU / 关 GPU 两组对照实验里都同样在崩。
 * 崩溃形态是**音频服务进程启动即失败**（不是运行中崩溃），Chromium 反复
 * spawn → 秒崩 → kill(exitCode=5) → 再 spawn。
 *
 * 指向本机音频子系统在特定时刻的设备竞争/切换：
 * - 本机并存多个音频端点，其中蓝牙设备占多数 —— Bose Mini SoundLink、
 *   Lenovo EA366、M585/M590，外加 Realtek 与 Intel 显示器音频；
 * - 崩溃集中发生在应用启动后的十几秒内，正是音频服务枚举并打开默认
 *   输出设备的时刻；
 * - 崩溃日志里没有任何音频后端的具体报错，音频服务进程自己的 stderr
 *   也不产出内容。
 *
 * 复现难度：事后用「独立音频服务」模式（绕开下面的规避）反复试了
 * 正常启动、快速连续重启 6 次、双实例并发抢占设备，全部**未复现**
 * （0 次崩溃）—— 说明它依赖当时那一下设备状态，不是稳定必现的缺陷。
 *
 * ── 本应用的做法 ──────────────────────────────────────────────────────
 * 用 Chromium 官方开关把音频服务收回主进程，从根上避免这个子进程。
 * 代价是音频处理占用主进程一点 CPU，对本应用可以忽略。
 * 效果实测：规避生效后从 22:43 至今的所有运行，音频崩溃 **0 次**。
 *
 * 需要独立音频服务的机器可以设 MUSICFREE_ENABLE_OUT_OF_PROCESS_AUDIO=1 打开。
 * 打开后若音频崩溃（见下方告警），先查音频设备是否被别的程序独占。
 */
if (!process.env.MUSICFREE_ENABLE_OUT_OF_PROCESS_AUDIO) {
    app.commandLine.appendSwitch(
        "disable-features",
        "AudioServiceOutOfProcess",
    );
}

// portable
if (process.platform === "win32") {
    try {
        const appPath = app.getPath("exe");
        const portablePath = path.resolve(appPath, "../portable");
        const portableFolderStat = fs.statSync(portablePath);
        if (portableFolderStat.isDirectory()) {
            const appPathNames = ["appData", "userData"];
            appPathNames.forEach((it) => {
                app.setPath(it, path.resolve(portablePath, it));
            });
        }
    } catch (e) {
        // pass
    }
}

setAutoFreeze(false);


if (process.defaultApp) {
    if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient("musicfree", process.execPath, [
            path.resolve(process.argv[1]),
        ]);
    }
} else {
    app.setAsDefaultProtocolClient("musicfree");
}

// ── 崩溃兜底 ────────────────────────────────────────────────────────
//
// 2026-12-25 实测：这台机器上 Chromium 的 GPU 子进程会以 exit_code=-1073740791
// 反复退出（虚拟显卡/驱动环境的问题，与应用代码无关）。GPU 一挂，
// Chromium 会把窗口一起带走，随后 window-all-closed 触发 → app.quit()，
// 整个应用（托盘、播放、快捷键）就没了。更麻烦的是主进程走的是
// 干净退出路径，Windows 事件日志里查不到任何崩溃记录，事后无从复盘。
//
// 上面的 disable-gpu 已经把 GPU 崩溃这条路堵死了，这里是兜底：
//
// 这里做两件事：
// 1) 把子进程/渲染进程的异常退出记进日志，下次再掉线能直接定位到是谁挂的
//    （音频服务崩溃循环就是靠这条日志才发现的）；
// 2) 崩溃后窗口全没了不退出进程，而是把主窗口重建回来。
//
// 重建有次数上限：GPU 要是彻底不可用，重建出来的窗口会立刻再崩，
// 无上限就会变成"建窗 → 崩 → 建窗"的死循环，比直接退出还糟。
//
// 注意：这层兜底挡不住 Chromium 的 "FATAL: GPU process isn't usable" ——
// 那条 FATAL 由 Chromium 自己执行，应用层的 JS 处理器来不及跑。
const CRASH_RECOVER_WINDOW_MS = 10_000;
const MAX_CRASH_RECOVER = 3;
let lastCrashAt = 0;
let crashRecoverAttempts = 0;

/**
 * 音频服务崩溃计数。
 *
 * 音频服务崩一次不稀奇（设备切换时偶尔会抖一下）；成百上千次地崩
 * 才是崩溃循环。达到阈值时打一条带诊断线索的告警 —— 那种崩溃速度
 * 在日志里只是一行行相似的记录，没有告警的话很容易被当成噪音划过去。
 */
let audioServiceCrashCount = 0;
const AUDIO_CRASH_ALERT_THRESHOLD = 20;

app.on("child-process-gone", (_event, details) => {
    lastCrashAt = Date.now();
    const isAudioService = details.name === "Audio Service";
    if (isAudioService) {
        audioServiceCrashCount++;
    }
    logger.logInfo("[crash] 子进程异常退出", {
        type: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
        name: details.name,
    });
    if (isAudioService && audioServiceCrashCount === AUDIO_CRASH_ALERT_THRESHOLD) {
        logger.logError(
            "[crash] 音频服务进入崩溃循环，已达告警阈值",
            new Error(`Audio Service 连续崩溃 ${audioServiceCrashCount} 次`),
            {
                hint:
                    "本机音频设备（蓝牙音箱 / 显示器音频 / Realtek）可能正被其他程序独占" +
                    "或正在切换。默认已用 disable-features=AudioServiceOutOfProcess " +
                    "把音频服务收回主进程，出现此告警说明该规避没生效" +
                    "（是否设了 MUSICFREE_ENABLE_OUT_OF_PROCESS_AUDIO=1？）。",
                count: audioServiceCrashCount,
            },
        );
    }
});

app.on("web-contents-created", (_event, contents) => {
    contents.on("render-process-gone", (_e, details) => {
        lastCrashAt = Date.now();
        logger.logInfo("[crash] 渲染进程退出", {
            reason: details.reason,
            exitCode: details.exitCode,
        });
    });
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on("window-all-closed", () => {
    if (process.platform === "darwin") {
        return;
    }
    // 崩溃导致的窗口消失不该带走整个进程 —— 托盘、播放、快捷键都还要继续。
    // 判定依据是"刚刚发生过崩溃"：用户主动关窗时不会有这个时间戳。
    const crashedRecently = Date.now() - lastCrashAt < CRASH_RECOVER_WINDOW_MS;
    if (crashedRecently && crashRecoverAttempts < MAX_CRASH_RECOVER) {
        crashRecoverAttempts++;
        logger.logInfo("[crash] 窗口因崩溃消失，重建主窗口", {
            attempt: crashRecoverAttempts,
        });
        // 立刻重建会和正在退出中的 GPU 进程撞车，等一拍再试。
        setTimeout(() => {
            windowManager.showMainWindow();
        }, 1000);
        return;
    }
    app.quit();
});

app.on("activate", () => {
    // On OS X it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) {
        windowManager.showMainWindow();
    }
});

if (!app.requestSingleInstanceLock()) {
    app.exit(0);
}

app.on("second-instance", (_evt, commandLine) => {
    if (windowManager.mainWindow) {
        windowManager.showMainWindow();
    }

    if (process.platform !== "darwin") {
        handleDeepLink(commandLine.pop());
    }
});

app.on("open-url", (_evt, url) => {
    handleDeepLink(url);
});

app.on("will-quit", () => {
    globalShortcut.unregisterAll();
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
app.whenReady().then(async () => {
    logger.logPerf("App Ready");
    setupGlobalContext();
    await AppConfig.setup(windowManager);

    // 音源健康探测（与代理配置并行，不阻塞窗口创建）
    startHealthProbe();

    await setupI18n({
        getDefaultLang() {
            return AppConfig.getConfig("normal.language");
        },
        onLanguageChanged(lang) {
            AppConfig.setConfig({
                "normal.language": lang,
            });
            if (process.platform === "win32") {

                ThumbBarUtil.setThumbBarButtons(windowManager.mainWindow, messageBus.getAppState().playerState === PlayerState.Playing);
            }
        },
    });
    utils.setup(windowManager);
    updater.setup(windowManager);
    PluginManager.setup(windowManager);
    TrayManager.setup(windowManager);
    WindowDrag.setup();
    WindowResize.setup();
    VisualizationWindow.setup();
    setupPermissionPolicy();
    shortCut.setup().then(voidCallback);
    logger.logPerf("Create Main Window");
    // Setup message bus & app state
    messageBus.onAppStateChange((_, patch) => {
        if ("musicItem" in patch) {
            TrayManager.buildTrayMenu();
            const musicItem = patch.musicItem;
            const mainWindow = windowManager.mainWindow;

            if (mainWindow) {
                const thumbStyle = AppConfig.getConfig("normal.taskbarThumb");
                if (process.platform === "win32" && thumbStyle === "artwork") {
                    ThumbBarUtil.setThumbImage(mainWindow, musicItem?.artwork);
                }
                if (musicItem) {
                    mainWindow.setTitle(
                        musicItem.title + (musicItem.artist ? ` - ${musicItem.artist}` : ""),
                    );
                } else {
                    mainWindow.setTitle(app.name);
                }
            }
        } else if ("playerState" in patch) {
            TrayManager.buildTrayMenu();
            const playerState = patch.playerState;

            if (process.platform === "win32") {
                ThumbBarUtil.setThumbBarButtons(windowManager.mainWindow, playerState === PlayerState.Playing);
            }
        } else if ("repeatMode" in patch) {
            TrayManager.buildTrayMenu();
        } else if ("lyricText" in patch && process.platform === "darwin") {
            if (AppConfig.getConfig("lyric.enableStatusBarLyric")) {
                TrayManager.setTitle(patch.lyricText);
            } else {
                TrayManager.setTitle("");
            }
        }
    });

    messageBus.setup(windowManager);

    windowManager.showMainWindow();

    bootstrap();

});

/**
 * 权限策略：默认拒绝，只放行主框架的麦克风权限。
 *
 * 原来的实现是 `setPermissionRequestHandler((_wc, _p, cb) => cb(true))`，
 * 对所有权限、所有来源一律放行。麦克风确实是音频识别歌词与
 * 卡拉OK的必需项，但摄像头、定位、通知、剪贴板、串口、USB、HID、
 * 屏幕捕获这些本应用一个都用不到，不该无条件开放。
 *
 * 详见 src/main/permission/pure.ts 的策略说明。
 */
function setupPermissionPolicy() {
    setupPermissionHandlers();
}

async function bootstrap() {
    ServiceManager.setup(windowManager);
    const downloadPath = AppConfig.getConfig("download.path");
    if (!downloadPath) {
        AppConfig.setConfig({
            "download.path": app.getPath("downloads"),
        });
    }

    const minimodeEnabled = AppConfig.getConfig("private.minimode");

    if (minimodeEnabled) {
        windowManager.showMiniModeWindow();
    }

    /** 一些初始化设置 */
    // 初始化桌面歌词
    const desktopLyricEnabled = AppConfig.getConfig("lyric.enableDesktopLyric");

    if (desktopLyricEnabled) {
        windowManager.showLyricWindow();
    }

    AppConfig.onConfigUpdated((patch) => {
        // 桌面歌词锁定状态
        if ("lyric.lockLyric" in patch) {
            const lyricWindow = windowManager.lyricWindow;
            const lockState = patch["lyric.lockLyric"];

            if (!lyricWindow) {
                return;
            }
            if (lockState) {
                lyricWindow.setIgnoreMouseEvents(true, {
                    forward: true,
                });
            } else {
                lyricWindow.setIgnoreMouseEvents(false);
            }
        }
        if ("shortCut.enableGlobal" in patch) {
            const enableGlobal = patch["shortCut.enableGlobal"];
            if (enableGlobal) {
                shortCut.registerAllGlobalShortCuts();
            } else {
                shortCut.unregisterAllGlobalShortCuts();
            }
        }
    });


    // 初始化代理（智能分流）
    const proxyConfigKeys: Array<keyof IAppConfig> = [
        "network.proxy.enabled",
        "network.proxy.smartEnabled",
        "network.proxy.host",
        "network.proxy.port",
        "network.proxy.username",
        "network.proxy.password",
    ];

    const applyProxyFromConfig = () => {
        void handleProxy(
            !!AppConfig.getConfig("network.proxy.enabled"),
            AppConfig.getConfig("network.proxy.host"),
            AppConfig.getConfig("network.proxy.port"),
            AppConfig.getConfig("network.proxy.username"),
            AppConfig.getConfig("network.proxy.password"),
            AppConfig.getConfig("network.proxy.smartEnabled") !== false,
        );
    };

    AppConfig.onConfigUpdated((patch) => {
        if (proxyConfigKeys.some((key) => key in patch)) {
            applyProxyFromConfig();
        }
    });

    applyProxyFromConfig();


}


async function handleProxy(
    enabled: boolean,
    host?: string | null,
    port?: string | null,
    username?: string | null,
    password?: string | null,
    smartEnabled = true,
) {
    const result = await applySmartProxy({
        manualEnabled: enabled,
        manualHost: host,
        manualPort: port,
        manualUsername: username,
        manualPassword: password,
        smartEnabled,
    });
    logger.logInfo("[proxy] 代理配置已应用", {
        mode: result.chromium.mode,
        proxy: result.proxyUrl,
        source: result.source,
        directDomains: result.directDomainCount,
        smartEnabled,
    });
}
