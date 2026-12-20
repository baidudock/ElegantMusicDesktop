import { mapToLogBins } from "./analysis/log-bins.ts";
import { BeatDetector } from "./analysis/beat-detector.ts";
import { isSameOriginMedia } from "./analysis/media-origin.ts";

/**
 * 分析器状态。
 *
 * 必须区分「暂时没有数据」和「这个音源没法分析」——两者在用户眼里完全不同：
 * 前者等一下就好，后者该给提示。
 */
export type IAnalyzerState = "idle" | "ok" | "unsupported";

/**
 * 频域 bin 数（对数分布后）。
 *
 * 不要调大：40Hz–16kHz 在 fftSize=4096 / 48kHz 下只对应约 1360 个输入 bin，
 * 输出 bin 超过这个量级，低频区就会出现大量重复值（多个输出 bin 映射到
 * 同一个输入 bin），柱状图会糊成一整块。
 */
const FREQUENCY_BIN_COUNT = 256;
/** 时域采样点数 */
const WAVEFORM_SAMPLE_COUNT = 256;
/** 用于节拍检测的低频 bin 数 */
const LOW_FREQUENCY_BIN_COUNT = 8;

/**
 * 浏览器 API 的依赖注入点。
 *
 * 采集链路依赖 AudioContext / captureStream 这些只在浏览器里有的 API，
 * 直接测不了；把它们抽成可注入的环境，单测就能塞假的进去。
 * 生产环境用 defaultAudioEnvironment。
 */
export interface IAudioEnvironment {
    now(): number;
    createAudioContext(): AudioContext;
    createMediaStreamSource(
        context: AudioContext,
        stream: MediaStream,
    ): MediaStreamAudioSourceNode;
    createMediaElementSource(
        context: AudioContext,
        element: HTMLMediaElement,
    ): MediaElementAudioSourceNode;
    createAnalyser(context: AudioContext): AnalyserNode;
    /** 页面自身的 origin（如 https://xxx.onrender.com） */
    pageOrigin(): string;
    /** 相对地址的解析基准（通常是 document.baseURI） */
    baseUrl(): string;
}

export const defaultAudioEnvironment: IAudioEnvironment = {
    now: () => Date.now(),
    createAudioContext: () => new AudioContext(),
    createMediaStreamSource: (context, stream) =>
        context.createMediaStreamSource(stream),
    createMediaElementSource: (context, element) =>
        context.createMediaElementSource(element),
    createAnalyser: (context) => context.createAnalyser(),
    pageOrigin: () =>
        typeof window !== "undefined" ? window.location.origin : "null",
    baseUrl: () =>
        typeof document !== "undefined"
            ? document.baseURI
            : "http://localhost/",
};

/**
 * 音频分析器：把播放中的音频变成一帧一帧的分析数据。
 *
 * 采集策略按 A → B 顺序尝试，**都以「不产生静音」为硬约束**：
 *
 * - **A（首选）** `captureStream()` → MediaStreamSource → AnalyserNode。
 *   完全不介入主播放器的音频链路：跨域不静音、现有音量模型零影响、
 *   分析用的 AudioContext 不接 destination。
 * - **B（回退）** 只在元素是 `blob:` 或**与页面同源**时才用
 *   `createMediaElementSource()`。跨域走这条路会让**整个播放器静音**，
 *   所以非同源直接判定不可用。
 *   （iOS Safari 不支持 `captureStream()`，策略 B 是它唯一的路；
 *   网页版的音源走同源代理 `/api/proxy?url=...`，正好满足同源条件。）
 * - 两者都不成 → 进入"无数据"状态，`available = false`，
 *   由界面明确告知用户「此音源无法可视化」，而不是静默冻结。
 */
export class AudioAnalyzer {
    private readonly env: IAudioEnvironment;
    private readonly beatDetector = new BeatDetector();

    /** 全局复用一个，不随换歌重建（重建要 50~100ms 且会多出上下文） */
    private context: AudioContext | null = null;
    private analyser: AnalyserNode | null = null;
    private sourceNode: MediaStreamAudioSourceNode | null = null;
    /**
     * 元素源节点（策略 B）。
     *
     * createMediaElementSource 对同一元素**只能调用一次**，且调用后元素的音频
     * 只能经由它到达扬声器——所以它必须活到元素生命周期结束，解绑时绝不能断开
     * （断了播放器就永久静音）。
     */
    private mediaElementSource: MediaElementAudioSourceNode | null = null;
    /** mediaElementSource 是为哪个元素创建的 */
    private mediaElementSourceOwner: HTMLMediaElement | null = null;

    private element: HTMLMediaElement | null = null;
    private state: IAnalyzerState = "idle";

    /**
     * 策略 B 还没接上的元素。
     *
     * 出现这种情况只有一个原因：AudioContext 当时是 suspended
     * （浏览器自动播放策略），不能贸然接管元素音频——接了会静音。
     * context 恢复之后由 readFrame() 补接。
     */
    private pendingElementSource: HTMLMediaElement | null = null;

    /** 等待 AudioContext 恢复时的重试次数上限 */
    private static readonly MAX_CONTEXT_RETRY = 5;
    /** 当前这一轮 attach 已经重试过几次 */
    private contextRetry = 0;

    /** 复用的缓冲区，避免每帧分配 */
    private readonly frequencyBuffer = new Uint8Array(2048);
    private readonly timeDomainBuffer = new Uint8Array(4096);

    /**
     * readFrame 返回给调用方的帧缓冲（复用，避免每帧分配）。
     *
     * 可视化窗口以 rAF（约 60fps）经 IPC 拉帧，原先每帧 new 两个
     * Uint8Array，即约 120 次/秒的分配压力；改为实例级复用后归零。
     *
     * 复用的安全性已逐一核实（2026-12-17）：
     * - 桌面可视化窗口：帧经 messageBus postMessage 结构化克隆，消费方
     *   拿到的是拷贝（renderer-visualization/pages/index.tsx 的
     *   frameRef 也是整帧替换，不跨帧持有）；
     * - 网页版：frameProvider 同步回调，唯一订阅方 VisualizationOverlay
     *   只同步更新 ref，不做异步保留；
     * - 各效果对跨帧状态（previousSpectrum 等）均已 `new Uint8Array(...)`
     *   拷贝后再存（fireworks.ts / harmonicRings.ts），无裸引用跨帧。
     *
     * 约束：正常路径 frequency.set(mapped) / 抽稀循环都会完整覆盖缓冲；
     * **早退与异常路径必须先 fill(0)**，否则上一首歌的残数据会漏进
     * 「暂时没数据」的静默帧（测试 analyzer.test.ts 断言静默帧全零）。
     */
    private readonly frameFrequency = new Uint8Array(FREQUENCY_BIN_COUNT);
    private readonly frameWaveform = new Uint8Array(WAVEFORM_SAMPLE_COUNT);

    constructor(env: IAudioEnvironment = defaultAudioEnvironment) {
        this.env = env;
    }

    get isAvailable(): boolean {
        return this.state === "ok";
    }

    /** 当前状态：idle（暂时没数据）/ ok（正在分析）/ unsupported（此音源无法分析） */
    get status(): IAnalyzerState {
        return this.state;
    }

    /**
     * 绑定音频元素。重复调用会先解绑上一个。
     *
     * 时机由调用方把握：应当在元素**开始出声**（playing 事件）或
     * **换源**（src 变化）时调用——此刻元素上才有资源。
     */
    attach(mediaElement: HTMLMediaElement): void {
        this.detach();

        this.element = mediaElement;
        this.contextRetry = 0;

        // ── 策略 A：captureStream ──
        try {
            // captureStream 在 TS 5.0 的 lib.dom 里还没有声明
            const captureStream = (
                mediaElement as HTMLMediaElement & {
                    captureStream?: () => MediaStream;
                }
            ).captureStream;
            const stream =
                typeof captureStream === "function"
                    ? captureStream.call(mediaElement)
                    : null;
            if (stream && stream.getAudioTracks().length > 0) {
                const ctx = this.ensureContext();
                const source = this.env.createMediaStreamSource(ctx, stream);
                const analyser = this.env.createAnalyser(ctx);
                analyser.fftSize = 4096;
                analyser.smoothingTimeConstant = 0.75;
                source.connect(analyser);
                // 分析用的 context **不接 destination**：只做分析，绝不影响出声
                this.sourceNode = source;
                this.analyser = analyser;
                this.state = "ok";
                this.beatDetector.reset();
                return;
            }
        } catch {
            // 跨域：SecurityError「Cannot capture from element with cross-origin data」
            // 走下面的回退判定
        }

        // ── 策略 B：blob 或同源 ──
        if (this.tryElementSource(mediaElement)) {
            return;
        }
        if (this.pendingElementSource) {
            // AudioContext 还没跑起来，等它恢复后再补接（不是「无法可视化」）
            this.state = "idle";
            return;
        }

        this.state = "unsupported";
    }

    /**
     * 策略 B：用 `createMediaElementSource()` 接管元素音频。
     *
     * 只在「确定同源」时才能用——这个 API 一旦调用，元素的音频就只能
     * 经由它到达扬声器，跨域会让整个播放器静音。
     *
     * iOS Safari 还有一个坑：AudioContext 处于 suspended 时，
     * 接上 destination 的元素源节点不会出声（等于静音）。
     * 所以必须等 context 真的 running 了才能接管，
     * 否则先记下来，等 context 恢复后再补。
     *
     * @returns 是否已经接管成功
     */
    private tryElementSource(mediaElement: HTMLMediaElement): boolean {
        const src = mediaElement.currentSrc || mediaElement.src || "";
        if (
            !isSameOriginMedia(
                src,
                this.env.baseUrl(),
                this.env.pageOrigin(),
            )
        ) {
            return false;
        }

        const ctx = this.ensureContext();

        // context 没跑起来就先不接管：接管了反而会让播放器静音
        if (ctx.state !== "running") {
            this.pendingElementSource = mediaElement;
            this.scheduleContextRetry(mediaElement);
            return false;
        }

        try {
            let source: MediaElementAudioSourceNode;
            if (
                this.mediaElementSource &&
                this.mediaElementSourceOwner === mediaElement
            ) {
                // 复用：createMediaElementSource 对同一元素只能调一次，
                // 第二次会抛 InvalidStateError
                source = this.mediaElementSource;
            } else {
                source = this.env.createMediaElementSource(
                    ctx,
                    mediaElement,
                );
                this.mediaElementSource = source;
                this.mediaElementSourceOwner = mediaElement;
                // 必须接回 destination，否则播放器会静音
                source.connect(ctx.destination);
            }
            const analyser = this.env.createAnalyser(ctx);
            analyser.fftSize = 4096;
            analyser.smoothingTimeConstant = 0.75;
            source.connect(analyser);
            this.analyser = analyser;
            this.pendingElementSource = null;
            this.state = "ok";
            this.beatDetector.reset();
            return true;
        } catch {
            // 落到不可用状态
            return false;
        }
    }

    /**
     * 试着把 AudioContext 恢复过来，恢复好了就补接策略 B。
     *
     * 浏览器要求 AudioContext 处于 running 才会产出数据，
     * 而没有用户激活时 `resume()` 可能一直挂着——所以重试次数有上限，
     * 剩下的交给 readFrame() 每帧兜底。
     */
    private scheduleContextRetry(mediaElement: HTMLMediaElement) {
        if (this.contextRetry >= AudioAnalyzer.MAX_CONTEXT_RETRY) {
            return;
        }
        this.contextRetry++;
        const ctx = this.context;
        if (!ctx) {
            return;
        }
        void Promise.resolve(ctx.resume?.()).then(
            () => {
                if (this.element === mediaElement) {
                    this.tryElementSource(mediaElement);
                }
            },
            () => {
                // 恢复失败（还没有用户激活）：等下一次 attach 或读帧时再试
            },
        );
    }

    /**
     * 解绑当前元素（不关闭 AudioContext——上下文是复用的）。
     *
     * **不会断开 mediaElementSource**：它连着 destination，断开等于让播放器
     * 永久静音（元素的音频只能经由它到达扬声器）。这里只断开 captureStream
     * 的源节点与分析分支。
     */
    detach(): void {
        try {
            this.sourceNode?.disconnect();
        } catch {
            // 已经断开
        }
        try {
            this.analyser?.disconnect();
        } catch {
            // 已经断开
        }
        this.sourceNode = null;
        this.analyser = null;
        this.element = null;
        this.pendingElementSource = null;
        // idle 不是 unsupported：换歌期间只是暂时没有数据，不该提示用户
        this.state = "idle";
        this.beatDetector.reset();
    }

    /**
     * 恢复分析用的 AudioContext。
     *
     * 浏览器的自动播放策略要求 AudioContext 处于 running 才会产出数据，
     * 而新建的 context 在没有用户激活时是 suspended 的 —— 表现就是
     * 「可视化没反应」（level 恒为 0）。
     *
     * iOS Safari 更严格：**只有在用户手势里创建的 AudioContext**
     * 才可能直接进入 running。所以这里在上下文还不存在时就把它建出来，
     * 让调用方（网页版的首次手势解锁）能在手势里完成创建 + 恢复。
     *
     * 桌面版（Electron）没有这个限制，这里调用是安全的空操作。
     */
    public resume(): void {
        const ctx = this.ensureContext();
        void ctx.resume?.();
    }

    /**
     * 读一帧分析数据。
     *
     * 任何一步失败都只降级（返回静默帧），不抛错、不中断播放。
     */
    readFrame(): IVisualization.IAudioFrame {
        const frequency = this.frameFrequency;
        const waveform = this.frameWaveform;

        // context 被浏览器策略挂起时，每帧试一次恢复。
        // 用户一旦在页面上点过东西（sticky activation），
        // 恢复就会成功，分析随即出数据。
        if (this.context?.state === "suspended") {
            this.resume();
        }

        // 策略 B 之前因为 context 是 suspended 而没能接管元素音频，
        // 现在 context 跑起来了就补上。
        if (this.pendingElementSource && this.context?.state === "running") {
            this.tryElementSource(this.pendingElementSource);
        }

        if (!this.isAvailable || !this.analyser || !this.element) {
            // 复用缓冲必须清零：上一首的残数据不能漏进「暂时没数据」的帧
            frequency.fill(0);
            waveform.fill(0);
            return {
                frequency,
                waveform,
                level: 0,
                beat: 0,
                bpm: 0,
                playing: false,
                available: false,
                state: this.state,
            };
        }

        try {
            const analyser = this.analyser;
            const rawLength = Math.min(
                this.frequencyBuffer.length,
                analyser.frequencyBinCount,
            );
            const raw = this.frequencyBuffer.subarray(0, rawLength);
            analyser.getByteFrequencyData(raw);

            const mapped = mapToLogBins(
                raw,
                FREQUENCY_BIN_COUNT,
                {
                    sampleRate: this.context?.sampleRate ?? 48000,
                    fftSize: analyser.fftSize,
                },
            );
            frequency.set(mapped);

            // 时域：抽稀到 256 点
            const timeLength = Math.min(
                this.timeDomainBuffer.length,
                analyser.fftSize,
            );
            const timeDomain = this.timeDomainBuffer.subarray(0, timeLength);
            analyser.getByteTimeDomainData(timeDomain);
            const step = Math.max(1, Math.floor(timeLength / WAVEFORM_SAMPLE_COUNT));
            for (let i = 0; i < WAVEFORM_SAMPLE_COUNT; i++) {
                const index = Math.min(timeLength - 1, i * step);
                waveform[i] = timeDomain[index];
            }

            // level 用**时域 RMS**。
            //
            // 不能用频域均值：getByteFrequencyData 把 -100..-30dB 映射到 0..255，
            // 真实音乐里绝大部分 bin 是 0，均值被稀释到 0.02~0.06——
            // 而效果（粒子发射率、流体注入、电池充电）都按 0..1 设计，
            // 用频域均值会让它们几乎不动。
            let sumSquares = 0;
            for (let i = 0; i < timeLength; i++) {
                const value = (timeDomain[i] - 128) / 128;
                sumSquares += value * value;
            }
            const level =
                timeLength > 0 ? Math.sqrt(sumSquares / timeLength) : 0;

            // 低频能量喂节拍检测
            let lowSum = 0;
            const lowCount = Math.min(LOW_FREQUENCY_BIN_COUNT, raw.length);
            for (let i = 0; i < lowCount; i++) {
                lowSum += raw[i];
            }
            const lowEnergy = lowCount > 0 ? lowSum / lowCount / 255 : 0;
            const beatResult = this.beatDetector.push(lowEnergy, this.env.now());

            return {
                frequency,
                waveform,
                level,
                beat: beatResult.beat,
                bpm: beatResult.bpm,
                playing: !this.element.paused,
                available: true,
                state: this.state,
            };
        } catch {
            // 异常路径同样清零，保证静默帧语义不变
            frequency.fill(0);
            waveform.fill(0);
            return {
                frequency,
                waveform,
                level: 0,
                beat: 0,
                bpm: 0,
                playing: false,
                available: false,
                state: "idle",
            };
        }
    }

    private ensureContext(): AudioContext {
        if (!this.context) {
            this.context = this.env.createAudioContext();
        }
        // 新建的 AudioContext 可能停在 suspended，此时 AnalyserNode 不产出数据
        // （level 恒为 0，看起来就是"可视化没反应"）
        void this.context.resume?.();
        return this.context;
    }
}

/** 单例 */
export const audioAnalyzer = new AudioAnalyzer();
