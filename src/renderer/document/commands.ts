/**
 * 播放器命令与状态同步。
 *
 * 桌面版与 Web 版共用这一份：
 *
 * - 桌面版：命令经 message-bus 从主进程/扩展窗口传来
 * - Web 版：命令在页内派发（`src/web/message-bus.ts`）
 *
 * 快捷键、播放条、歌词浮层都挂在这套命令上，
 * 所以两个端的行为才能保持一致。
 */

import { PlayerState, RepeatMode } from "@/common/constant";
import AppConfig from "@shared/app-config/renderer";
import messageBus from "@shared/message-bus/renderer/main";
import { IAppState, ICommand } from "@shared/message-bus/type";
import { appWindowUtil } from "@shared/utils/renderer";
import MusicDetail from "@renderer/components/MusicDetail";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import { showModal } from "@renderer/components/Modal";
import { getCurrentPanel, hidePanel, showPanel } from "@renderer/components/Panel";
import MusicSheet from "@renderer/core/music-sheet";
import { addToRecentlyPlaylist } from "@renderer/core/recently-playlist";
import { handleSearchMv } from "@renderer/core/mv-match/entry";
import trackPlayer from "@renderer/core/track-player";
import type { InternalPlayerEvents } from "@renderer/core/track-player";
import { CurrentTime, PlayerEvents } from "@renderer/core/track-player/enum";
import { getSeekTarget } from "@renderer/core/track-player/seek";
import { readThemeColors } from "@renderer/core/visualization/theme-colors";
import throttle from "lodash.throttle";

import {
    createSubscriptionRegistry,
    disposeSubscriptions,
} from "./command-subscription/pure";

/**
 * 静音前的音量。
 * 静音不是「把音量永久设为 0」，取消静音时要还原到静音前的音量，
 * 所以这里记住一份。null 表示当前没有处于静音状态。
 */
let mutedVolume: number | null = null;

/**
 * 当前这一轮注册的订阅。
 *
 * 模块级保存是为了让 `setupCommandAndEvents` 变成**幂等**的：
 * 重复调用时先拆掉上一轮，再重新注册 ——
 * 否则同一个命令会被处理多次（快捷键按一次跳两首），
 * 而且旧的那份永远解不掉。
 */
let activeRegistry: ReturnType<typeof createSubscriptionRegistry> | null = null;

/**
 * 注册一个命令处理器，并登记到订阅表。
 *
 * 统一走这个函数，是为了让「注册」和「可解除」永远成对出现 ——
 * 漏写一个 off 的可能就消失了。
 */
function onCommand<K extends keyof ICommand>(
    command: K,
    cb: (data: ICommand[K], from: "main" | number) => void,
) {
    messageBus.onCommand(command, cb);
    activeRegistry?.add(command as string, cb as any);
}

/**
 * 注册一个 trackPlayer 事件监听，并登记到订阅表。
 */
function onPlayerEvent<T extends keyof InternalPlayerEvents>(
    event: T,
    cb: InternalPlayerEvents[T],
) {
    trackPlayer.on(event, cb as any);
    activeRegistry?.add(`player:${String(event)}`, cb as any);
}

/**
 * 设置事件
 *
 * @returns 解除函数：拆掉这一轮注册的所有订阅。
 *   调用它之后再调一次 `setupCommandAndEvents` 就是干净的重新初始化。
 */
export function setupCommandAndEvents() {
    // 重复调用时先拆上一轮，保证幂等
    teardownCommandAndEvents();

    activeRegistry = createSubscriptionRegistry();

    onCommand("SkipToNext", () => {
        trackPlayer.skipToNext();
    });
    onCommand("SkipToPrevious", () => {
        trackPlayer.skipToPrev();
    });
    const seekBy = (delta: number) => {
        if (!trackPlayer.currentMusic) {
            return;
        }
        // 切歌后音源还在取，progress 仍是上一首的；此时记下的跳转会被
        // 下一首的 loadedmetadata 套用（pendingSeek），所以直接忽略
        if (trackPlayer.playerState === PlayerState.Buffering) {
            return;
        }
        const { currentTime, duration } = trackPlayer.progress;
        // duration 非有限说明当前没有可用音源（例如播放失败后被重置）
        if (!isFinite(duration)) {
            return;
        }
        trackPlayer.seekTo(getSeekTarget(currentTime, duration, delta));
    };
    onCommand("SeekForward", () => {
        seekBy(5);
    });
    onCommand("SeekBackward", () => {
        seekBy(-5);
    });
    onCommand("SeekForwardLong", () => {
        seekBy(30);
    });
    onCommand("SeekBackwardLong", () => {
        seekBy(-30);
    });
    onCommand("ToggleMute", () => {
        // 静音不是「音量永远为 0」：记住静音前的音量，取消时还原回去
        if (mutedVolume !== null) {
            trackPlayer.setVolume(mutedVolume);
            mutedVolume = null;
        } else {
            mutedVolume = trackPlayer.volume;
            trackPlayer.setVolume(0);
        }
    });
    onCommand("TogglePlayerState", () => {
        if (trackPlayer.playerState === PlayerState.Playing) {
            trackPlayer.pause();
        } else {
            trackPlayer.resume();
        }
    });
    onCommand("SetRepeatMode", (mode) => {
        trackPlayer.setRepeatMode(mode);
    });
    onCommand("ToggleRepeatMode", () => {
        trackPlayer.toggleRepeatMode();
    });
    onCommand("ToggleMusicDetail", () => {
        if (musicDetailShownStore.getValue()) {
            MusicDetail.hide();
        } else {
            MusicDetail.show();
        }
    });
    onCommand("TogglePlayList", () => {
        if (getCurrentPanel()?.type === "PlayList") {
            hidePanel();
        } else {
            showPanel("PlayList", {
                coverHeader: musicDetailShownStore.getValue(),
            });
        }
    });
    onCommand("ToggleMinimode", () => {
        const isMiniMode = !!AppConfig.getConfig("private.minimode");
        appWindowUtil.setMinimodeWindow(!isMiniMode);
        if (!isMiniMode) {
            appWindowUtil.minMainWindow(true);
        }
    });
    // 搜索类命令都需要当前播放的歌曲，没有就静默返回
    const withCurrentMusic = (handler: (musicItem: IMusic.IMusicItem) => void) => {
        return () => {
            const musicItem = trackPlayer.currentMusic;
            if (!musicItem) {
                return;
            }
            handler(musicItem);
        };
    };
    onCommand(
        "SearchFullVersion",
        withCurrentMusic((musicItem) => {
            showModal("MusicAlternatives", { musicItem });
        }),
    );
    onCommand(
        "SearchMusicVideo",
        withCurrentMusic((musicItem) => {
            // 与详情页按钮、右键菜单走同一个入口：
            // 首次自动匹配，匹配不上时当场给候选列表，而不是三个入口三套行为
            void handleSearchMv(musicItem);
        }),
    );
    onCommand(
        "SearchLyric",
        withCurrentMusic((musicItem) => {
            showModal("SearchLyric", { musicItem });
        }),
    );
    onCommand(
        "SmartLyric",
        withCurrentMusic((musicItem) => {
            showModal("SmartLyric", { musicItem });
        }),
    );
    onCommand(
        "AudioRecognition",
        withCurrentMusic((musicItem) => {
            showModal("AudioRecognition", { musicItem });
        }),
    );
    onCommand("VolumeUp", (val = 0.04) => {
        trackPlayer.setVolume(Math.min(1, trackPlayer.volume + val));
    });

    onCommand("VolumeDown", (val = 0.04) => {
        trackPlayer.setVolume(Math.max(0, trackPlayer.volume - val));
    });

    onCommand("ToggleFavorite", async (item) => {
        const realItem = item || trackPlayer.currentMusic;
        if (MusicSheet.frontend.isFavoriteMusic(realItem)) {
            MusicSheet.frontend.removeMusicFromFavorite(realItem);
        } else {
            MusicSheet.frontend.addMusicToFavorite(realItem);
        }
    });

    onCommand("ToggleDesktopLyric", () => {
        const enableDesktopLyric = AppConfig.getConfig("lyric.enableDesktopLyric");
        appWindowUtil.setLyricWindow(!enableDesktopLyric);
        AppConfig.setConfig({
            "lyric.enableDesktopLyric": !enableDesktopLyric,
        });
    });

    onCommand("OpenMusicDetailPage", () => {
        MusicDetail.show();
    });

    onCommand("ToggleMainWindowVisible", () => {
        appWindowUtil.toggleMainWindowVisible();
    });


    const sendAppStateTo = (from: "main" | number) => {
        const appState: IAppState = {
            repeatMode: trackPlayer.repeatMode || RepeatMode.Queue,
            playerState: trackPlayer.playerState || PlayerState.None,
            musicItem: trackPlayer.currentMusicBasicInfo || null,
            lyricText: trackPlayer.lyric?.currentLrc?.lrc || null,
            parsedLrc: trackPlayer.lyric?.currentLrc || null,
            fullLyric: trackPlayer.lyric?.parser?.getLyricItems() || [],
            progress: trackPlayer.progress?.currentTime || 0,
            duration: trackPlayer.progress?.duration || 0,
            // 可视化窗口是**按需创建**的，它挂载时主窗口早已启动完毕——
            // 若这里不带主题色，它首次打开只会拿到默认配色，
            // 要等用户切一次主题才会跟上。
            themeColors: readThemeColors(),
        };

        messageBus.syncAppState(appState, from);
    };

    onCommand("SyncAppState", (_, from) => {
        sendAppStateTo(from);
    });
    sendAppStateTo("main");

    // 状态同步
    onPlayerEvent(PlayerEvents.StateChanged, state => {
        messageBus.syncAppState({
            playerState: state,
        });
    });

    onPlayerEvent(PlayerEvents.RepeatModeChanged, mode => {
        messageBus.syncAppState({
            repeatMode: mode,
        });
    });

    onPlayerEvent(PlayerEvents.CurrentLyricChanged, lyric => {
        messageBus.syncAppState({
            lyricText: lyric?.lrc,
            parsedLrc: lyric,
        });
    });

    onPlayerEvent(PlayerEvents.LyricChanged, lyric => {
        messageBus.syncAppState({
            fullLyric: lyric?.getLyricItems?.() || [],
        });
    });

    const progressChangedHandler = throttle((currentTime: CurrentTime) => {
        messageBus.syncAppState({
            progress: currentTime?.currentTime || 0,
            duration: currentTime.duration || 0,
        });
    }, 800);

    onPlayerEvent(PlayerEvents.ProgressChanged, progressChangedHandler);

    // 最近播放
    onPlayerEvent(PlayerEvents.MusicChanged, (musicItem) => {
        messageBus.syncAppState({
            musicItem,
            lyricText: null,
            fullLyric: [],
            parsedLrc: null,
            progress: 0,
            duration: 0,
        });
        addToRecentlyPlaylist(musicItem);
    });
}

/**
 * 拆掉这一轮注册的所有订阅。
 *
 * 幂等：没有注册过或已经拆过，调用都是安全的。
 *
 * 两类订阅走不同的解除入口：
 *   - 命令（`command:*` 之外的普通 key）→ messageBus.offCommand
 *   - 播放器事件（`player:` 前缀）→ trackPlayer.off
 */
export function teardownCommandAndEvents() {
    if (!activeRegistry) {
        return;
    }

    disposeSubscriptions(activeRegistry, (key, callback) => {
        if (key.startsWith("player:")) {
            const event = key.slice(
                "player:".length,
            ) as keyof InternalPlayerEvents;
            trackPlayer.off(event, callback as any);
            return;
        }
        messageBus.offCommand(key as any, callback as any);
    });

    activeRegistry = null;
}
