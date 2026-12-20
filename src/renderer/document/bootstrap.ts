import { localPluginHash, supportLocalMediaType } from "@/common/constant";
import MusicSheet from "../core/music-sheet";
import trackPlayer, { installSourceFallbackBridge } from "../core/track-player";
import localMusic from "../core/local-music";
import { setAutoFreeze } from "immer";
import Downloader from "../core/downloader";
import AppConfig from "@shared/app-config/renderer";
import { setupI18n } from "@shared/i18n/renderer";
import ThemePack from "@shared/themepack/renderer";
import { setupRecentlyPlaylist } from "../core/recently-playlist";
import ServiceManager from "@shared/service-manager/renderer";
import { fsUtil } from "@shared/utils/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import shortCut from "@shared/short-cut/renderer";
import { setupMusicMeta } from "@renderer/core/music-meta";
import { setupMusicMv } from "@renderer/core/music-mv";
import { setupMusicDuration } from "@renderer/core/music-duration";
import { setupSourceMap, installSourceMapBridge } from "@renderer/core/source-map";
import { pruneSourceMap } from "@renderer/core/source-map/prune";
import { startVisualizationService } from "@renderer/core/visualization";
import { pushLibraryToWebServer } from "@renderer/core/web-sync";
import { setupWebRelay } from "@renderer/core/web-relay";
import { setupCommandAndEvents } from "./commands";
import { applyWindowTitle } from "@renderer/core/window-title";
import { setupSleepTimer } from "@renderer/core/sleep-timer";
import { setupLastFmScrobbler } from "@renderer/core/lastfm-scrobbler";
import { setupPlayStats } from "@renderer/core/play-stats";
import { setupTitleCorpus, installTrackTitleBridge } from "@renderer/core/track-title";
import { installArtistProfileBridge } from "@renderer/core/artist-profile/bridge";
import { installMetaCorrectBridge } from "@renderer/core/music-meta/correct";
import { installArtistRecognitionBridge } from "@renderer/core/music-meta/artist-recognition";
import { installBilingualBridge } from "@renderer/core/bilingual-lyric";
import { installMvMatchBridge } from "@renderer/core/mv-match";
import "@renderer/core/mv-match/run";
import { setupAbLoop } from "@renderer/core/ab-loop";
import { installStage0Probe } from "@renderer/core/stage0-probe";
import { installAudioQualityBridge } from "@renderer/core/audio-quality";
import { setupAudioDsp } from "@renderer/core/audio-dsp";
import { setupVisualizationUsage } from "@renderer/core/visualization-usage";

setAutoFreeze(false);

export default async function () {
    await Promise.all([
        AppConfig.setup(),
        PluginManager.setup(),
    ]);
    await Promise.all([
        MusicSheet.frontend.setupMusicSheets(),
        trackPlayer.setup(),
        setupMusicMeta(),
        setupMusicMv(),
        setupMusicDuration(),
        setupSourceMap(),
    ]);
    /**
     * 换源映射的过期清理（T1 启动时）。
     *
     * 必须在 `setupSourceMap()` 之后 —— 清理要基于已读入内存的映射表。
     *
     * 用 `void` 不 await：清理是后台优化，不该拖慢启动。
     * 清理失败也不影响播放（映射只是优化，缺了就退化成「每次都搜」）。
     */
    void pruneSourceMap().catch((e) => {
        console.log("[source-map] 启动清理失败", e);
    });
    await setupI18n();
    applyWindowTitle("main");
    shortCut.setup();
    dropHandler();
    clearDefaultBehavior();
    setupCommandAndEvents();
    setupDeviceChange();
    // 睡眠定时：注册自动切歌拦截钩子 + 配置监听（倒计时在内存，重启不续跑）
    setupSleepTimer();
    // Last.fm scrobble：只旁路订阅播放器事件，不碰音频链路（默认关闭）
    setupLastFmScrobbler();
    // 播放统计：只旁路订阅播放器事件，聚合结果落本地 IndexedDB
    // 歌名/歌手语料：读已入库歌单详情构建内存索引，异步不阻塞启动；
    // 必须在 setupMusicSheets 之后，未就绪时解析自动退化到启发式提取。
    setupTitleCorpus();
    // 歌名解析只读诊断桥：供 CDP 验收检查语料库与解析结果
    installTrackTitleBridge();
    // 歌手档案只读诊断桥：供 CDP 验收检查 UP 主名误匹配防护（2026-12-20）
    installArtistProfileBridge();
    // 自动矫正诊断桥：预演决策 / 真机验收批量链路（写当前实例 userData）
    installMetaCorrectBridge();
    // 声音识别歌手诊断桥：预演决策 / 真机验收批量识别链路
    installArtistRecognitionBridge();
    // 双语字幕自动匹配诊断桥：预演对齐 / 真机验收详情页双语渲染
    installBilingualBridge();
    // MV 自动匹配桥：只读评分/预演 + 真机验收用的完整动作
    installMvMatchBridge();
    // 换源回写诊断桥：真机验收注入可控换源结果并核对歌单/队列
    installSourceFallbackBridge();
    // 换源映射诊断桥：真机验收读写「失效源 → 可用源」映射
    installSourceMapBridge();
    setupPlayStats();
    // AB 片段循环：只订阅进度事件 + 公开 seekTo 命令，不碰音频链路
    setupAbLoop();
    // 阶段 0 只读探针：只挂一个只读诊断桥，默认零订阅 / 零写入 / 零音频触碰。
    // 供 CDP 真机脚本按需采样，验证播放统计链路与音频环境基线（见 stage0 设计文档）。
    installStage0Probe();
    // 音质判定诊断桥：只挂一个只读桥，供 CDP 验收检查当前音源与分析结果。
    installAudioQualityBridge();
    // 阶段 1 隔离骨架：默认关闭时立即返回，零订阅 / 零节点 / 零写盘（见 core/audio-dsp/README.md）
    setupAudioDsp();
    localMusic.setupLocalMusic();
    await Downloader.setupDownloader();
    setupRecentlyPlaylist();
    // 本地服务
    ServiceManager.setup();

    // 把本地歌单推给 Web 服务端（配了地址才推，推不出去不影响使用）
    pushLibraryToWebServer().then((result) => {
        if (result.pushed) {
            console.log(
                `[web-sync] 已推送歌单到服务端：新增 ${result.sheetsAdded} 个歌单 / ${result.musicAdded} 首歌`,
            );
        }
    });

    // 插件调用中继：服务端在海外调不通网易云 / 酷狗时，交给本机代跑
    setupWebRelay();

    // 可视化：把播放中的音频接上分析链路（不介入播放本身）
    startVisualizationService();

    // 可视化使用强度统计：只记「开了多久」，不碰音频链路。
    // 回答 G4「用户是否常用可视化」—— 阶段 3 均衡器准入的唯一卡点。
    setupVisualizationUsage();

    // 自动更新插件
    if (AppConfig.getConfig("plugin.autoUpdatePlugin")) {
        const lastUpdated = +(localStorage.getItem("pluginLastupdatedTime") || 0);
        const now = Date.now();
        if (Math.abs(now - lastUpdated) > 86400000) {
            localStorage.setItem("pluginLastupdatedTime", `${now}`);
            PluginManager.updateAllPlugins();
        }
    }
}

function dropHandler() {
    document.addEventListener("drop", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        console.log(event);

        const validMusicList: IMusic.IMusicItem[] = [];
        for (const f of event.dataTransfer.files) {
            if (f.type === "" && (await fsUtil.isFolder(f.path))) {
                validMusicList.push(
                    ...(await PluginManager.callPluginDelegateMethod(
                        {
                            hash: localPluginHash,
                        },
                        "importMusicSheet",
                        f.path,
                    )),
                );
            } else if (
                supportLocalMediaType.some((postfix) => f.path.endsWith(postfix))
            ) {
                validMusicList.push(
                    await PluginManager.callPluginDelegateMethod(
                        {
                            hash: localPluginHash,
                        },
                        "importMusicItem",
                        f.path,
                    ),
                );
            } else if (f.path.endsWith(".mftheme")) {
                // 主题包
                const themeConfig = await ThemePack.installThemePack(f.path);
                if (themeConfig) {
                    await ThemePack.selectTheme(themeConfig);
                }
            }
        }
        if (validMusicList.length) {
            trackPlayer.playMusicWithReplaceQueue(validMusicList);
        }
    });

    document.addEventListener("dragover", (e) => {
        e.preventDefault();
        e.stopPropagation();
    });
}

function clearDefaultBehavior() {
    const killSpaceBar = function (evt: any) {
        // https://greasyfork.org/en/scripts/25035-disable-space-bar-scrolling/code
        const target = evt.target || {},
            isInput =
                "INPUT" == target.tagName ||
                "TEXTAREA" == target.tagName ||
                "SELECT" == target.tagName ||
                "EMBED" == target.tagName;

        // if we're an input or not a real target exit
        if (isInput || !target.tagName) return;

        // if we're a fake input like the comments exit
        if (
            target &&
            target.getAttribute &&
            target.getAttribute("role") === "textbox"
        )
            return;

        // ignore the space
        if (evt.keyCode === 32) {
            evt.preventDefault();
        }
    };

    document.addEventListener("keydown", killSpaceBar, false);
}

async function setupDeviceChange() {
    const getAudioDevices = async () =>
        await navigator.mediaDevices.enumerateDevices().catch(() => []);
    let devices = (await getAudioDevices()) || [];

    navigator.mediaDevices.ondevicechange = async (evt) => {
        const newDevices = await getAudioDevices();
        if (
            newDevices.length < devices.length &&
            AppConfig.getConfig("playMusic.whenDeviceRemoved") === "pause"
        ) {
            trackPlayer.pause();
        }
        devices = newDevices;
    };
}
