/**
 * 播放音乐
 */
import albumImg from "@/assets/imgs/album-cover.jpg";
import getUrlExt from "@/renderer/utils/get-url-ext";
import Hls, { Events as HlsEvents, HlsConfig } from "hls.js";
import { isSameMedia } from "@/common/media-util";
import { PlayerState } from "@/common/constant";
import ControllerBase from "@renderer/core/track-player/controller/controller-base";
import { ErrorReason } from "@renderer/core/track-player/enum";
import { IAudioController } from "@/types/audio-controller";
import { resolveMediaUrl } from "@renderer/utils/media-url";
import {
    buildPrewarmHeaders,
    isPrewarmErrorFatal,
    shouldPrewarm,
} from "./prewarm";
import {
    clearMediaSessionMetadata,
    setMediaSessionMetadata,
    setMediaSessionPlaybackState,
} from "@renderer/core/track-player/media-session";
import {
    canActivateSilentHandoff,
    canCompleteCrossfadeHandoff,
} from "@renderer/core/audio-dsp/crossfade.pure.ts";


class AudioController extends ControllerBase implements IAudioController {
    private audio: HTMLAudioElement;
    private hls: Hls;

    /**
     * 播放中进度多久没推进就认为音源断了（毫秒）。
     * 数据提前耗尽时音频元素不会报错，只是停在原地不动，
     * 只能靠「进度不前进」来判断。
     */
    private static readonly STALL_TIMEOUT = 8000;
    /** 检查间隔 */
    private static readonly STALL_CHECK_INTERVAL = 1000;
    /** 本地文件明显短于标称时长的比例阈值 */
    private static readonly INCOMPLETE_RATIO = 0.9;

    private stallTimer: ReturnType<typeof setInterval> | null = null;

    /**
     * 当前预热请求的取消句柄。
     *
     * 切歌/换源时必须取消旧的预热 —— 否则上一首的预热请求会占着
     * 连接，甚至把 HTTP 缓存写成上一首的内容（URL 不同不会串，
     * 但会白白浪费一条热连接和带宽）。
     */
    private prewarmController: AbortController | null = null;
    /** 预热对应的 URL，用来判断缓存是否还有效 */
    private prewarmUrl: string | null = null;

    /** 上一次进度推进的时间戳 */
    private lastProgressAt = Date.now();
    /** 上一次记录的播放位置 */
    private lastPosition = 0;
    /** 本次播放是否已经上报过中断 */
    private stallReported = false;

    private _playerState: PlayerState = PlayerState.None;
    get playerState() {
        return this._playerState;
    }
    set playerState(value: PlayerState) {
        if (this._playerState !== value) {
            this.onPlayerStateChanged?.(value);
        }
        this._playerState = value;

    }

    public musicItem: IMusic.IMusicItem | null = null;

    /** 实际用于播放的地址，供声音识别复用 */
    public resolvedSourceUrl: string | null = null;

    /**
     * 切源后要跳转到的位置。
     * 刚换地址时音频元数据还没加载好，直接设 currentTime 会被忽略，
     * 这里先记下来，等 loadedmetadata 再跳
     */
    private pendingSeek: number | null = null;

    /**
     * 全局音量（用户偏好里的那个）。
     * audio.volume 是最终值 = 全局音量 × 本地增益，
     * 拆成两个因子，唱卡拉OK 时才好在不污染用户偏好的前提下单独调人声
     */
    private userVolume = 1;

    /** 本地增益：唱卡拉OK 的人声推子，1 表示不调整 */
    private localGain = 1;

    // ---- 阶段 2 crossfade（受控，默认不存在；仅本地 file: 双歌时按命令创建）----

    /** 交叉淡入 / 静默预交接共用的第二元素。非 file: 源下恒为 null */
    private crossfadeAudio: HTMLAudioElement | null = null;
    /**
     * 第二元素的工作模式：
     * - "cross"：crossfade 启用态，淡入淡出（volume 由包络推进）；
     * - "silent"：关闭态「静默预交接」，预加载后 volume=0 待命，ended 时瞬切接管；
     * - null：无第二元素。
     * 两种模式互斥，由 track-player 依 isAudioDspEnabled() 二选一。
     */
    private crossfadeMode: "cross" | "silent" | null = null;
    /** 交叉态标志：onvolumechange 据此跳过写回，避免污染用户音量偏好 */
    private crossfading = false;
    /** 交叉时的基准音量快照（userVolume × localGain），结束时据此精确恢复 */
    private crossfadeBaseVolume = 0;
    /** 交叉总时长，供 updateCrossfade 计算第二元素增益 */
    private crossfadeSeconds = 0;

    /**
     * 交接态（缺陷 2 / 交接静音修复）：
     * 主元素 ended 后次元素是唯一正在出声的源，此时不能立即摘除它，
     * 否则主元素换源 + seek + 起播的 70–190ms 内无人出声。
     * 置 true 后由装配层在「主元素换源并起播到接续位置」时调 completeCrossfadeHandoff。
     */
    private crossfadeHandoffPending = false;
    /** 交接目标：主元素应接续到的位置（秒），交给纯模块判定是否到位 */
    private crossfadeHandoffSeekTarget = 0;
    /** 交接兜底定时器：换源失败时不能让次元素永久出声 */
    private crossfadeHandoffTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * 兜底超时（毫秒）：必须大于装配层的取源预算 MEDIA_SOURCE_FETCH_BUDGET(12000)，
     * 否则慢速取源时兜底会在主元素起播前抢跑，重新制造静音。
     * 正常本地 file: 取源是毫秒级，onplaying 会早得多就完成交接；
     * 这个值只在取源彻底失败、又不走 reset/cancel 的极端路径兜底。
     */
    private static readonly CROSSFADE_HANDOFF_TIMEOUT = 15000;

    get hasSource() {
        return !!this.audio.src;
    }

    /**
     * 暴露音频元素给可视化分析用。
     * 只读——调用方不得改动 src / crossOrigin / volume，
     * 否则会影响播放。
     */
    get mediaElement() {
        return this.audio;
    }

    constructor() {
        super();
        this.audio = new Audio();
        this.audio.preload = "auto";
        this.audio.controls = false;

        /**
         * iOS Safari 的两个硬要求，缺一个就出问题：
         *
         * 1. **媒体元素必须在文档里**。
         *    `new Audio()` 造出来的游离元素不在 DOM 中，iOS 会把它当成
         *    随时可回收的后台资源：切后台 / 锁屏后播放会被掐断，
         *    锁屏与控制中心里也拿不到「Now Playing」条目，
         *    于是用户既看不到曲目信息，也没法从锁屏暂停/停止。
         *    挂到一个隐藏容器里即可，桌面版（Electron）也没有副作用。
         *
         * 2. **必须带 `playsinline`**。
         *    否则 iOS 会把媒体当成视频接管，试图全屏播放。
         */
        this.audio.setAttribute("playsinline", "");
        this.audio.setAttribute("webkit-playsinline", "");
        this.audio.style.display = "none";
        if (typeof document !== "undefined" && document.body) {
            document.body.appendChild(this.audio);
        }

        ////// events
        this.audio.onplaying = () => {
            this.playerState = PlayerState.Playing;
            setMediaSessionPlaybackState("playing");
            // 交接态：主元素换源后真正起播了，尝试收口（摘除次元素、恢复音量）。
            // 若此刻 seek 尚未到位，纯模块会挡住，交给 ontimeupdate 继续判定。
            this.tryCompleteCrossfadeHandoff();
        };

        this.audio.onpause = () => {
            this.playerState = PlayerState.Paused;
            setMediaSessionPlaybackState("paused");
        };

        this.audio.onerror = (event) => {
            this.playerState = PlayerState.Paused;
            setMediaSessionPlaybackState("paused");
            this.onError?.(ErrorReason.EmptyResource, event as any);
        };

        this.audio.ontimeupdate = () => {
            this.onProgressUpdate?.({
                currentTime: this.audio.currentTime,
                duration: this.audio.duration, // 缓冲中是Infinity
            });
            // onplaying 可能早于 seek 到位，这里低频兜底继续判定交接
            this.tryCompleteCrossfadeHandoff();
        };

        /**
         * 时长变了就报一次。
         *
         * HLS 音源的时长要等缓冲得差不多了才从 Infinity 变成真实值，
         * 只靠 ontimeupdate 会错过那一刻 —— 而那一刻正是判断
         * 「拿到的到底是不是 30 秒试听片段」的关键。
         */
        this.audio.ondurationchange = () => {
            this.onProgressUpdate?.({
                currentTime: this.audio.currentTime,
                duration: this.audio.duration,
            });
        };

        // this.audio.onseeking = () => {
        //     this.playerState = PlayerState.Buffering;
        // }
        //
        // this.audio.onseeked = () => {
        //     this.playerState = PlayerState.Playing;
        // }

        this.audio.onended = () => {
            this.playerState = PlayerState.Paused;
            this.onEnded?.();
        };

        // 刚换完音源时元数据才到货，这时候补上之前记下的跳转
        this.audio.onloadedmetadata = () => {
            this.applyPendingSeek();
            this.checkLocalSourceComplete();
            /**
             * 元数据一到货就知道音频的真实长度了。
             * 试听片段的判定靠的就是这个长度 —— 只等 ontimeupdate 的话
             * 要等播放起来才量得到，开播瞬间其实已经量到了。
             */
            this.onProgressUpdate?.({
                currentTime: this.audio.currentTime,
                duration: this.audio.duration,
            });
        };

        this.audio.onvolumechange = () => {
            // 阶段 2 crossfade：交叉期间主元素音量被临时改写做淡出，
            // 这些写入不是用户意图，必须完全跳过写回，否则淡出会把 0 写进音量偏好。
            // 交叉结束 finishCrossfade 会精确恢复到 userVolume × localGain。
            if (this.crossfading) {
                return;
            }
            // 只有当音量被外部改掉时才当成全局音量变化。
            // 我们自己算出来的最终音量会被忽略，免得把混音增益写进用户偏好
            const expected = this.getEffectiveVolume();
            if (Math.abs(this.audio.volume - expected) < 0.001) {
                return;
            }
            this.userVolume = this.audio.volume;
            this.onVolumeChange?.(this.userVolume);
        };

        this.audio.onratechange = () => {
            this.onSpeedChange?.(this.audio.playbackRate);
        };


        // @ts-ignore  isDev
        window.ad = this.audio;

        // 盯着播放进度：数据提前耗尽时音频元素不会报错，只是停在原地
        this.stallTimer = setInterval(
            () => this.checkStall(),
            AudioController.STALL_CHECK_INTERVAL,
        );
    }

    /**
     * 播放中断检测。
     *
     * 音源（网络流或没下全的本地文件）中途断掉时，音频元素不一定报错，
     * 只是进度不再前进、声音也没了。这里用「进度多久没动」来判断，
     * 一旦确认中断就通知上层换源续播。
     */
    private checkStall() {
        const audio = this.audio;
        if (!audio || !this.hasSource || audio.paused || audio.ended) {
            this.lastPosition = audio?.currentTime ?? 0;
            this.lastProgressAt = Date.now();
            this.stallReported = false;
            return;
        }
        if (audio.currentTime > this.lastPosition + 0.01) {
            this.lastPosition = audio.currentTime;
            this.lastProgressAt = Date.now();
            this.stallReported = false;
            return;
        }
        if (this.stallReported) {
            return;
        }
        if (Date.now() - this.lastProgressAt < AudioController.STALL_TIMEOUT) {
            return;
        }
        this.stallReported = true;
        this.onStalled?.();
    }

    /**
     * 本地文件明显短于标称时长 → 文件没下全。
     *
     * 下载中断会留下半截文件（见 webworkers/downloader.ts 的完整性校验），
     * 这种文件播到断点就没声音了。在线音源比标称短是正常的（试听片段），不处理。
     */
    private checkLocalSourceComplete() {
        const declared = Number(this.musicItem?.duration) || 0;
        const actual = this.audio.duration;
        if (!declared || !isFinite(actual) || actual <= 0) {
            return;
        }
        if (actual >= declared * AudioController.INCOMPLETE_RATIO) {
            return;
        }
        if (!this.audio.src.startsWith("file:")) {
            return;
        }
        this.onSourceIncomplete?.(actual, declared);
    }

    private initHls(config?: Partial<HlsConfig>) {
        if (!this.hls) {
            // hls.js 默认只向前缓冲 30 秒。线上吞吐在 61–180 KB/s 之间
            // 剧烈波动，30 秒的余量扛不住一次慢速段，buffer 很容易见底
            // 导致卡顿。提到 60 秒，让抖动有足够空间被吸收。
            // maxMaxBufferLength 保持 600 秒不变（hls 默认），避免内存失控。
            const bufferConfig: Partial<HlsConfig> = {
                maxBufferLength: 60,
                ...config,
            };
            this.hls = new Hls(bufferConfig);
            this.hls.attachMedia(this.audio);
            this.hls.on(HlsEvents.ERROR, (evt, error) => {
                this.onError(ErrorReason.EmptyResource, error);
            });
        }
    }

    private destroyHls() {
        if (this.hls) {
            this.hls.detachMedia();
            this.hls.off(HlsEvents.ERROR);
            this.hls.destroy();
            this.hls = null;
        }
    }

    destroy(): void {
        if (this.stallTimer) {
            clearInterval(this.stallTimer);
            this.stallTimer = null;
        }
        this.destroyHls();
        this.reset();
    }

    pause(): void {
        if (this.hasSource) {
            this.audio.pause();
        }
    }

    play(): void {
        if (this.hasSource) {
            this.audio.play().catch((e) => {
                // 浏览器的自动播放策略：没有用户手势时会被拒绝
                // （iOS Safari 尤其严格）。把这件事告诉上层，
                // 让它能在用户下一次交互时重试。
                if (e?.name === "NotAllowedError") {
                    this.onPlayBlocked?.();
                }
            });
        }
    }

    reset(): void {
        this.playerState = PlayerState.None;
        // 第二元素（cross 淡入 / silent 预加载待命）必须随 reset/destroy 一起清掉：
        // 静默预交接的第二元素可能仍在待命，不清会残留出声或占用元素。
        // cancelCrossfade 内含 handoff 定时器/标志清理与音量恢复，复用之。
        this.cancelCrossfade();
        this.cancelPrewarm();
        this.audio.src = "";
        this.audio.removeAttribute("src");
        // 残留的跳转请求属于上一首歌，留着会被下一首的 loadedmetadata 套用
        this.pendingSeek = null;
        clearMediaSessionMetadata();
        setMediaSessionPlaybackState("none");
        this.resetStallWatch();
    }

    /** 换歌/换源之后重新开始盯进度 */
    private resetStallWatch() {
        this.lastPosition = 0;
        this.lastProgressAt = Date.now();
        this.stallReported = false;
    }

    seekTo(seconds: number): void {
        this.pendingSeek = seconds;
        this.applyPendingSeek();
    }

    /** 元数据就绪后补上之前记下的跳转 */
    private applyPendingSeek() {
        if (this.pendingSeek === null) {
            return;
        }
        if (!this.hasSource || !isFinite(this.pendingSeek)) {
            return;
        }
        const duration = this.audio.duration;
        if (isNaN(duration)) {
            // 元数据还没加载好，等 loadedmetadata
            return;
        }
        this.audio.currentTime = Math.min(this.pendingSeek, duration);
        this.pendingSeek = null;
    }

    setLoop(isLoop: boolean): void {
        this.audio.loop = isLoop;
    }

    setSinkId(deviceId: string): Promise<void> {
        return (this.audio as any).setSinkId(deviceId);
    }

    setSpeed(speed: number): void {
        this.audio.defaultPlaybackRate = speed;
        this.audio.playbackRate = speed;
    }

    prepareTrack(musicItem: IMusic.IMusicItem) {
        this.musicItem = { ...musicItem };
        this.cancelPrewarm();
        this.resetStallWatch();

        // 1. update metadata
        setMediaSessionMetadata(
            musicItem.title,
            musicItem.artist,
            musicItem.album,
            musicItem.artwork ?? albumImg,
        );

        // 2. reset track
        this.playerState = PlayerState.None;
        this.audio.src = "";
        this.audio.removeAttribute("src");
        // 换歌了，上一首遗留的跳转不能带到新歌上
        // （本首歌自己的续播位置由 setTrack 在设好音源后再 seekTo）
        this.pendingSeek = null;
        setMediaSessionPlaybackState("none");
    }

    /**
     * 预热音源：在设置 audio.src 之前，先用 Range 请求取两个字节。
     *
     * 线上实测 TTFB 1.4–2.0 秒，而 DNS+TCP 只要 1–2 ms ——
     * 贵的那一段是「等服务器给第一个字节」。这次预热把等待提前付掉，
     * 随后的正式播放请求复用同一条热连接与 HTTP 缓存，起播更快。
     *
     * 注意：这是**纯优化**，失败必须完全静默 ——
     * 正式请求会走正常路径，预热失败不该让播放出错或弹提示。
     */
    private prewarm(url: string): void {
        this.cancelPrewarm();

        if (!shouldPrewarm(url)) {
            return;
        }

        const controller = new AbortController();
        this.prewarmController = controller;
        this.prewarmUrl = url;

        fetch(url, {
            method: "GET",
            headers: buildPrewarmHeaders(),
            signal: controller.signal,
        })
            .then((res) => {
                // 拿到响应头就够了，body 不用读 —— 取消它以省带宽。
                // 取消自己这次请求不会影响后续的正式播放请求。
                if (res.body) {
                    void res.body.cancel().catch(() => undefined);
                }
            })
            .catch((error) => {
                void isPrewarmErrorFatal(error);
                // AbortError 是切歌时的正常取消，忽略即可
            });
    }

    /** 取消尚未完成的预热请求 */
    private cancelPrewarm(): void {
        if (this.prewarmController) {
            this.prewarmController.abort();
            this.prewarmController = null;
        }
        this.prewarmUrl = null;
    }

    setTrackSource(trackSource: IMusic.IMusicSource, musicItem: IMusic.IMusicItem): void {
        this.musicItem = { ...musicItem };
        this.resetStallWatch();

        // 1. update metadata
        setMediaSessionMetadata(
            musicItem.title,
            musicItem.artist,
            musicItem.album,
            musicItem.artwork ?? albumImg,
        );


        // 2. convert url and headers
        //    改写逻辑与探测（source-fallback）共用同一个函数 ——
        //    探测必须测「播放器真正会用的那个地址」，否则结论不成立
        const { url, headers } = resolveMediaUrl(
            trackSource.url,
            trackSource.headers,
            trackSource.userAgent,
        );

        if (!url) {
            this.onError(ErrorReason.EmptyResource, new Error("url is empty"));
            return;
        }

        // 记录实际使用的地址，供声音识别直接抓取音频
        this.resolvedSourceUrl = url;

        // 3. set real source
        if (getUrlExt(trackSource.url) === ".m3u8") {
            if (Hls.isSupported()) {
                this.initHls();
                this.hls.loadSource(url);
            } else {
                this.onError(ErrorReason.UnsupportedResource);
                return;
            }
        } else if (headers) {
            fetch(url, {
                method: "GET",
                headers: {
                    ...trackSource.headers,
                },
            })
                .then(async (res) => {
                    const blob = await res.blob();
                    if (isSameMedia(this.musicItem, musicItem)) {
                        this.audio.src = URL.createObjectURL(blob);
                    }
                });
        } else {
            // 普通音频是流式的（audio.src 直接指向 URL）。
            // 先预热再设 src —— 预热拿到的热连接与 HTTP 缓存会被
            // 随后的正式请求复用，省掉 1.4–2 秒的 TTFB。
            this.prewarm(url);
            this.audio.src = url;
        }
    }

    setVolume(volume: number): void {
        this.userVolume = Math.min(1, Math.max(0, Number(volume) || 0));
        this.applyEffectiveVolume();
        // 主动上报，避免 volumechange 事件因为音量没变而不触发
        this.onVolumeChange?.(this.userVolume);
    }

    /**
     * 本地增益（唱卡拉OK 的人声推子）。
     * 不写用户偏好，只影响当前这次播放
     */
    setLocalGain(gain: number): void {
        this.localGain = Math.min(1, Math.max(0, Number(gain) || 0));
        this.applyEffectiveVolume();
    }

    /** 全局音量 × 本地增益 */
    private getEffectiveVolume(): number {
        return Math.min(1, Math.max(0, this.userVolume * this.localGain));
    }

    private applyEffectiveVolume(): void {
        const volume = this.getEffectiveVolume();
        if (Math.abs(this.audio.volume - volume) < 0.001) {
            return;
        }
        this.audio.volume = volume;
    }

    // ---- 阶段 2 crossfade 受控实现 ----
    // 硬约束（设计文档 §三）：第二元素绝不设 crossOrigin；不接 Web Audio；
    // 不改 setVolume / setLocalGain 语义；失败一律静默降级为直通。

    /**
     * 启动交叉：创建隐藏第二元素并加载下一首 file:。
     * 顺序很关键：先快照基准音量并置 crossfading=true，再动任何 volume，
     * 这样中途的 volumechange 不会写回用户偏好。
     */
    startCrossfade(nextUrl: string, fadeSeconds: number): boolean {
        // 防御：已有交叉 / 无下一首 URL / 非 file: → 拒绝，调用方走原切歌
        if (this.crossfading || this.crossfadeAudio) {
            return false;
        }
        if (typeof nextUrl !== "string" || !nextUrl.startsWith("file:")) {
            return false;
        }
        const seconds = Number(fadeSeconds);
        if (!Number.isFinite(seconds) || seconds <= 0) {
            return false;
        }
        try {
            const el = new Audio();
            el.preload = "auto";
            el.controls = false;
            el.setAttribute("playsinline", "");
            el.style.display = "none";
            // F6：绝不设 crossOrigin
            this.crossfadeBaseVolume = this.getEffectiveVolume();
            this.crossfading = true;
            this.crossfadeMode = "cross";
            this.crossfadeSeconds = seconds;
            el.volume = 0;
            el.src = nextUrl;
            this.crossfadeAudio = el;
            if (typeof document !== "undefined" && document.body) {
                document.body.appendChild(el);
            }
            void el.play().catch(() => {
                // 自动播放被拒 / 源加载失败：静默取消，交回主元素原路径
                this.cancelCrossfade();
            });
            // 第二元素自身出错也不能污染主播放链路
            el.onerror = () => this.cancelCrossfade();
            return true;
        } catch {
            this.cancelCrossfade();
            return false;
        }
    }

    /**
     * 关闭态「静默预交接」第一步：提前把下一首 file: 加载到 canplay 待命。
     *
     * 与 startCrossfade 的本质区别：第二元素 **volume=0 且不 play()**——
     * 只预加载，绝不提前出声，保证关闭态在 ended 前的听感逐字等于现状（D4）。
     * 真正出声发生在 activateSilentHandoff()（主元素 ended 那一刻）。
     *
     * 失败一律静默降级：返回 false，调用方走原换源路径（退回到预加载前的空档，
     * 不会更差）。不设 crossOrigin、不接 Web Audio、不碰音量模型（红线 4）。
     */
    startSilentPreload(nextUrl: string): boolean {
        // 防御：已有任意第二元素（cross 或 silent）/ 非 file: → 拒绝
        if (this.crossfadeAudio || this.crossfading) {
            return false;
        }
        if (typeof nextUrl !== "string" || !nextUrl.startsWith("file:")) {
            return false;
        }
        try {
            const el = new Audio();
            el.preload = "auto";
            el.controls = false;
            el.setAttribute("playsinline", "");
            el.style.display = "none";
            // F6：绝不设 crossOrigin
            el.volume = 0;
            el.src = nextUrl;
            this.crossfadeAudio = el;
            this.crossfadeMode = "silent";
            if (typeof document !== "undefined" && document.body) {
                document.body.appendChild(el);
            }
            // 只预加载，不 play()。addEventListener 而非 onxxx，避免覆盖
            // 后续 activate 时用的回调；加载失败静默清理交回主路径。
            el.addEventListener("error", () => {
                if (this.crossfadeMode === "silent") {
                    this.cancelCrossfade();
                }
            });
            // 未 play() 的元素不会自动进入加载流程（Chromium 对纯待命媒体
            // 不会仅凭 preload=auto 就去读数据），必须显式 load() 才会走
            // loadstart → loadedmetadata → canplay；否则 readyState 恒为 0，
            // ended 时就绪判定必然不过，预加载完全失效。
            el.load();
            return true;
        } catch {
            this.cancelCrossfade();
            return false;
        }
    }

    /**
     * 关闭态「静默预交接」第二步：主元素 ended 时瞬间接管。
     *
     * 第二元素已预加载到 canplay，此刻 play() <1ms 出声（播的是下一首第 0 秒）。
     * 音量设为基准值（满音量），主元素保持静音走原换源流程；等主元素起播到
     * 第二元素已播位置后，由 completeCrossfadeHandoff 原子收口（复用交接态）。
     *
     * 返回第二元素是否已就绪并可出声；false 表示预加载没赶上，调用方走原路径。
     */
    activateSilentHandoff(): boolean {
        const el = this.crossfadeAudio;
        // 就绪判定下沉纯模块：silent 模式 + 元素存在 + readyState>=3 + 非 error。
        // readyState < HAVE_FUTURE_DATA(3) 时 play() 会引入更长缓冲空档，不如不接管。
        const ready = canActivateSilentHandoff({
            silentMode: this.crossfadeMode === "silent",
            hasSecondary: !!el,
            readyState: el?.readyState ?? 0,
            networkState: el?.networkState ?? 0,
        });
        if (!ready) {
            this.cancelCrossfade();
            return false;
        }
        this.crossfadeBaseVolume = this.getEffectiveVolume();
        this.crossfading = true;
        // 交接目标 = 第二元素已播位置（通常是 0，因为没提前 play）；
        // 主元素 seek 到这里，避免下一首开头重播。
        const played = Number(el.currentTime);
        const seekOffset = Number.isFinite(played) && played > 0 ? played : 0;
        this.crossfadeHandoffPending = true;
        this.crossfadeHandoffSeekTarget = seekOffset;
        this.clearCrossfadeHandoffTimer();
        // 主元素此刻仍是上一首 ended 态；静音它，避免换源起播时与第二元素叠音。
        // crossfading=true 已让 onvolumechange 跳过写回，不污染偏好。
        this.audio.volume = 0;
        el.volume = this.crossfadeBaseVolume;
        void el.play().catch(() => {
            // 自动播放被拒：放弃接管，交回主元素并恢复其音量
            this.cancelCrossfade();
        });
        this.crossfadeHandoffTimer = setTimeout(() => {
            this.completeCrossfadeHandoff();
        }, AudioController.CROSSFADE_HANDOFF_TIMEOUT);
        return true;
    }

    /** 第二元素是否处于静默预加载模式（供装配层避免重复触发） */
    get hasSilentPreload(): boolean {
        return this.crossfadeMode === "silent" && !!this.crossfadeAudio;
    }

    /**
     * 用归一化系数推进两路音量。controller 只做「基准 × 系数」，
     * 包络公式（含 3 位小数）由纯模块 decideCrossfadeGains 定义。
     * 仅 "cross" 模式有效——"silent" 模式第二元素音量由 activate 一次性设定。
     */
    updateCrossfade(primaryFactor: number, secondaryFactor: number): void {
        if (!this.crossfading || !this.crossfadeAudio || this.crossfadeMode !== "cross") {
            return;
        }
        const clamp = (n: number) => Math.min(1, Math.max(0, Number(n) || 0));
        // 主元素淡出、第二元素淡入，基准都是交叉前的 userVolume × localGain
        const nextPrimary =
            Math.round(this.crossfadeBaseVolume * clamp(primaryFactor) * 1000) / 1000;
        const nextSecondary =
            Math.round(this.crossfadeBaseVolume * clamp(secondaryFactor) * 1000) / 1000;
        // 高频推进（rAF ~16ms）下相邻两帧常常算出同一个 3 位小数值；
        // 值没变就别写，省掉无意义的 volumechange 事件与偏好写回抑制判断。
        if (this.audio.volume !== nextPrimary) {
            this.audio.volume = nextPrimary;
        }
        if (this.crossfadeAudio.volume !== nextSecondary) {
            this.crossfadeAudio.volume = nextSecondary;
        }
    }

    /**
     * 交叉到达主元素 ended：进入交接态，但**不立即摘除次元素**。
     *
     * 缺陷 2（交接 70–190ms 静音）的修复：此刻次元素是唯一正在出声的源
     * （它被淡入到满音量、正播着下一首的前几秒）。若按旧逻辑立即摘除，
     * 主元素换源 + seek + 起播的几十到上百毫秒内无人出声，形成数字静音。
     * 现在保留次元素继续出声，等主元素换源并真正起播到接续位置后，
     * 再由 completeCrossfadeHandoff 原子切换。
     *
     * seekOffset 由装配层计算（第二元素实际播放进度），本方法不碰进度。
     */
    finishCrossfade(seekOffset: number): void {
        // 非交叉态（防御）：退化为原来的即时清理，行为与修复前一致
        if (!this.crossfading || !this.crossfadeAudio) {
            this.disposeCrossfadeAudio();
            this.audio.volume = this.crossfadeBaseVolume;
            this.crossfading = false;
            this.crossfadeMode = null;
            this.crossfadeSeconds = 0;
            this.clearCrossfadeHandoff();
            return;
        }
        // 进入交接态：次元素继续出声，主元素保持淡出末态（不恢复音量）。
        // crossfading 保持 true，期间所有 volume 写入都被 onvolumechange 抑制，
        // 不污染用户偏好。
        this.crossfadeHandoffPending = true;
        this.crossfadeHandoffSeekTarget = Math.max(0, Number(seekOffset) || 0);
        this.clearCrossfadeHandoffTimer();
        // 兜底：换源失败 / 起播事件迟迟不来时不能让次元素永久出声，
        // 超时后强制收口（宁可留一段静音，也不让音乐卡在次元素上）。
        this.crossfadeHandoffTimer = setTimeout(() => {
            this.completeCrossfadeHandoff();
        }, AudioController.CROSSFADE_HANDOFF_TIMEOUT);
    }

    /**
     * 交接态下由主元素的 onplaying / ontimeupdate 驱动判定。
     * 四个条件（交接态 + 已换源 + 已起播 + 位置到接续点）由纯模块裁决，
     * 避免把时间判定散落在事件回调里。
     */
    private tryCompleteCrossfadeHandoff(): void {
        if (!this.crossfadeHandoffPending) {
            return;
        }
        const ready = canCompleteCrossfadeHandoff({
            handoffPending: this.crossfadeHandoffPending,
            hasNewSource: this.hasSource,
            isPlaying: this.playerState === PlayerState.Playing && !this.audio.paused,
            currentTime: this.audio.currentTime,
            seekTarget: this.crossfadeHandoffSeekTarget,
        });
        if (ready) {
            this.completeCrossfadeHandoff();
        }
    }

    /** 真正完成交接：此刻主元素已在正确位置出声，摘除次元素无静音风险 */
    completeCrossfadeHandoff(): void {
        if (!this.crossfadeHandoffPending) {
            return;
        }
        this.clearCrossfadeHandoff();
        this.disposeCrossfadeAudio();
        // 精确恢复基准值，不用 getEffectiveVolume()——期间用户偏好可能被改，
        // 但设计文档要求「交叉期结束逐字恢复到交叉开始时的音量」。
        this.audio.volume = this.crossfadeBaseVolume;
        this.crossfading = false;
        this.crossfadeMode = null;
        this.crossfadeSeconds = 0;
    }

    /** 清交接态与兜底定时器（不动元素/音量，由调用方决定后续） */
    private clearCrossfadeHandoff(): void {
        this.crossfadeHandoffPending = false;
        this.crossfadeHandoffSeekTarget = 0;
        this.clearCrossfadeHandoffTimer();
    }

    private clearCrossfadeHandoffTimer(): void {
        if (this.crossfadeHandoffTimer !== null) {
            clearTimeout(this.crossfadeHandoffTimer);
            this.crossfadeHandoffTimer = null;
        }
    }

    /** 取消交叉：静默清理，恢复主元素音量，不弹任何提示 */
    cancelCrossfade(): void {
        this.clearCrossfadeHandoff();
        if (!this.crossfading && !this.crossfadeAudio) {
            this.crossfadeMode = null;
            return;
        }
        this.disposeCrossfadeAudio();
        // 静默预交接可能还没设 crossfading（预加载待命阶段），此时基准音量
        // 尚未快照，用 getEffectiveVolume() 恢复，避免把 0 写进主元素。
        const restore = this.crossfadeMode === "silent" && !this.crossfading
            ? this.getEffectiveVolume()
            : this.crossfadeBaseVolume;
        this.audio.volume = restore;
        this.crossfading = false;
        this.crossfadeMode = null;
        this.crossfadeSeconds = 0;
    }

    /** 停掉、摘除、清空第二元素，并撤销其事件回调 */
    private disposeCrossfadeAudio(): void {
        if (!this.crossfadeAudio) {
            return;
        }
        const el = this.crossfadeAudio;
        el.onerror = null;
        el.pause();
        el.removeAttribute("src");
        el.src = "";
        el.load();
        if (el.parentNode) {
            el.parentNode.removeChild(el);
        }
        this.crossfadeAudio = null;
    }

    /** 供装配层只读查询交叉态，避免重复启动 */
    get isCrossfading(): boolean {
        return this.crossfading;
    }

    /**
     * 第二元素已实际播出的秒数（只读）。
     *
     * 接续位置要用这个值，而不是「下一首标称时长 - 交叉时长」：
     * 本地音乐项没有 duration 字段（parseLocalMusicItem 不写它），
     * 按标称时长推算会得到 0，导致主元素从头重播下一首前几秒。
     * 第二元素的实际播放进度是唯一可靠来源。
     */
    get crossfadeSecondaryPosition(): number {
        if (!this.crossfadeAudio) {
            return 0;
        }
        const t = Number(this.crossfadeAudio.currentTime);
        return Number.isFinite(t) && t > 0 ? t : 0;
    }
}

export default AudioController;
