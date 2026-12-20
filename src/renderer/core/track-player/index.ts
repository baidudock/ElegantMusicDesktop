import { CurrentTime, ICurrentLyric, PlayerEvents } from "./enum";
import shuffle from "lodash.shuffle";
import {
    addSortProperty,
    getInternalData,
    getMediaPrimaryKey,
    getQualityOrder,
    isSameMedia,
    sortByTimestampAndIndex,
} from "@/common/media-util";
import { PlayerState, RepeatMode, sortIndexSymbol, timeStampSymbol, localPluginName } from "@/common/constant";
import LyricParser, { IParsedLrcItem } from "@/renderer/utils/lyric-parser";
import {
    getUserPreference,
    getUserPreferenceIDB,
    removeUserPreference,
    setUserPreference,
    setUserPreferenceIDB,
} from "@/renderer/utils/user-perference";
import AppConfig from "@shared/app-config/renderer";
import { createIndexMap, IIndexMap } from "@/common/index-map";
import _trackPlayerStore from "./store";
import EventEmitter from "eventemitter3";
import { IAudioController } from "@/types/audio-controller";
import AudioController from "@renderer/core/track-player/controller/audio-controller";
import logger from "@shared/logger/renderer";
import voidCallback from "@/common/void-callback";
import { delay } from "@/common/time-util";
import { createUniqueMap } from "@/common/unique-map";
import { appendToQueue } from "@/renderer/core/track-player/queue-append";
import { getLinkedLyric, getLinkedLyricText } from "@renderer/core/link-lyric";
import {
    applyLyricCandidate,
    hasSearched,
    markSearched,
    pickLyricCandidate,
    recordCandidates,
    searchLyricCandidates,
    unmarkSearched,
} from "@renderer/core/smart-lyric";
import { isEmptyLyricSource } from "@/common/lyric-util";
import { fsUtil } from "@shared/utils/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import { correctDurationByMeasured } from "@renderer/core/music-duration";
import { migrateMusicMeta } from "@renderer/core/music-meta";
import {
    findFullVersion,
    getCachedFullVersion,
    isPreviewItem,
    markAutoReplaced,
    markPreviewClip,
    replaceInSheets,
} from "@renderer/core/music-full-version";
import {
    findPlayableSource,
    seedFallbackResult,
    shouldReplaceQueueItem,
} from "@renderer/core/source-fallback";
import { withHardTimeout } from "@renderer/core/source-fallback/timeout";
import { SOURCE_FETCH_TIMEOUT } from "@renderer/core/source-fallback/pure";
import { preserveOriginalIdentity } from "@/common/same-song";
import { clearDeclinedSourceDecisions } from "@renderer/core/source-fallback/same-song-guard";
import { getSourceMap, rememberSourceMap, resolveSourceChainItem } from "@renderer/core/source-map";
import isLocalMusic from "@renderer/utils/is-local-music";
import { i18n } from "@/shared/i18n/renderer";
import { toast } from "react-toastify";
import {
    CROSSFADE_SECONDS,
    canStartCrossfade,
    decideContinuationOffset,
    decideCrossfadeGainsAt,
    decideSeekOffset,
    isInFadeWindow,
} from "@renderer/core/audio-dsp/crossfade.pure.ts";
import { isAudioDspEnabled } from "@renderer/core/audio-dsp/config.ts";
import {
    setupMediaSessionHandlers,
    updateMediaSessionPosition,
} from "@renderer/core/track-player/media-session";

/** 首次取源（含音质降级）的总预算；超时立即进入跨音源救援。 */
const MEDIA_SOURCE_FETCH_BUDGET = 12000;

const {
    musicQueueStore,
    currentMusicStore,
    currentLyricStore,
    repeatModeStore,
    progressStore,
    playerStateStore,
    currentVolumeStore,
    currentSpeedStore,
    currentQualityStore,
    resetProgress,
} = _trackPlayerStore;


/**
 * 播放器内部事件的类型映射。
 *
 * 导出它，是为了让订阅方（如 `document/commands.ts`）
 * 直接复用这份精确定义 —— 自己重新推导一遍枚举，
 * 很容易把 track-player 并不支持的事件也算进去。
 */
export interface InternalPlayerEvents {
    [PlayerEvents.RepeatModeChanged]: (repeatMode: RepeatMode) => void;
    [PlayerEvents.MusicChanged]: (musicItem: IMusic.IMusicItem | null) => void;
    [PlayerEvents.LyricChanged]: (parser: LyricParser | null) => void;
    [PlayerEvents.CurrentLyricChanged]: (lyric: IParsedLrcItem | null) => void;
    [PlayerEvents.Error]: (errorMusicItem: IMusic.IMusicItem | null, reason: any) => void;
    [PlayerEvents.ProgressChanged]: (progress: CurrentTime) => void;
    [PlayerEvents.StateChanged]: (state: PlayerState) => void;
}

/**
 * 自动切歌拦截钩子。
 *
 * 供「播完歌单后暂停」这类调度需求使用：返回 true 表示钩子已处理，
 * 播放器不再自动 skipToNext。默认不注入，行为与原先逐字一致。
 *
 * 只作用于切歌调度，**不进入音频处理路径**（不加 crossOrigin、
 * 不动 captureStream、不动「全局音量 × 本地增益」模型）。
 */
export type AutoNextInterceptor = (info: {
    currentIndex: number;
    queueLength: number;
    repeatMode: RepeatMode;
}) => boolean;

interface IPlayOptions {
    refreshSource?: boolean;
    restartOnSameMedia?: boolean;
    seekTo?: number;
    quality?: IMusic.IQualityKey;
}

interface ITrackOptions {
    seekTo?: number;
    // 自动播放
    autoPlay?: boolean;
}

class TrackPlayer {
    get currentMusic() {
        return currentMusicStore.getValue();
    }

    // 只有基础信息
    get currentMusicBasicInfo() {
        const currentMusic = this.currentMusic;
        if (!currentMusic) {
            return null;
        }

        return {
            platform: currentMusic.platform,
            title: currentMusic.title,
            artist: currentMusic.artist,
            id: currentMusic.id,
            album: currentMusic.album,
            artwork: currentMusic.artwork,
        } as IMusic.IMusicItem;
    }

    get progress() {
        return progressStore.getValue();
    }

    get playerState() {
        return playerStateStore.getValue();
    }

    get repeatMode() {
        return repeatModeStore.getValue();
    }

    get currentQuality() {
        return currentQualityStore.getValue();
    }

    get speed() {
        return currentSpeedStore.getValue();
    }

    get volume() {
        return currentVolumeStore.getValue();
    }

    get lyric() {
        return currentLyricStore.getValue();
    }

    get musicQueue() {
        return musicQueueStore.getValue();
    }

    get isEmpty() {
        return this.musicQueue.length <= 0;
    }

    private indexMap: IIndexMap;

    private currentIndex = -1;

    private audioController: IAudioController;

    /**
     * 播放用的 audio 元素，供可视化分析用（只读）。
     * 调用方不得改动它的 src / crossOrigin / volume。
     */
    get mediaElement(): HTMLAudioElement {
        return this.audioController.mediaElement;
    }

    /** 最近一次使用的音源 */
    private lastMediaSource: IPlugin.IMediaSourceResult | null = null;

    /** 最近一次测到的音频时长，用来判断是不是变了 */
    private lastMeasuredDuration = 0;

    /** 当前歌曲已经因为「音源中断」换过几次源了，防止无限重试 */
    private sourceRecoveryCount = 0;

    /**
     * 上一次播放是不是被浏览器的自动播放策略拦下了。
     *
     * iOS Safari 对「没有用户手势的带声播放」管得很严，
     * 拦下之后要等用户下一次交互才能重试。
     */
    private playBlocked = false;
    /** 换源次数上限 */
    private static readonly MAX_SOURCE_RECOVERY = 2;
    /**
     * 「源播不出来 → 找别的源」的尝试次数上限。
     *
     * 换源本身也有失败的时候（新源也可能坏），
     * 不设上限的话会变成「A 换 B，B 换 A」无限循环。
     */
    private static readonly MAX_SOURCE_FALLBACK = 5;
    /** 这一首歌已经换过几次源了 */
    private sourceFallbackCount = 0;
    /** 这一首歌换源时试过的条目（平台@id），避免来回换 */
    private triedFallbackItems = new Set<string>();

    private ee: EventEmitter<InternalPlayerEvents>;
    /** 自动切歌拦截钩子；见 AutoNextInterceptor。默认 null */
    private autoNextInterceptor: AutoNextInterceptor | null = null;

    // ---- 阶段 2 crossfade 编排状态（关闭态恒为 null / false，零副作用）----

    /** 已预取的下一首 file: URL；换歌时清空 */
    private crossfadeNextUrl: string | null = null;
    /** 预取 URL 对应的队列下标，防止切歌后旧预取套到新歌上 */
    private crossfadeNextIndex = -1;
    /** 当前是否处于交叉淡化窗口（第二元素正在淡入） */
    private crossfadeActive = false;
    /** 交叉结束后主元素的接续 seek 位置；onEnded 消费后置空 */
    private crossfadeSeekOffset: number | null = null;
    /**
     * 本次交叉**实际可用**的淡入淡出时长（秒）。
     *
     * 预取下一首是异步的，拿到 URL 时往往已经进入 3 秒窗口一截，
     * 若仍按固定 3 秒归一化，启动瞬间 p 会直接跳到 0.1–0.2
     * （主元素音量从 1 突降）—— 那是另一种台阶。
     * 改按「启动时的实际剩余时间」归一化：启动时 p=0、ended 时 p=1，
     * 两头都平滑；交叉时长自适应略短于 3 秒，接续位置仍以第二元素实际进度为准。
     */
    private crossfadeFadeSeconds = CROSSFADE_SECONDS;
    /** 预取是否正在进行，防止每帧重复触发异步取源 */
    private crossfadePrefetching = false;
    /** 已经尝试过预取的下标（无论成功失败），避免本首歌内每帧重复文件检查 */
    private crossfadePrefetchTriedIndex = -1;
    /**
     * 包络高频推进循环的定时器句柄。
     * 必须在 finishCrossfadeForEnded / cancelCrossfade / reset 里严格取消
     * （dispose 契约）；关闭态恒为 null，零副作用。
     */
    private crossfadeEnvelopeHandle: ReturnType<typeof setInterval> | null = null;
    /** 交叉最低余量复用纯模块常量，避免魔法数字 */
    private static readonly CROSSFADE_SECONDS = CROSSFADE_SECONDS;

    // ---- 关闭态「静默预交接」编排状态（crossfade 启用态恒为 null/false，零副作用）----

    /** 已预加载待命的下一首 file: URL（静默预交接专用） */
    private silentPreloadUrl: string | null = null;
    /** 预加载对应的队列下标，防止切歌后旧预加载套到新歌上 */
    private silentPreloadIndex = -1;
    /** 本次静默预交接是否已经触发（每首歌仅一次，避免窗口内每帧重复） */
    private silentPreloadTriedIndex = -1;

    constructor() {
        this.indexMap = createIndexMap();
        this.ee = new EventEmitter();
        this.audioController = new AudioController();
    }

    /** 注册自动切歌拦截钩子；传 null 撤销 */
    public setAutoNextInterceptor(interceptor: AutoNextInterceptor | null) {
        this.autoNextInterceptor = interceptor;
    }

    on<T extends keyof InternalPlayerEvents>(event: T, callback: InternalPlayerEvents[T]) {
        this.ee.on(event, callback as any);
    }

    off<T extends keyof InternalPlayerEvents>(event: T, callback: InternalPlayerEvents[T]) {
        this.ee.off(event, callback as any);
    }

    private setupEvents() {
        this.ee.on(PlayerEvents.Error, async (errorMusicItem) => {
            // config
            const needSkip = AppConfig.getConfig("playMusic.playError") === "skip";

            // 以前这里只把进度清零，界面上看不出发生了什么，
            // 用户只看到「歌曲自己停了」。给个提示。
            toast.error(i18n.t("playback.play_failed"));

            this.resetProgress();
            if (this.musicQueue.length > 1 && needSkip) {
                await delay(500);
                if (this.isCurrentMusic(errorMusicItem)) {
                    this.skipToNext();
                }
            }
        });

        setupMediaSessionHandlers({
            play: () => {
                this.resume();
            },
            pause: () => {
                this.pause();
            },
            nexttrack: () => {
                this.skipToNext();
            },
            previoustrack: () => {
                this.skipToPrev();
            },
            seekbackward: (offset) => {
                this.seekTo(Math.max(0, this.progress.currentTime - offset));
            },
            seekforward: (offset) => {
                this.seekTo(this.progress.currentTime + offset);
            },
            seekto: (seekTime) => {
                this.seekTo(seekTime);
            },
        });
    }


    private createAudioController() {
        const audioController = new AudioController();
        // 播放结束
        audioController.onEnded = () => {
            // 阶段 2 crossfade：交叉态结束时先恢复主元素音量、清理第二元素，
            // 拿到接续 seek 位置（第二元素已替下一首播了几秒，避免重播）。
            // 非交叉态时 finishCrossfadeForEnded 返回 null，下方逻辑逐字等于现状。
            const crossfadeSeek = this.finishCrossfadeForEnded();
            // 关闭态静默预交接：若下一首已预加载到 canplay，此刻让它瞬间出声，
            // 填补主元素换源期间的 ~100ms 空档。失败则静默退回原路径。
            // 与 crossfade 二选一（crossfadeSeek!==null 表示走的是交叉路径）。
            if (crossfadeSeek === null) {
                this.finishSilentHandoffForEnded();
            }
            this.resetProgress();

            switch (this.repeatMode) {
                case RepeatMode.Queue:
                case RepeatMode.Shuffle: {
                    // 调度钩子：让「播完歌单后暂停」等需求拦截自动切歌。
                    // 未注入时短路求值，行为与原先完全一致。
                    const intercepted = this.autoNextInterceptor?.({
                        currentIndex: this.currentIndex,
                        queueLength: this.musicQueue.length,
                        repeatMode: this.repeatMode,
                    });
                    if (!intercepted) {
                        if (crossfadeSeek !== null && crossfadeSeek > 0) {
                            // 交叉接续：直接切到下一首并从已淡入的位置续播。
                            // playIndex 内部照常 setCurrentMusic → MusicChanged（交叉结束才发）。
                            this.playIndex(this.currentIndex + 1, { seekTo: crossfadeSeek });
                        } else {
                            this.skipToNext();
                        }
                    }
                    break;
                }
                case RepeatMode.Loop: {
                    this.playIndex(this.currentIndex, {
                        restartOnSameMedia: true,
                    });
                }
            }
        };
        // 进度更新
        audioController.onProgressUpdate = ((progress) => {
            this.setProgress(progress);
            this.captureRealDuration(progress.duration);
            // 阶段 2 crossfade：仅在开关开 + 本地 file: 双歌 + 可视化关时生效。
            // 先推进已有交叉的包络，再检测是否进入新的交叉窗口（二者互斥）。
            if (this.crossfadeActive) {
                // 后台 / 窗口最小化时 rAF 会被浏览器节流甚至暂停，
                // 这里用低频的 ontimeupdate 兜底推进一次，保证包络不倒退。
                // 与 rAF 走同一个函数、同一个实时时间源，结果一致，不冲突。
                this.advanceCrossfadeEnvelope();
            } else if (isAudioDspEnabled()) {
                this.maybeStartCrossfade(progress);
            } else {
                // 关闭态：静默预交接——提前把下一首 file: 加载到 canplay 待命。
                // 与 crossfade 二选一，由开关裁决；听感逐字等于现状（不提前出声）。
                this.maybeSilentPreload(progress);
            }
            // 检查歌词
            if (this.lyric?.parser) {
                const lyricItem = this.lyric.parser.getPosition(progress.currentTime);
                if (this.lyric.currentLrc?.lrc !== lyricItem?.lrc) {
                    this.setCurrentLyric({
                        parser: this.lyric.parser,
                        currentLrc: lyricItem,
                    });
                }
            }
        });

        audioController.onVolumeChange = (volume) => {
            currentVolumeStore.setValue(volume);
            setUserPreference("volume", volume);
        };

        audioController.onSpeedChange = (speed) => {
            currentSpeedStore.setValue(speed);
            setUserPreference("speed", speed);
        };

        audioController.onPlayerStateChanged = (state) => {
            this.setPlayerState(state);
        };

        audioController.onError = async (type, reason) => {
            /**
             * 源播不出来（403/404/签名过期/防盗链）时，
             * 先找个别能播的源顶上 —— 别的平台上很可能有同一首歌且能播。
             *
             * 找得到就静默切过去，用户什么都不知道；
             * 找不到才走原来的「播放失败 → 跳过下一首」。
             */
            const switched = await this.switchToPlayableSource(
                audioController.musicItem,
            );
            if (switched) {
                return;
            }
            this.ee.emit(PlayerEvents.Error, audioController.musicItem, reason);
        };

        // 音源中途断了：重新取一次源，从当前位置接着播
        audioController.onStalled = () => {
            this.recoverFromBrokenSource();
        };
        // 本地文件没下全：改用在线音源
        audioController.onSourceIncomplete = () => {
            this.recoverFromBrokenSource();
        };
        // 播放被浏览器策略拦下（没有用户手势）：记下来，等用户下次交互时重试
        audioController.onPlayBlocked = () => {
            this.playBlocked = true;
        };


        this.audioController = audioController;
    }

    public async setup() {
        // 1. Config
        const [repeatMode, currentMusic, currentProgress, volume, speed, defaultQuality] = [
            getUserPreference("repeatMode"),
            getUserPreference("currentMusic"),
            getUserPreference("currentProgress"),
            getUserPreference("volume"),
            getUserPreference("speed"),
            getUserPreference("currentQuality") || AppConfig.getConfig("playMusic.defaultQuality"),
        ];
        const playList = ((await getUserPreferenceIDB("playList")) ?? []).filter(it => !!it);
        addSortProperty(playList);
        const deviceId = AppConfig.getConfig("playMusic.audioOutputDevice")?.deviceId;

        // 2. init audio controller
        this.createAudioController();
        this.setupEvents();

        // 3. resume state
        musicQueueStore.setValue(playList);
        this.indexMap.update(playList);

        if (repeatMode) {
            this.setRepeatMode(repeatMode as RepeatMode);
        }

        this.setCurrentMusic(currentMusic);
        this.currentIndex = this.findMusicIndex(currentMusic);

        if (deviceId) {
            this.setAudioOutputDevice(deviceId);
        }

        if (volume !== null && volume !== undefined) {
            this.setVolume(volume);
        }

        if (speed) {
            this.setSpeed(speed);
        }

        // 4. reload lyric
        this.fetchCurrentLyric();

        // 5. fetch music source
        withHardTimeout(
            this.fetchMediaSource(currentMusic, defaultQuality),
            MEDIA_SOURCE_FETCH_BUDGET,
        ).then((fetched) => {
            if (!fetched) {
                throw new Error("media source resume timeout");
            }
            const { mediaSource, quality } = fetched;
            if (this.isCurrentMusic(currentMusic)) {
                this.setTrack(mediaSource, currentMusic, {
                    seekTo: currentProgress,
                    autoPlay: false,
                });
                this.setCurrentQuality(quality);
            }
        }).catch(async () => {
            if (currentMusic && this.isCurrentMusic(currentMusic)) {
                toast.info(i18n.t("playback.searching_alternative_source"));
            }
            await this.switchToPlayableSource(currentMusic);
        });
    }


    // 切换播放模式
    public toggleRepeatMode() {
        let nextRepeatMode = this.repeatMode;
        switch (nextRepeatMode) {
            case RepeatMode.Shuffle:
                nextRepeatMode = RepeatMode.Loop;
                break;
            case RepeatMode.Loop:
                nextRepeatMode = RepeatMode.Queue;
                break;
            case RepeatMode.Queue:
                nextRepeatMode = RepeatMode.Shuffle;
                break;
        }

        this.setRepeatMode(nextRepeatMode);
    }

    public async playIndex(index: number, options: IPlayOptions = {}) {
        // 手动/自动切歌都要取消进行中的交叉（第二元素可能还在淡入），
        // 静默恢复主元素音量，避免残留半交叉态。交叉态 onEnded 已先 finish，此处为 no-op。
        this.cancelCrossfade();
        // 静默预交接：清掉「待命」的旧预加载元素；进行中的交接会被跳过（见方法注释）。
        this.clearSilentPreloadIfStale();
        const { refreshSource, restartOnSameMedia = true, seekTo, quality: intendedQuality } = options;
        if (index === -1 && this.musicQueue.length === 0) {
            // 播放列表为空
            return;
        }
        // 1. normalize index
        index = (index + this.musicQueue.length) % this.musicQueue.length;

        // 2. same media
        if (this.currentIndex === index && this.isCurrentMusic(this.musicQueue[index]) && !refreshSource) {
            if (restartOnSameMedia) {
                this.seekTo(0);
            }
            this.audioController.play();

            return;
        }

        // update music
        let nextMusicItem = this.musicQueue[index];

        /**
         * 这个条目之前换过源（源失效过，系统找过替代）：直接用替代条目，
         * **不再重新搜一遍**。
         *
         * 这是「下次播放同一首歌还是要搜索」的解法 ——
         * 换源成功时映射就记下来了（见 core/source-map）。
         */
        const mapped = await this.applyMappedSource(nextMusicItem, index);
        if (mapped) {
            nextMusicItem = mapped;
        }

        this.setCurrentMusic(nextMusicItem);
        this.currentIndex = index;

        this.setPlayerState(PlayerState.Buffering);
        this.audioController.prepareTrack?.(nextMusicItem);

        /**
         * 之前已经确认是片段、而且完整版已经找到了：直接换上去播。
         *
         * 这里只查缓存，不现检索 —— 检索要几秒，卡在播放前面体验很差
         * （短歌本来就不长，白等一趟还没结果）。没命中就先唱起来，
         * 交给「实测时长 → 判定片段 → 检索 → 替换」那条链路处理。
         */
        const cachedFullVersion = getCachedFullVersion(nextMusicItem);
        if (cachedFullVersion) {
            // 先标记：replaceMusic 内部会回到 playIndex，
            // 那时新条目已经进了队列，不先标记会被判定成片段再来一遍
            markAutoReplaced(cachedFullVersion);
            await this.replaceMusic(nextMusicItem, cachedFullVersion, {
                play: true,
                restartFromStart: true,
            });
            // 本地歌单里的同一首也换掉，下次从歌单播不用重新检索
            replaceInSheets(nextMusicItem, cachedFullVersion);
            toast.success(i18n.t("playback.full_version_replaced"));
            return;
        }

        try {
            const fetched = await withHardTimeout(
                this.fetchMediaSource(nextMusicItem, intendedQuality),
                MEDIA_SOURCE_FETCH_BUDGET,
            );
            if (!fetched) {
                throw new Error("media source fetch timeout");
            }
            const { mediaSource, quality } = fetched;

            if (!mediaSource.url) {
                throw new Error("mediaSource.url is empty");
            }

            if (!this.isCurrentMusic(nextMusicItem)) {
                // should be aborted
                return;
            }

            this.setCurrentQuality(quality);
            this.setTrack(mediaSource, nextMusicItem, {
                seekTo,
                autoPlay: true,
            });

            /**
             * 插件能直接给出音源的真实时长时，**播放刚开始**就能判定
             * 「拿到的其实是 30 秒试听」，立刻去找完整版。
             *
             * 以前只能等浏览器把音频播出来量：流式音源的时长先是 Infinity，
             * 要等缓冲够了浏览器才估算出真实值 —— 那是播到第 7 秒左右的事。
             * 现在检索在第 0 秒就发出去了，换完整版的时刻能提前好几秒。
             *
             * 不 await：检索要几秒，挡住播放体验太差。
             * 先唱起来，拿到完整版再换 —— 与原来的策略一致。
             */
            const realDuration = mediaSource.duration;
            if (realDuration && isPreviewItem(nextMusicItem.duration, realDuration)) {
                this.checkPreviewClip(nextMusicItem, realDuration).catch(console.error);
            }

            // extra information
            const musicInfo = await PluginManager.callPluginDelegateMethod(
                {
                    platform: nextMusicItem.platform,
                },
                "getMusicInfo",
                nextMusicItem,
            ).catch(voidCallback);

            if (!(musicInfo && this.isCurrentMusic(nextMusicItem) && typeof musicInfo === "object")) {
                return;
            }

            this.setCurrentMusic({
                ...nextMusicItem,
                ...musicInfo,
                platform: nextMusicItem.platform,
                id: nextMusicItem.id,
            });

        } catch (e) {
            if (!this.isCurrentMusic(nextMusicItem)) {
                return;
            }
            // 首次取源失败不能直接跳过：跨平台同曲可能完全可用。
            // 先保留队列位置并提示正在救援，成功时 switchToPlayableSource 会直接换源播放。
            toast.info(i18n.t("playback.searching_alternative_source"));
            const switched = await this.switchToPlayableSource(nextMusicItem);
            if (switched) {
                return;
            }
            // 所有候选都失败后才沿用用户设置的失败策略。
            this.setCurrentQuality(AppConfig.getConfig("playMusic.defaultQuality"));
            this.audioController.reset();
            this.ee.emit(PlayerEvents.Error, nextMusicItem, e);
        }


    }

    public async playMusic(musicItem: IMusic.IMusicItem, options: IPlayOptions = {}) {
        if (!musicItem) {
            return;
        }
        const queueIndex = this.findMusicIndex(musicItem);
        if (queueIndex === -1) {
            // TODO: 用add代替
            const newQueue = [
                ...this.musicQueue,
                {
                    ...musicItem,
                    [timeStampSymbol]: Date.now(),
                    [sortIndexSymbol]: 0,
                },
            ];
            this.setMusicQueue(newQueue);
            await this.playIndex(newQueue.length - 1, options);
        } else {
            await this.playIndex(queueIndex, options);
        }
    }

    /**
     * 换用当前歌曲的另一个音源（比如唱卡拉OK 时放伴奏版）。
     * 歌单与播放队列都不动，只是把声音换掉，并从当前进度接着播
     */
    public async switchAudioSource(mediaSource: IPlugin.IMediaSourceResult) {
        const musicItem = this.currentMusic;
        if (!musicItem || !mediaSource?.url) {
            return false;
        }
        const position = this.progress.currentTime || 0;
        this.setTrack(mediaSource, musicItem, {
            autoPlay: true,
            seekTo: position,
        });
        return true;
    }

    /** 当前正在用的音源，切回原唱时用得上 */
    public getCurrentMediaSource() {
        return this.lastMediaSource;
    }

    /**
     * 用新条目替换队列里的旧条目，保持原位置，并播放替换后的条目
     *
     * @param options.mediaSource 已经取好的源。给了就不重新取 ——
     *   「换源」那条链路已经探测过这个源了，再取一遍既慢又可能拿到另一个地址。
     * @returns 队列里是否存在并替换了旧条目
     */
    public async replaceMusic(
        oldItem: IMusic.IMusicItem,
        newItem: IMusic.IMusicItem,
        options: {
            play?: boolean;
            restartFromStart?: boolean;
            mediaSource?: IPlugin.IMediaSourceResult;
            quality?: IMusic.IQualityKey;
        } = {},
    ) {
        const {
            play = true,
            restartFromStart = true,
            mediaSource,
            quality,
        } = options;
        const queue = this.musicQueue;
        // indexMap 是覆盖式的，重复条目只会命中最后一个，这里必须按数组下标找
        const indexes: number[] = [];
        queue.forEach((item, index) => {
            if (isSameMedia(item, oldItem)) {
                indexes.push(index);
            }
        });
        if (!indexes.length) {
            // 队列里没有旧条目，追加播放即可
            if (play) {
                await this.playMusic(newItem);
            }
            return false;
        }
        const isCurrent = indexes.includes(this.currentIndex);
        const newQueue = [...queue];
        indexes.forEach((index) => {
            const origin = newQueue[index];
            newQueue[index] = {
                ...newItem,
                [timeStampSymbol]: origin?.[timeStampSymbol] ?? Date.now(),
                [sortIndexSymbol]: origin?.[sortIndexSymbol] ?? 0,
            };
        });
        this.setMusicQueue(newQueue);
        const targetIndex = indexes[0];
        if (isCurrent) {
            // setMusicQueue 会按 currentMusic 重算 currentIndex，换源后旧条目已不在队列里，会变成 -1
            this.currentIndex = targetIndex;
            this.setCurrentMusic(newQueue[targetIndex]);
        }
        if (play) {
            if (mediaSource) {
                // 源已经取好并探测过了，直接用
                if (quality) {
                    this.setCurrentQuality(quality);
                }
                this.setTrack(mediaSource, newQueue[targetIndex], {
                    seekTo: restartFromStart ? 0 : undefined,
                    autoPlay: true,
                });
            } else {
                await this.playIndex(targetIndex, {
                    // 换了音源，必须强制刷新，否则会走同曲短路分支只 seek 不换源
                    refreshSource: true,
                    seekTo: restartFromStart ? 0 : undefined,
                });
            }
        }
        return true;
    }

    public async playMusicWithReplaceQueue(musicList: IMusic.IMusicItem[], musicItem?: IMusic.IMusicItem) {
        if (!musicList.length && !musicItem) {
            return;
        }
        addSortProperty(musicList);
        if (this.repeatMode === RepeatMode.Shuffle) {
            musicList = shuffle(musicList);
        }
        musicItem = musicItem ?? musicList[0];
        this.setMusicQueue(musicList);
        await this.playMusic(musicItem);
    }

    public skipToPrev() {
        if (this.isEmpty) {
            this.setCurrentMusic(null);
            this.currentIndex = -1;
            return;
        }
        this.playIndex(this.currentIndex - 1);
    }

    public skipToNext() {
        if (this.isEmpty) {
            this.setCurrentMusic(null);
            this.currentIndex = -1;
            return;
        }
        this.playIndex(this.currentIndex + 1);
    }

    // ---- 阶段 2 crossfade 编排（全在 track-player 内，因为它持有队列/进度/audioController）----
    // 设计文档 §六；关闭态 / 非本地 file: / 可视化开 → 全部 early return，行为逐字等于现状。

    /**
     * 播放进度推进时调用：在歌曲结尾 3 秒窗口内检测能否交叉。
     * 只在「开关开 + 主源与下一首均为已下载 file: + 可视化关」时预取并启动第二元素。
     * 任何异常都静默直通（绝不因为 crossfade 让播放中断）。
     */
    /**
     * 关闭态「静默预交接」触发点：在结尾窗口内提前把下一首 file: 加载到
     * canplay 待命（不 play、不出声）。与 maybeStartCrossfade 由开关二选一。
     *
     * 白名单保守处理：当前音源 file: + 下一首已下载完整 + 队列有下一首 +
     * 时长足够进入窗口。任一不满足则零副作用——退回到原 120ms 空档，不会更差。
     */
    private maybeSilentPreload(progress: CurrentTime): void {
        // 已有待命 / 本首已尝试过 → 不再触发（每首歌仅一次异步预加载）
        if (this.audioController.hasSilentPreload) {
            return;
        }
        if (this.silentPreloadTriedIndex === this.currentIndex) {
            return;
        }
        const duration = this.lastMeasuredDuration || progress.duration;
        if (!isInFadeWindow(progress.currentTime, duration, TrackPlayer.CROSSFADE_SECONDS)) {
            return;
        }
        if (this.musicQueue.length < 2) {
            return;
        }
        const nextIndex = (this.currentIndex + 1) % this.musicQueue.length;
        if (nextIndex === this.currentIndex) {
            return;
        }
        const nextMusic = this.musicQueue[nextIndex];
        const currentUrl = this.audioController.resolvedSourceUrl;
        if (typeof currentUrl !== "string" || !currentUrl.startsWith("file:")) {
            return;
        }
        const downloaded = getInternalData<IMusic.IMusicItemInternalData>(
            nextMusic,
            "downloadData",
        );
        if (nextMusic?.platform !== localPluginName) {
            if (!downloaded || downloaded.incomplete) {
                return;
            }
        }
        this.silentPreloadTriedIndex = this.currentIndex;
        void this.prefetchLocalUrl(nextMusic).then((url) => {
            // 注意 isCurrentIndex 的语义是「传入下标是否为**当前曲目的下一首**」，
            // 必须传 nextIndex —— 传 currentIndex 会恒为 false（自身 != 下一首），
            // 预取结果被整段丢弃，预加载永不发生。
            if (!url || !this.isCurrentIndex(nextIndex)) {
                return;
            }
            // 预取完成时若已切歌，丢弃
            if (this.audioController.hasSilentPreload) {
                return;
            }
            const started = this.audioController.startSilentPreload?.(url);
            if (started) {
                this.silentPreloadUrl = url;
                this.silentPreloadIndex = nextIndex;
            }
        });
    }

    private maybeStartCrossfade(progress: CurrentTime): void {
        // 关闭态：一次配置读取后立即返回，零副作用
        if (!isAudioDspEnabled()) {
            return;
        }
        // 已在交叉 / 正在预取 → 返回
        if (this.crossfadeActive || this.crossfadePrefetching) {
            return;
        }
        const duration = this.lastMeasuredDuration || progress.duration;
        if (!isInFadeWindow(progress.currentTime, duration, TrackPlayer.CROSSFADE_SECONDS)) {
            return;
        }
        // 队列必须有下一首
        const nextIndex = (this.currentIndex + 1) % this.musicQueue.length;
        if (this.musicQueue.length < 2 || nextIndex === this.currentIndex) {
            return;
        }
        const nextMusic = this.musicQueue[nextIndex];
        const currentUrl = this.audioController.resolvedSourceUrl;
        const nextUrlReady = !!this.crossfadeNextUrl && this.crossfadeNextIndex === nextIndex;
        // 「下一首是本地已下载文件」与「下一首 URL 已就绪」是两个独立事实：
        // 前者可由内部数据同步判定（是否已下载完整），后者要等异步预取返回。
        // 二者若绑定同值，纯模块会先命中 next-not-local，预取分支将永不触发。
        const nextDownloaded = getInternalData<IMusic.IMusicItemInternalData>(
            nextMusic,
            "downloadData",
        );
        // 本地音乐库条目不参与下载（没有 downloadData），但它本身就是 file:，
        // 与「已下载的在线曲目」在交叉语义上等价 —— 都必须放行，
        // 否则本地音乐永远走不到交叉（实测：本地曲目 internalData 为空）。
        const nextIsLocalMusic = nextMusic?.platform === localPluginName;
        const nextLocalFile =
            nextIsLocalMusic || (!!nextDownloaded && !nextDownloaded.incomplete);
        // 白名单统一由纯模块判定（可视化关 / 本地 file: 双歌 / URL 就绪 / 时长足够）
        const gate = canStartCrossfade({
            featureEnabled: true, // 本方法开头已确认
            desktopOnly: true, // 桌面主窗口挂载（D4）
            visualizationActive: AppConfig.getConfig("visualization.enabled") === true,
            primaryLocalFile: typeof currentUrl === "string" && currentUrl.startsWith("file:"),
            nextLocalFile,
            nextUrlReady,
            duration,
        });
        if (!gate.allowed) {
            // 尚未取到下一首 URL → 尝试预取（每首歌仅一次）
            if (gate.reason === "next-url-missing" && this.crossfadePrefetchTriedIndex !== nextIndex) {
                this.crossfadePrefetching = true;
                this.crossfadePrefetchTriedIndex = nextIndex;
                void this.prefetchLocalUrl(nextMusic).then((url) => {
                    this.crossfadePrefetching = false;
                    if (url && this.isCurrentIndex(nextIndex)) {
                        this.crossfadeNextUrl = url;
                        this.crossfadeNextIndex = nextIndex;
                    }
                    // 预取完成时若仍在窗口内，下一次 progress 事件会启动交叉
                });
            }
            return;
        }
        // gate.allowed 必然意味着 nextUrlReady，但类型层面仍需判空
        if (this.crossfadeNextUrl) {
            this.beginCrossfade(this.crossfadeNextUrl, nextMusic.duration);
        }
    }

    /** 预取下一首的本地 file: URL：只认已下载且完整的音源，其余返回 null */
    private async prefetchLocalUrl(musicItem: IMusic.IMusicItem): Promise<string | null> {
        // 本地音乐库条目本身就是一个 file: 地址（parseLocalMusicItem 写 url），
        // 它不参与下载，因此没有 downloadData —— 这条分支必须先判，
        // 否则「本地音乐永远无法交叉 / 无法预加载」。
        if (musicItem?.platform === localPluginName) {
            const selfUrl = (musicItem as any)?.url;
            if (typeof selfUrl === "string" && selfUrl.startsWith("file:")) {
                return selfUrl;
            }
            const localPath = (musicItem as any)?.localPath;
            if (typeof localPath === "string" && localPath) {
                try {
                    const url = fsUtil.addFileScheme(localPath);
                    return typeof url === "string" && url.startsWith("file:") ? url : null;
                } catch {
                    return null;
                }
            }
            return null;
        }
        const downloaded = getInternalData<IMusic.IMusicItemInternalData>(
            musicItem,
            "downloadData",
        );
        if (!downloaded || downloaded.incomplete) {
            return null;
        }
        try {
            if (!(await fsUtil.isFile(downloaded.path))) {
                return null;
            }
            const url = fsUtil.addFileScheme(downloaded.path);
            return typeof url === "string" && url.startsWith("file:") ? url : null;
        } catch {
            return null;
        }
    }

    /** 启动交叉淡化：第二元素淡入、主元素淡出 */
    private beginCrossfade(nextUrl: string, nextDuration: number | undefined): void {
        if (!isAudioDspEnabled()) {
            return;
        }
        const started = this.audioController.startCrossfade?.(nextUrl, TrackPlayer.CROSSFADE_SECONDS);
        if (!started) {
            return;
        }
        this.crossfadeActive = true;
        // 接续位置在交叉结束时按第二元素的**实际播放进度**确定（见 finishCrossfadeForEnded）。
        // 这里只留一个「标称时长上限」参考：下一首标称时长已知且短于交叉时长时，
        // 接续位置要裁剪到它以内，避免 seek 越过下一首末尾。
        this.crossfadeSeekOffset = decideSeekOffset(
            TrackPlayer.CROSSFADE_SECONDS,
            nextDuration ?? 0,
        );
        // 按「启动瞬间的实际剩余时间」归一化包络：
        // 预取是异步的，拿到 URL 时窗口常已走掉一截。若仍用固定 3 秒，
        // 立即推进会把 p 直接跳到 0.1–0.2（主元素音量突降，另一种台阶）。
        // 用 min(3, 剩余) 后，启动时 p 恰为 0、ended 时恰为 1，两头都平滑。
        const audio = this.audioController.mediaElement;
        const duration = this.lastMeasuredDuration || audio.duration;
        const remaining = Number.isFinite(duration)
            ? Math.max(0, duration - audio.currentTime)
            : 0;
        this.crossfadeFadeSeconds =
            remaining > 0
                ? Math.min(TrackPlayer.CROSSFADE_SECONDS, remaining)
                : TrackPlayer.CROSSFADE_SECONDS;
        // 第二元素刚创建时音量是 0；若等到下一次 ontimeupdate（实测 250–268ms）
        // 才第一次推进，这段时间内主元素仍满音量、次元素静音 —— 等于没淡出
        // （PITFALLS B19 的「交叉起点空档」）。这里立刻按实时进度推进一次，
        // 再启动高频循环，把淡入淡出真正做成连续的。
        this.advanceCrossfadeEnvelope();
        this.startCrossfadeEnvelopeLoop();
    }

    /**
     * 用**实时**播放位置推进两路音量包络。
     *
     * 为什么不复用 onProgressUpdate 传进来的 progress.currentTime：
     * 那是 ontimeupdate 触发瞬间的快照（实测间隔 250–268ms），
     * 用它推进只会把 3 秒淡入淡出切成约 12 级台阶（PITFALLS B19）。
     * mediaElement.currentTime 是浏览器内部连续推进的时钟，只读它即可：
     * 暂停时不动（包络自然停住）、seek 时跳变（包络跟着走），
     * 且完全不触碰 src / crossOrigin / volume 写入路径（AGENTS.md 红线 4）。
     */
    private advanceCrossfadeEnvelope(): void {
        if (!this.crossfadeActive) {
            return;
        }
        const audio = this.audioController.mediaElement;
        const duration = this.lastMeasuredDuration || audio.duration;
        // 包络公式集中在纯模块：时间 → 进度 → 归一化增益；
        // controller 再乘自己的基准音量（userVolume × localGain）。
        // fadeSeconds 用本次实际可用时长（见 crossfadeFadeSeconds 注释），
        // 保证启动时 p=0、ended 时 p=1，不留启动瞬态台阶。
        const gains = decideCrossfadeGainsAt(
            audio.currentTime,
            duration,
            this.crossfadeFadeSeconds,
        );
        this.audioController.updateCrossfade?.(gains.primary, gains.secondary);
    }

    /**
     * 高频包络循环：按墙钟每 33ms 推进一次，相邻增益步进 ≈ 0.011，
     * 仍远低于 CROSSFADE_MAX_ENVELOPE_STEP(0.02)（该阈值相当于 60ms 间隔）。
     *
     * 用 setInterval 而不是 requestAnimationFrame：包络是**时间驱动**、
     * 不是画面驱动；rAF 在窗口不可见 / 最小化时会被 Chromium 完全暂停，
     * 那样「最小化窗口继续听歌」这个最常见场景里淡入淡出又会退化成台阶
     * （实测 CDP 环境下 rAF 采样 0 帧，开启焦点模拟后才有 16.6ms）。
     * 主窗口已设 `backgroundThrottling: false`，保证隐藏窗口里定时器不被引擎节流。
     * 交叉结束 / 取消时由 stopCrossfadeEnvelopeLoop 严格取消。
     *
     * 33ms（2026-12-17，从 16ms 调整）：16ms 的步进 ≈ 0.0053 远低于阈值，
     * 有约 4 倍冗余；Windows 上 62.5Hz 的定时器唤醒有可观的调度成本，
     * 且每次推进写两路 `<audio>.volume` 会触发 Chromium 音频管线更新。
     * 降到 33ms（30Hz）唤醒次数近乎减半，步进 ≈ 0.011 仍有约 2 倍冗余，
     * 听感无差别（0.02 阈值本身按「60ms 间隔才越界」设计）。
     */
    private startCrossfadeEnvelopeLoop(): void {
        this.stopCrossfadeEnvelopeLoop();
        this.crossfadeEnvelopeHandle = setInterval(() => {
            if (!this.crossfadeActive) {
                this.stopCrossfadeEnvelopeLoop();
                return;
            }
            this.advanceCrossfadeEnvelope();
        }, 33);
    }

    private stopCrossfadeEnvelopeLoop(): void {
        if (this.crossfadeEnvelopeHandle !== null) {
            clearInterval(this.crossfadeEnvelopeHandle);
            this.crossfadeEnvelopeHandle = null;
        }
    }

    /** 交叉结束（主元素 onEnded）：清理第二元素、恢复音量，返回接续 seek 位置 */
    private finishCrossfadeForEnded(): number | null {
        if (!this.crossfadeActive) {
            return null;
        }
        // 接续位置 = 第二元素**实际播到的秒数**（唯一可靠来源）。
        // 本地音乐项没有 duration 字段，用标称时长推算会得到 0，
        // 主元素就会从头重播下一首前几秒，交叉淡化的听感优势被完全抵消。
        const secondaryPosition = this.audioController.crossfadeSecondaryPosition ?? 0;
        const actualOffset = decideContinuationOffset(secondaryPosition);
        // 标称时长上限裁剪：下一首已知时长且比实际进度短时，接续位置不能越过它的末尾。
        const cap = this.crossfadeSeekOffset ?? 0;
        const offset = cap > 0 ? Math.min(actualOffset, cap) : actualOffset;
        // 先停包络循环，避免清理过程中 rAF 又写一次两路音量
        this.stopCrossfadeEnvelopeLoop();
        this.audioController.finishCrossfade?.(offset);
        this.crossfadeActive = false;
        this.crossfadeSeekOffset = null;
        this.crossfadeFadeSeconds = CROSSFADE_SECONDS;
        this.clearCrossfadePrefetch();
        return offset > 0 ? offset : null;
    }

    /**
     * 关闭态静默预交接收口（主元素 onEnded）：
     * 若下一首已预加载到 canplay，让它瞬间出声填补换源空档。
     * 主元素换源并起播后由 completeCrossfadeHandoff 原子收口（同交叉态）。
     * 不返回 seek 位置——交接由 audio-controller 内部按第二元素进度判定，
     * 上层照常走 skipToNext → playIndex（MusicChanged 时序不变）。
     */
    private finishSilentHandoffForEnded(): void {
        if (!this.audioController.hasSilentPreload) {
            return;
        }
        const activated = this.audioController.activateSilentHandoff?.();
        if (activated) {
            // 已激活：交接进行中，清掉待命索引但保留元素（由 complete 收口）。
            this.silentPreloadUrl = null;
            this.silentPreloadIndex = -1;
        } else {
            // 预加载没赶上（readyState 不足）：静默退回原路径
            this.clearSilentPreloadState();
        }
    }

    /** 清理静默预交接的编排状态（不动已激活的交接元素） */
    private clearSilentPreloadState(): void {
        this.silentPreloadUrl = null;
        this.silentPreloadIndex = -1;
        this.silentPreloadTriedIndex = -1;
    }

    /**
     * 切歌时清理静默预加载的「待命」元素。
     *
     * 关键时序（与缺陷 2 同款）：自然 ended 时会先 activateSilentHandoff
     * 进入交接（crossfading=true），再走 skipToNext → playIndex。此刻绝不能
     * 清掉正在交接的第二元素，否则重新制造静音。所以：
     * - 交接进行中（isCrossfading）→ 一律不动；
     * - 仅待命（hasSilentPreload 且未 crossfading）→ 手动切歌时清掉旧待命，
     *   下一轮会按新队列重新预加载（这次没有预交接保护，但不会更差）。
     */
    private clearSilentPreloadIfStale(): void {
        if (this.audioController.isCrossfading) {
            return;
        }
        if (this.audioController.hasSilentPreload) {
            this.audioController.cancelCrossfade?.();
        }
        this.clearSilentPreloadState();
    }

    /** 换歌 / 取消 / 失败时静默清理交叉态，恢复主元素音量，不弹提示 */
    private cancelCrossfade(): void {
        // 无论是否处于交叉态都尝试清理，防止残留句柄（dispose 契约）
        this.stopCrossfadeEnvelopeLoop();
        if (!this.crossfadeActive) {
            this.clearCrossfadePrefetch();
            return;
        }
        this.audioController.cancelCrossfade?.();
        this.crossfadeActive = false;
        this.crossfadeSeekOffset = null;
        this.crossfadeFadeSeconds = CROSSFADE_SECONDS;
        this.clearCrossfadePrefetch();
    }

    private clearCrossfadePrefetch(): void {
        this.crossfadeNextUrl = null;
        this.crossfadeNextIndex = -1;
        this.crossfadePrefetching = false;
        this.crossfadePrefetchTriedIndex = -1;
    }

    /** 判断某下标是否仍是当前播放曲目的下一首 */
    private isCurrentIndex(nextIndex: number): boolean {
        return (
            this.currentIndex >= 0 &&
            nextIndex === (this.currentIndex + 1) % this.musicQueue.length
        );
    }

    // 重置播放状态
    public reset() {
        this.cancelCrossfade();
        this.audioController.reset();
        this.setMusicQueue([]);
        this.setCurrentMusic(null);
        this.resetProgress();
        this.currentIndex = -1;

    }

    public seekTo(seconds: number) {
        this.audioController.seekTo(seconds);
    }

    public pause() {
        this.audioController.pause();
        if (this.playerState !== this.audioController.playerState) {
            this.setPlayerState(this.audioController.playerState);
        }
    }

    /**
     * 上一次播放被浏览器策略拦下时，在用户下一次交互里重试。
     *
     * @returns 是否真的重试了（没被拦过就返回 false）
     */
    public retryBlockedPlay(): boolean {
        if (!this.playBlocked) {
            return false;
        }
        this.playBlocked = false;
        this.resume();
        return true;
    }

    public resume() {
        this.audioController.play();

        if (this.playerState !== this.audioController.playerState) {
            this.setPlayerState(this.audioController.playerState);
        }
    }

    public setVolume(volume: number) {
        this.audioController.setVolume(volume);
    }

    /**
     * 本地增益：唱卡拉OK 时单独调人声响度，
     * 不影响全局音量与用户偏好
     */
    public setLocalGain(gain: number) {
        this.audioController.setLocalGain?.(gain);
    }

    public setSpeed(speed: number) {
        this.audioController.setSpeed(speed);
    }

    public addNext(musicItems: IMusic.IMusicItem | IMusic.IMusicItem[]) {
        let _musicItems: IMusic.IMusicItem[];
        if (Array.isArray(musicItems)) {
            _musicItems = musicItems;
        } else {
            _musicItems = [musicItems];
        }

        const now = Date.now();

        let duplicateIndex = -1;
        _musicItems.forEach((item, index) => {
            _musicItems[index] = {
                ...item,
                [timeStampSymbol]: now,
                [sortIndexSymbol]: index,
            };
            if (duplicateIndex === -1 && this.isCurrentMusic(item)) {
                duplicateIndex = index;
            }
        });

        if (duplicateIndex !== -1) {
            _musicItems = [
                _musicItems[duplicateIndex],
                ..._musicItems.slice(0, duplicateIndex),
                ..._musicItems.slice(duplicateIndex + 1),
            ];
        }


        const startPart = [];
        const tailPart = [];

        const oldQueue = this.musicQueue;
        const uniqueMap = createUniqueMap(_musicItems);

        for (let i = 0; i < oldQueue.length; ++i) {
            if (i <= this.currentIndex) {
                if (!uniqueMap.has(oldQueue[i])) {
                    startPart.push(oldQueue[i]);
                }
            } else {
                if (!uniqueMap.has(oldQueue[i])) {
                    tailPart.push(oldQueue[i]);
                }
            }
        }


        const newQueue = [
            ...startPart,
            ..._musicItems,
            ...tailPart,
        ];

        this.setMusicQueue(newQueue);
    }

    /**
     * 把一批歌**追加到队列末尾**，不打断当前播放。
     *
     * 与 `addNext` 的区别：那个是插到当前歌曲之后（下一首播这个），
     * 这个是接到队尾（把这张歌单加到播放列表后面）。
     *
     * 已在队列里的歌会被跳过，不会重复添加。
     *
     * @returns 实际入队的数量与被跳过的数量，供调用方给用户反馈
     */
    public appendToQueue(musicItems: IMusic.IMusicItem | IMusic.IMusicItem[]) {
        const _musicItems = Array.isArray(musicItems)
            ? musicItems
            : [musicItems];
        if (!_musicItems.length) {
            return { appendedCount: 0, skippedCount: 0 };
        }

        const { appended, skipped } = appendToQueue(
            this.musicQueue,
            _musicItems,
        );
        if (!appended.length) {
            return { appendedCount: 0, skippedCount: skipped.length };
        }

        // 追加进来的歌要带上时间戳与排序下标，
        // 否则「按加入时间排序」之类的操作会拿到 undefined
        const now = Date.now();
        const stamped = appended.map((item, index) => ({
            ...item,
            [timeStampSymbol]: now,
            [sortIndexSymbol]: index,
        }));

        this.setMusicQueue([...this.musicQueue, ...stamped]);
        return {
            appendedCount: appended.length,
            skippedCount: skipped.length,
        };
    }


    public removeMusic(musicItems: IMusic.IMusicItem | IMusic.IMusicItem[] | number) {
        if (Array.isArray(musicItems)) {
            const uniqueMap = createUniqueMap(musicItems);

            const newQueue = [];
            const oldQueue = this.musicQueue;

            for (let i = 0; i < oldQueue.length; i++) {
                const musicItem = oldQueue[i];
                if (uniqueMap.has(musicItem)) {
                    if (this.currentIndex === i) {
                        this.audioController.reset();
                        this.currentIndex = -1;
                        resetProgress();
                        this.setCurrentMusic(null);
                    }
                } else {
                    newQueue.push(musicItem);
                    if (this.currentIndex === i) {
                        this.currentIndex = newQueue.length - 1;
                    }
                }
            }
            this.setMusicQueue(newQueue);
        } else {

            const musicIndex = typeof musicItems === "number" ? musicItems : this.findMusicIndex(musicItems);
            if (musicIndex === -1) {
                return;
            }
            if (musicIndex === this.currentIndex) {
                this.audioController.reset();
                this.currentIndex = -1;
                resetProgress();
                this.setCurrentMusic(null);
            }

            const newQueue = [...this.musicQueue];
            newQueue.splice(musicIndex, 1);
            this.setMusicQueue(newQueue);
        }
    }


    public async setQuality(quality: IMusic.IQualityKey) {
        const currentMusic = this.currentMusic;
        if (currentMusic && quality !== this.currentQuality) {
            const { mediaSource, quality: realQuality } = await this.fetchMediaSource(currentMusic, quality);
            if (this.isCurrentMusic(currentMusic)) {
                this.setTrack(mediaSource, currentMusic, {
                    seekTo: this.progress.currentTime ?? 0,
                    autoPlay: this.playerState === PlayerState.Playing,
                });
                this.setCurrentQuality(realQuality);
            }
        }
    }

    public setRepeatMode(repeatMode: RepeatMode) {
        if (repeatMode === RepeatMode.Shuffle) {
            this.setMusicQueue(shuffle(this.musicQueue));
        } else if (this.repeatMode === RepeatMode.Shuffle) {
            this.setMusicQueue(sortByTimestampAndIndex(this.musicQueue, true));
        }
        repeatModeStore.setValue(repeatMode);
        setUserPreference("repeatMode", repeatMode);
        this.ee.emit(PlayerEvents.RepeatModeChanged, repeatMode);
    }

    public async setAudioOutputDevice(deviceId?: string) {
        try {
            await this.audioController.setSinkId(deviceId ?? "");
        } catch (e) {
            logger.logError("设置音频输出设备失败", e);
        }
    }

    public setMusicQueue(musicQueue: IMusic.IMusicItem[]) {
        musicQueueStore.setValue(musicQueue);
        setUserPreferenceIDB("playList", musicQueue);
        this.indexMap.update(musicQueue);
        this.currentIndex = this.findMusicIndex(this.currentMusic);
    }


    public async fetchCurrentLyric(forceLoad = false) {
        const currentMusic = this.currentMusic;

        if (!currentMusic) {
            this.setCurrentLyric(null);
            return;
        }

        const currentLyric = this.lyric;
        if (!forceLoad && currentLyric && this.isCurrentMusic(currentLyric?.parser?.musicItem)) {
            return;
        }
        try {
            // 直接关联的歌词文本（声音识别等场景）
            const linkedText = await getLinkedLyricText(currentMusic);
            if (linkedText?.rawLrc) {
                if (!this.isCurrentMusic(currentMusic)) {
                    return;
                }
                this.applyLyricText(currentMusic, linkedText.rawLrc, linkedText.translation);
                return;
            }

            // 获取被关联的歌词
            const linkedLyricItem = await getLinkedLyric(currentMusic);
            let lyricSource: ILyric.ILyricSource | null = null;

            if (linkedLyricItem) {
                lyricSource = await this.safeGetLyric(linkedLyricItem);
            }
            if (!lyricSource && this.isCurrentMusic(currentMusic)) {
                lyricSource = await this.safeGetLyric(currentMusic);
            }

            if (!this.isCurrentMusic(currentMusic)) {
                return;
            }

            if (isEmptyLyricSource(lyricSource?.rawLrc, lyricSource?.translation)) {
                // 没有歌词，尝试用标题/歌手智能匹配
                this.setCurrentLyric({});
                void this.trySmartLyric(currentMusic);
                return;
            }

            const rawLrc = lyricSource.rawLrc || lyricSource.translation;
            const parser = new LyricParser(rawLrc, {
                musicItem: currentMusic,
                translation: lyricSource.translation,
                // 插件给了逐字歌词就用真的，没有就按行均分生成伪逐字
                wordLyric: lyricSource.wordLyric,
            });

            this.setCurrentLyric({
                parser,
                currentLrc: parser.getPosition(this.progress.currentTime || 0),
            });
        } catch (e) {
            logger.logError("歌词解析失败", e);
            this.setCurrentLyric({});
        }


    }

    /**
     * 取歌词。插件报错时按没有歌词处理，
     * 否则异常会中断后面的智能匹配
     */
    private async safeGetLyric(
        musicItem: IMusic.IMusicItem,
    ): Promise<ILyric.ILyricSource | null> {
        try {
            return await PluginManager.callPluginDelegateMethod(
                musicItem,
                "getLyric",
                musicItem,
            );
        } catch (e) {
            logger.logError("获取歌词失败", e);
            return null;
        }
    }

    /** 直接用一段歌词文本刷新当前歌词 */
    public applyLyricText(
        musicItem: IMusic.IMusicItem,
        rawLrc: string,
        translation?: string,
    ) {
        if (!this.isCurrentMusic(musicItem)) {
            return;
        }
        const parser = new LyricParser(rawLrc, {
            musicItem,
            translation,
        });
        this.setCurrentLyric({
            parser,
            currentLrc: parser.getPosition(this.progress.currentTime || 0),
        });
    }

    /**
     * 歌词缺失时，用清洗后的标题去各个插件里搜索候选。
     * 得分足够高时直接关联，否则把候选留给界面展示。
     */
    private async trySmartLyric(musicItem: IMusic.IMusicItem) {
        if (!AppConfig.getConfig("lyric.smartSearch.enabled")) {
            return;
        }
        if (hasSearched(musicItem)) {
            return;
        }
        markSearched(musicItem);
        try {
            const threshold =
                AppConfig.getConfig("lyric.smartSearch.autoApplyThreshold") ?? 0.8;
            const candidates = await searchLyricCandidates(musicItem, {
                stopWhenScore: threshold,
            });
            recordCandidates(musicItem, candidates);
            if (!candidates.length) {
                // 接口被风控时可能什么都没搜到，下次播放再试一次
                unmarkSearched(musicItem);
                return;
            }
            // 得分最高的候选未必真的有歌词，顺位往下找
            const usable = await pickLyricCandidate(candidates, threshold);
            if (!usable) {
                return;
            }
            await applyLyricCandidate(musicItem, usable);
            if (!this.isCurrentMusic(musicItem)) {
                return;
            }
            await this.fetchCurrentLyric(true);
        } catch (e) {
            logger.logError("智能匹配歌词失败", e);
        }
    }


    private async fetchMediaSource(
        musicItem: IMusic.IMusicItem,
        quality?: IMusic.IQualityKey,
        options?: { preferLocal?: boolean },
    ) {
        const defaultQuality = AppConfig.getConfig("playMusic.defaultQuality");
        const whenQualityMissing = AppConfig.getConfig("playMusic.whenQualityMissing");

        const qualityOrder = getQualityOrder(quality ?? defaultQuality, whenQualityMissing);

        let mediaSource: IPlugin.IMediaSourceResult | null = null;
        let realQuality: IMusic.IQualityKey = qualityOrder[0];

        // 1. 判断是否已下载
        //    换源重试时不走本地文件 —— 本地文件没下全正是最常见的断流原因
        const preferLocal = options?.preferLocal ?? true;
        const downloadedData = getInternalData<IMusic.IMusicItemInternalData>(
            musicItem,
            "downloadData",
        );
        if (preferLocal && downloadedData) {
            const { quality, path: _path, incomplete } = downloadedData;
            // 下载时就知道文件没下全的（时长明显短于标称时长），
            // 这种文件播到断点就没声音了，直接改用在线音源
            if (!incomplete && (await fsUtil.isFile(_path))) {
                return {
                    quality,
                    mediaSource: {
                        url: fsUtil.addFileScheme(_path),
                    },
                };
            }
        }

        // 2. 如果没有下载
        for (const quality of qualityOrder) {
            try {
                // 插件不实现取消；首次取源也必须由播放器收手，否则永远进不了救援。
                mediaSource = await withHardTimeout(
                    PluginManager.callPluginDelegateMethod(
                        { platform: musicItem.platform },
                        "getMediaSource",
                        musicItem,
                        quality,
                    ),
                    SOURCE_FETCH_TIMEOUT,
                );
                if (!mediaSource?.url) {
                    continue;
                }
                realQuality = quality;
                break;
            } catch {
                // pass
            }
        }
        return {
            quality: realQuality,
            mediaSource: mediaSource,
        };
    }


    /**
     * 音源中途断了，换一次源接着播。
     *
     * 断流有两种常见来源：
     *   1. 本地下载的文件没下全（下载中断留下的半截文件）——改用在线音源；
     *   2. 网络流被切断（连接提前结束、地址过期）——重新取一个新地址。
     * 两种都用在线音源重试，重试次数用完就按播放失败处理。
     */
    private async recoverFromBrokenSource() {
        const musicItem = this.currentMusic;
        if (!musicItem) {
            return;
        }
        if (this.sourceRecoveryCount >= TrackPlayer.MAX_SOURCE_RECOVERY) {
            /**
             * 同一个源重取几次还是断 —— 换一条源试试。
             *
             * 换源也失败才真的算「播放失败」（按配置跳过或停下）。
             */
            const switched = await this.switchToPlayableSource(musicItem);
            if (switched) {
                return;
            }
            this.ee.emit(
                PlayerEvents.Error,
                musicItem,
                new Error("音源中断"),
            );
            return;
        }
        this.sourceRecoveryCount++;
        // 从断掉的地方接着播
        const position = this.progress.currentTime || 0;
        try {
            const fetched = await withHardTimeout(
                this.fetchMediaSource(
                    musicItem,
                    this.currentQuality,
                    { preferLocal: false },
                ),
                MEDIA_SOURCE_FETCH_BUDGET,
            );
            if (!fetched) {
                throw new Error("media source recovery timeout");
            }
            const { mediaSource, quality } = fetched;
            if (!mediaSource?.url || !this.isCurrentMusic(musicItem)) {
                return;
            }
            this.setCurrentQuality(quality);
            this.setTrack(mediaSource, musicItem, {
                seekTo: position,
                autoPlay: true,
            });
            toast.info(i18n.t("playback.source_recovered"));
        } catch (e) {
            this.ee.emit(PlayerEvents.Error, musicItem, e);
        }
    }

    /**
     * 当前源播不出来时，找一个能播的源顶上。
     *
     * 降级阶梯（从快到慢）：
     *   1. 同平台换音质 / 重新取一次源（1~2 个 RTT）
     *   2. 本地歌单里同一首歌的其它条目（本地查询 + 1 个 RTT）
     *   3. 跨平台搜索（2~5 个 RTT）
     *
     * 每一层都先「探测」再采用 —— 探测只要 1 个 RTT，
     * 而直接试播要 3~10 秒（详见 source-fallback 模块的注释）。
     *
     * @returns 换成了别的源就返回 true；实在找不到返回 false
     */
    private async switchToPlayableSource(
        musicItem?: IMusic.IMusicItem | null,
    ): Promise<boolean> {
        if (!musicItem || !this.isCurrentMusic(musicItem)) {
            return false;
        }
        // 本地音乐没有「别的源」可换 —— 它就在本地文件里
        if (isLocalMusic(musicItem)) {
            return false;
        }
        if (this.sourceFallbackCount >= TrackPlayer.MAX_SOURCE_FALLBACK) {
            return false;
        }
        this.sourceFallbackCount++;
        this.triedFallbackItems.add(getMediaPrimaryKey(musicItem));

        const position = this.progress.currentTime || 0;
        toast.info(i18n.t("playback.searching_alternative_source"));
        try {
            let result: Awaited<ReturnType<typeof findPlayableSource>> = null;
            // 一轮救援最多 20 秒；卡住或暂时性失败后整轮重试一次。
            // 两轮都无果才沿用用户的失败策略，绝不无限等待。
            for (let round = 0; round < 2 && !result; round++) {
                if (round > 0) {
                    logger.logInfo("[source-fallback] 本轮救援未成功，重试一轮", {
                        from: getMediaPrimaryKey(musicItem),
                    });
                }
                result = await findPlayableSource(musicItem, {
                    triedItemKeys: [...this.triedFallbackItems],
                    currentQuality: this.currentQuality,
                    budgetMs: 20000,
                    // 2026-12-19：只有播放器的源救援链路允许弹窗请用户决策。
                    // 自动候选被同曲校验挡光时，把「像但不确定」的候选交给用户挑，
                    // 不自动换成另一首歌（用户底线：不能改了原歌曲名）。
                    allowUserDecision: true,
                });
                if (!result && round === 0 && this.isCurrentMusic(musicItem)) {
                    await delay(500);
                }
            }
            if (!result) {
                return false;
            }
            // 检索期间用户可能已经切歌了
            if (!this.isCurrentMusic(musicItem)) {
                return false;
            }

            this.triedFallbackItems.add(getMediaPrimaryKey(result.musicItem));
            logger.logInfo("[source-fallback] 已找到可用音源", {
                from: getMediaPrimaryKey(musicItem),
                to: getMediaPrimaryKey(result.musicItem),
                quality: result.quality,
                layer: result.layer,
            });

            /**
             * 2026-12-19：换源只换「哪个平台能播」，**不换歌名**。
             *
             * 用户底线：不能改了原歌曲名。
             *
             * 跨平台搜索可能搜到根本不是同一首歌的条目（同名歌、翻唱、改编）。
             * 候选的同一性已由 `source-fallback` 的同曲校验把关（只有 `accept`
             * 才允许自动换），但这里是最后一道保险 —— 落到队列 / 歌单 / 映射里的
             * 条目一律沿用**原曲**的歌名、歌手、专辑，只换 platform@id 与音源。
             * 万一判定有偏差，用户看到的歌名也不会凭空变成另一首。
             */
            const adopted = preserveOriginalIdentity(
                musicItem,
                result.musicItem,
            ) ?? result.musicItem;

            if (shouldReplaceQueueItem(musicItem, result.musicItem)) {
                /**
                 * 换成了别的平台的版本：队列里的条目也要换 ——
                 * 否则队列里留着一个播不了的条目，用户点「下一首」还会撞上它。
                 *
                 * 歌单里也替换掉（与完整版替换同一口径）：否则下次从歌单播，
                 * 还拿着原来播不了的条目重新搜一遍。
                 */
                const fallbackCount = this.sourceFallbackCount;
                const triedItems = new Set(this.triedFallbackItems);
                await this.replaceMusic(musicItem, adopted, {
                    play: false,
                    mediaSource: result.mediaSource,
                    quality: result.quality,
                });
                // replaceMusic 会切换当前条目并重置换源状态；同一首歌的救援不能因此清零。
                this.sourceFallbackCount = fallbackCount;
                this.triedFallbackItems = triedItems;
            }

            this.setCurrentQuality(result.quality);
            this.setTrack(result.mediaSource, adopted, {
                seekTo: position,
                autoPlay: true,
            });
            if (shouldReplaceQueueItem(musicItem, result.musicItem)) {
                // 本地歌单里的同一首也换掉，下次从歌单播不用重新搜索。
                // 放在开始播放之后 await：写盘不该挡住出声。
                await replaceInSheets(musicItem, adopted);
                /**
                 * 把「旧条目 → 新条目」记下来。
                 *
                 * 这是「下次播放同一首歌还是要搜索」的解法 ——
                 * 映射落盘后，下次播到旧条目时直接用新条目，不再走一遍
                 * 「取源 → 探测 → 跨平台搜索」。
                 */
                await rememberSourceMap(musicItem, adopted, "failed");
                /**
                 * 用户手动改过的歌名 / 歌手 / 专辑跟着迁到新条目 ——
                 * 否则旧条目被替换掉时，用户改的信息就一起消失了。
                 */
                await migrateMusicMeta(musicItem, adopted);
            }
            toast.info(
                i18n.t("playback.source_switched", {
                    platform:
                        PluginManager.getPluginDisplayName(
                            result.musicItem.platform,
                        ) ?? result.musicItem.platform,
                }),
            );
            return true;
        } catch (e) {
            console.log(e);
            return false;
        }
    }

    // 只读数据的设置
    private setCurrentMusic(musicItem: IMusic.IMusicItem | null) {
        if (!this.isCurrentMusic(musicItem)) {
            currentMusicStore.setValue(musicItem);
            this.ee.emit(PlayerEvents.MusicChanged, musicItem);
            this.fetchCurrentLyric();
            this.setCurrentLyric(null);
            // 换歌了，之前的中断计数作废
            this.sourceRecoveryCount = 0;
            // 换歌了，换源的计数与「试过哪些」也要作废
            this.sourceFallbackCount = 0;
            this.triedFallbackItems.clear();
            // 换歌了，上一首「用户拒绝换源」的记录也作废，
            // 下一首歌遇到同样情况仍可以弹窗让用户决定
            clearDeclinedSourceDecisions();

            if (musicItem) {
                setUserPreference("currentMusic", musicItem);
            } else {
                removeUserPreference("currentMusic");
            }
        } else {
            // 相同的歌曲，不需要额外触发事件
            currentMusicStore.setValue(musicItem);
        }
    }

    private setProgress(progress: CurrentTime) {
        progressStore.setValue(progress);
        setUserPreference("currentProgress", progress.currentTime);
        // 锁屏 / 控制中心的进度条靠这个同步
        updateMediaSessionPosition(progress.duration, progress.currentTime, this.speed);
        this.ee.emit(PlayerEvents.ProgressChanged, progress);
    }

    private setCurrentQuality(quality: IMusic.IQualityKey) {
        setUserPreference("currentQuality", quality);
        currentQualityStore.setValue(quality);
    }

    private setCurrentLyric(lyric?: ICurrentLyric) {
        const prev = this.lyric;
        currentLyricStore.setValue(lyric);

        if (lyric?.parser !== prev?.parser) {
            this.ee.emit(PlayerEvents.LyricChanged, lyric?.parser ?? null);
        } else if (lyric?.currentLrc !== prev?.currentLrc) {
            this.ee.emit(PlayerEvents.CurrentLyricChanged, lyric?.currentLrc ?? null);
        }
    }

    private setPlayerState(playerState: PlayerState) {
        playerStateStore.setValue(playerState);
        this.ee.emit(PlayerEvents.StateChanged, playerState);
    }

    // 获取音乐在播放列表中的下标
    private findMusicIndex(musicItem?: IMusic.IMusicItem | null) {
        if (!musicItem) {
            return -1;
        }
        return this.indexMap.indexOf(musicItem);
    }


    private resetProgress() {
        resetProgress();
        removeUserPreference("currentProgress");
    }

    /**
     * 队列里的条目之前换过源：直接换成映射的目标条目。
     *
     * 换源成功时映射就记进了数据库（见 `core/source-map`），
     * 所以下次播到原来那个失效条目时，这里直接把它换成能播的那一个 ——
     * **不用再走一遍「取源 → 探测 → 跨平台搜索」**。
     *
     * 同时把歌单里的同一首也换掉（`replaceInSheets` 会按映射表找），
     * 这样用户在哪个列表里看到的都是能播的版本。
     *
     * @returns 换成的条目；没有映射则 null
     */
    private async applyMappedSource(
        musicItem: IMusic.IMusicItem,
        index: number,
    ): Promise<IMusic.IMusicItem | null> {
        const record = getSourceMap(musicItem);
        if (!record) {
            return null;
        }
        // 目标就是自己 —— 没有可换的
        if (record.toPlatform === musicItem.platform && record.toId === musicItem.id) {
            return null;
        }
        /**
         * 取映射链末端的完整条目。
         *
         * 沿链走到底很重要：映射可能成链
         * （QQ音乐@123 → 网易云@456 → 酷狗@789），
         * 中间层自己失效时，直接用它会又播不出来。
         */
        const target = await resolveSourceChainItem(musicItem);
        if (!target) {
            // 目标条目拿不到（可能是搜索结果直接播的条目）：
            // 拿不到完整信息就不换 —— 让它照常走取源流程，
            // 失败时再走换源救援。
            logger.logInfo("[source-map] 映射目标不可得，跳过", {
                from: getMediaPrimaryKey(musicItem),
                to: `${record.toPlatform}@${record.toId}`,
            });
            return null;
        }

        // 队列里原地替换，保持位置
        const queue = this.musicQueue;
        const newQueue = [...queue];
        const origin = newQueue[index];
        newQueue[index] = {
            ...target,
            [timeStampSymbol]: origin?.[timeStampSymbol] ?? Date.now(),
            [sortIndexSymbol]: origin?.[sortIndexSymbol] ?? 0,
        };
        this.setMusicQueue(newQueue);

        // 歌单里的同一首也换掉（放在后面：写盘不该挡住出声）
        void replaceInSheets(musicItem, target);

        logger.logInfo("[source-map] 用映射的替代条目直接播放", {
            from: getMediaPrimaryKey(musicItem),
            to: getMediaPrimaryKey(target),
        });
        return newQueue[index];
    }

    /**
     * 用实际播出来的音频长度校正歌曲时长：
     * 插件给的时长有的是毫秒、有的是空的、有的干脆是错的，
     * 音频文件本身的长度才是准的。
     */
    private captureRealDuration(duration: number) {
        if (!isFinite(duration) || duration <= 0) {
            return;
        }
        // 进度事件很频繁，时长没变就不重复处理
        if (Math.abs(duration - this.lastMeasuredDuration) < 1) {
            return;
        }
        this.lastMeasuredDuration = duration;
        const musicItem = this.currentMusic;
        if (!musicItem) {
            return;
        }
        correctDurationByMeasured(musicItem, duration).catch(console.error);
        // 实测只有几十秒：多半是试听片段，换完整版接着播
        this.checkPreviewClip(musicItem, duration);
    }

    /**
     * 实测时长明显短于声明时长，说明拿到的是试听片段。
     *
     * 主流平台的条目上写着完整歌曲的时长（4:35），实际给的却是 30 秒试听，
     * 光看声明时长发现不了，得等播出来量了才知道。量到片段就找完整版换掉，
     * 从头接着播。
     */
    private async checkPreviewClip(
        musicItem: IMusic.IMusicItem,
        measuredDuration: number,
    ) {
        // 判据跟 isPreviewItem 一致：既看「绝对秒数」，也看「相对声明的比例」，
        // 后者能捞到 68 秒这类超过一分钟、但明显是长歌截断的片段
        if (!isPreviewItem(musicItem.duration, measuredDuration)) {
            return;
        }
        try {
            // 记下来：下次播这一首，播放前就能判定
            markPreviewClip(musicItem);
            const fullVersion = await findFullVersion(musicItem, measuredDuration);
            if (!fullVersion) {
                return;
            }
            // 检索要几秒，这期间用户可能已经切歌了
            if (!this.isCurrentMusic(musicItem)) {
                return;
            }
            // 先标记再替换：replaceMusic 内部会回到 playIndex，
            // 那时新条目已经进了队列，不先标记会被判定成片段再来一遍
            markAutoReplaced(fullVersion);
            /**
             * 2026-12-19：换完整版同样**不改编名**。
             *
             * 找完整版走的是跨平台搜索，搜到的可能根本是另一首歌
             * （同名歌、翻唱、改编）。候选的同一性已由 `music-full-version`
             * 的同曲校验把关，这里是最后一道保险 ——
             * 落到队列 / 歌单 / 映射里的条目沿用**原曲**的歌名、歌手、专辑。
             */
            const adopted =
                preserveOriginalIdentity(musicItem, fullVersion) ??
                fullVersion;
            await this.replaceMusic(musicItem, adopted, {
                play: true,
                restartFromStart: true,
            });
            // 本地歌单里的同一首也换掉，下次从歌单播不用重新检索
            replaceInSheets(musicItem, adopted);
            // 映射落盘：下次播到这个条目直接用完整版，不再重新检索
            await rememberSourceMap(musicItem, adopted, "preview");
            // 用户改过的歌名 / 歌手 / 专辑跟着迁过去
            await migrateMusicMeta(musicItem, adopted);
            toast.success(i18n.t("playback.full_version_replaced"));
        } catch (e) {
            console.log(e);
        }
    }

    private setTrack(mediaSource: IPlugin.IMediaSourceResult, musicItem: IMusic.IMusicItem, options: ITrackOptions = {
        autoPlay: true,
    }) {
        this.resetProgress();
        this.lastMeasuredDuration = 0;
        this.lastMediaSource = mediaSource;
        this.audioController.setTrackSource(mediaSource, musicItem);

        if (options.seekTo >= 0) {
            this.audioController.seekTo(options.seekTo);
        }

        if (options.autoPlay) {
            this.audioController.play();
        }
    }

    /** 当前播放使用的音源，用于声音识别 */
    public get currentMediaSource() {
        return this.lastMediaSource;
    }

    /** 当前实际播放的地址，用于声音识别 */
    public get currentSourceUrl() {
        return this.audioController.resolvedSourceUrl;
    }


    // 判断某首歌是否是当前播放的歌曲
    public isCurrentMusic(musicItem: IMusic.IMusicItem) {
        return isSameMedia(musicItem, this.currentMusic);
    }

    /**
     * 仅供 CDP 真机验收：触发换源并返回是否成功。
     * 隔离实例里没有可用插件/网络，验收脚本会先注入可控换源结果再调用它，
     * 走的是产品同一套队列替换 + 歌单回写逻辑。
     */
    public async switchToPlayableSourceForTest(
        musicItem?: IMusic.IMusicItem | null,
    ): Promise<boolean> {
        return await this.switchToPlayableSource(musicItem);
    }
}

const trackPlayer = new TrackPlayer();
export default trackPlayer;

/**
 * 换源回写验收诊断桥：仅供 CDP 真机验收（隔离实例）使用。
 *
 * 隔离实例没有可用音源插件，无法产生真实换源；验收脚本先 `seed` 注入可控的
 * 换源结果，再调用 `switch` 走产品同一套「换队列 + 换歌单」逻辑，
 * 最后用 `sheetItems` / `queueItems` 读回核对。
 */
const SOURCE_FALLBACK_BRIDGE = "__elegantMusicSourceFallback";

export interface ISourceFallbackBridge {
    /** 注入可控换源结果（传 null 清除）；只改内存，不走网络 */
    seed(
        result: {
            musicItem: IMusic.IMusicItem;
            quality?: IMusic.IQualityKey;
            mediaSource?: IPlugin.IMediaSourceResult;
            layer?: string;
        } | null,
    ): void;
    /**
     * 对指定歌曲触发换源（走产品同一套逻辑）。
     * 验收里先把它设为当前曲（隔离实例无音源，无法真实取源播放），
     * 再把当前队列设为 [该曲]，从而命中 switchToPlayableSource 的前置判断。
     */
    switch(musicItem: IMusic.IMusicItem): Promise<boolean>;
    /** 读回某歌单里的条目（平台@id 列表） */
    sheetItems(sheetId: string): Promise<string[]>;
    /** 读回某歌单的详情条目（完整对象，供脚本核对歌名/歌手/时长） */
    sheetDetail(sheetId: string): Promise<IMusic.IMusicItem[]>;
    /** 读回当前播放队列（平台@id 列表） */
    queueItems(): Promise<string[]>;
}

export function installSourceFallbackBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[SOURCE_FALLBACK_BRIDGE]) {
        return false;
    }
    const api: ISourceFallbackBridge = {
        seed(result) {
            if (!result) {
                seedFallbackResult(null);
                return;
            }
            seedFallbackResult({
                musicItem: result.musicItem,
                quality: result.quality ?? "standard",
                mediaSource: result.mediaSource ?? {
                    url: "https://example.invalid/verify.mp3",
                },
                layer: (result.layer as never) ?? "cross-platform",
            });
        },
        async switch(musicItem) {
            // 隔离实例没有可用音源，没法走真实播放把它设为当前曲；
            // 这里只补前两步的状态准备（队列 + 当前曲），换源本身走产品逻辑。
            trackPlayer.setMusicQueue([musicItem]);
            currentMusicStore.setValue(musicItem);
            return await trackPlayer.switchToPlayableSourceForTest(musicItem);
        },
        async sheetItems(sheetId) {
            // 延迟 require，避免 track-player 顶层多引入 music-sheet 依赖链
            const { default: MusicSheet } =
                await import("@renderer/core/music-sheet");

            const list =
                MusicSheet.frontend
                    .getAllSheets()
                    ?.find((sheet) => sheet.id === sheetId)?.musicList ?? [];
            return list.map((ref) => getMediaPrimaryKey(ref));
        },
        async sheetDetail(sheetId) {
            const { default: MusicSheet } =
                await import("@renderer/core/music-sheet");
            const detail =
                await MusicSheet.frontend.getSheetItemDetail(sheetId);
            return (detail?.musicList ?? []) as IMusic.IMusicItem[];
        },
        async queueItems() {
            return (trackPlayer.musicQueue ?? []).map((item) =>
                getMediaPrimaryKey(item),
            );
        },
    };
    Object.defineProperty(root, SOURCE_FALLBACK_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
