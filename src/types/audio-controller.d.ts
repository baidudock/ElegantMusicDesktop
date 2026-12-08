import { PlayerState } from "@/common/constant";
import { CurrentTime, ErrorReason } from "@renderer/core/track-player/enum";

export interface IAudioController {
    // 是否有音源
    hasSource: boolean;

    /**
     * 实际播放的 audio 元素（只读）。
     * 可视化分析用；调用方不得改动 src / crossOrigin / volume。
     */
    mediaElement: HTMLAudioElement;

    playerState: PlayerState;

    musicItem: IMusic.IMusicItem | null;

    // 实际用于播放的地址
    resolvedSourceUrl: string | null;

    // 准备音乐信息
    prepareTrack?(musicItem: IMusic.IMusicItem): void;

    // 设置音源
    setTrackSource(trackSource: IMusic.IMusicSource, musicItem: IMusic.IMusicItem): void;

    // 暂停
    pause(): void;

    // 播放
    play(): void;

    // 设置音量
    setVolume(volume: number): void;

    // 设置本地增益（唱卡拉OK 的人声推子，不写用户偏好）
    setLocalGain?(gain: number): void;

    // ---- 阶段 2 crossfade（受控，仅本地 file: 双歌；关闭态永不调用）----

    /**
     * 启动交叉淡化：创建隐藏的第二 <audio>（不设 crossOrigin），
     * src 指向下一首 file:，音量从 0 开始。返回是否成功创建。
     * 失败（元素被占用 / 浏览器不支持）必须返回 false，调用方走原切歌路径。
     */
    startCrossfade?(nextUrl: string, fadeSeconds: number): boolean;

    /**
     * 推进两路音量包络：controller 只做「基准音量 × 归一化系数」，
     * 包络公式由纯模块 decideCrossfadeGains 定义，避免两处重复。
     */
    updateCrossfade?(primaryFactor: number, secondaryFactor: number): void;

    /**
     * 交叉完成：停掉并清空第二元素，主元素音量精确恢复 userVolume × localGain，
     * 清除交叉抑制标志。返回主元素接续播放的 seek 位置（秒）。
     */
    /**
     * 交叉到达 ended：进入交接态，保留次元素继续出声以填补换源空档。
     * 真正摘除由 completeCrossfadeHandoff 在主元素起播后完成。
     */
    finishCrossfade?(seekOffset: number): void;

    /** 交接就绪（主元素已换源并起播到接续位置）：摘除次元素、恢复音量 */
    completeCrossfadeHandoff?(): void;

    /** 交叉被取消（换源失败 / 下一首非本地）：静默清理，恢复主元素音量，不弹提示 */
    cancelCrossfade?(): void;

    // ---- 关闭态「静默预交接」（受控，仅本地 file: 双歌；crossfade 启用态永不调用）----

    /**
     * 提前把下一首 file: 加载到 canplay 待命：第二元素 volume=0 且不 play()，
     * 绝不提前出声（关闭态听感逐字等于现状）。返回是否成功创建待命元素。
     * 失败一律静默降级为原换源路径。
     */
    startSilentPreload?(nextUrl: string): boolean;

    /**
     * 主元素 ended 时瞬间接管：第二元素已 canplay，此刻 play() + 满音量出声，
     * 主元素静音走原换源，起播后由 completeCrossfadeHandoff 原子收口。
     * 返回是否成功接管（false 表示预加载没赶上，退回原路径）。
     */
    activateSilentHandoff?(): boolean;

    /** 是否有静默预交接的待命元素（只读，供装配层避免重复触发） */
    readonly hasSilentPreload?: boolean;

    /** 是否有第二元素在工作（cross 淡入 或 silent 交接中，只读） */
    readonly isCrossfading?: boolean;

    /**
     * 第二元素已实际播出的秒数（只读）。
     * 接续位置以它为准 —— 下一首的标称时长可能不存在（本地音乐项没有 duration）。
     */
    readonly crossfadeSecondaryPosition?: number;

    // 跳转
    seekTo(seconds: number): void;

    // 设置循环
    setLoop(isLoop: boolean): void;

    // 设置播放速度
    setSpeed(speed: number): void;

    // 设置输出设备id
    setSinkId(deviceId: string): Promise<void>;

    // 清空当前播放的歌曲
    reset(): void;

    // 销毁audio实例
    destroy(): void;

    onPlayerStateChanged?: (playerState: PlayerState) => void;
    // 进度更新
    onProgressUpdate?: (progress: CurrentTime) => void;
    // 出错
    onError?: (type: ErrorReason, error?: any) => void;
    // 播放中断：进度长时间不推进，音源大概率已经断了
    onStalled?: () => void;
    // 本地音源不完整：实际时长明显短于标称时长
    onSourceIncomplete?: (actualDuration: number, declaredDuration: number) => void;
    // 播放结束
    onEnded?: () => void;
    // 音量改变
    onVolumeChange?: (volume: number) => void;
    // 速度改变
    onSpeedChange?: (speed: number) => void;
    /**
     * 播放被浏览器策略拦下（没有用户手势）。
     * 上层可以在用户下一次交互时重试。
     */
    onPlayBlocked?: () => void;

}

