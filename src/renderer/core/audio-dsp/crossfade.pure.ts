/**
 * 阶段 2 crossfade 的纯逻辑（零依赖）。
 *
 * 只做「能否交叉 / 何时进入窗口 / 增益包络 / 接续位置」的判定与复算，
 * 不碰 DOM、不碰音频元素、不订阅事件、不读时间源 —— 所有外部事实由装配层注入。
 *
 * 口径见 docs/superpowers/specs/2026-12-06-crossfade-stage2-design.md §五定稿：
 * - 仅本地 file: 双歌交叉；可视化开 / 非 file: / 下一首非本地 → 整段直通；
 * - 主元素淡出 + 第二元素淡入，两路 volume 线性交错，固定 3 秒；
 * - 交叉结束才走原切歌（MusicChanged 时序不变，四旁路零改动）。
 *
 * 接续 seek：第二元素淡入期间播的是下一首前 N 秒，主元素换源后必须跳到
 * 同一位置，否则下一首前 N 秒会重播一遍。decideSeekOffset 把该位置作为
 * 可测契约锁死；时长不足以跳过时退回首帧，宁可极短静音也不重复。
 */
import { clampGain, type IGainEnvelope } from "./pure.ts";

/** 固定交叉时长（秒）。D2 无新配置键，不暴露给用户 */
export const CROSSFADE_SECONDS = 3;

/**
 * 允许进入交叉窗口的最小标称时长（秒）。
 * 低于该值的歌在 3 秒窗口内可能还没准备好第二元素就结束了，
 * 与其冒半交叉的风险，不如整段直通。
 */
export const CROSSFADE_MIN_DURATION = 8;

/** 直通原因的稳定短码；不含音源 URL */
export type CrossfadeGateReason =
    | "feature-disabled"
    | "non-desktop"
    | "visualization-active"
    | "primary-not-local"
    | "next-not-local"
    | "next-url-missing"
    | "duration-unknown"
    | "track-too-short"
    | "allowed";

/** 白名单判定的只读输入，全部由装配层注入 */
export interface ICrossfadeGateInput {
    /** audioDsp.enabled（默认 false） */
    featureEnabled: boolean;
    /** D4：仅桌面主窗口 */
    desktopOnly: boolean;
    /** 可视化窗口是否活跃；活跃则直通（C1 互斥） */
    visualizationActive: boolean;
    /** 当前音源是否本地 file:（从公开元数据注入，不读元素属性） */
    primaryLocalFile: boolean;
    /** 下一首是否已知为本地 file: 音源 */
    nextLocalFile: boolean;
    /** 下一首的 file: URL 是否已预取就绪 */
    nextUrlReady: boolean;
    /** 当前曲目标称时长（秒） */
    duration: number;
}

export interface ICrossfadeGate {
    allowed: boolean;
    reason: CrossfadeGateReason;
}

/**
 * 白名单准入。顺序即优先级，任一不满足立即直通。
 * 阶段 2 只放行「本地 file: 双歌 + 可视化关 + 桌面 + 已预取下一首」。
 */
export function canStartCrossfade(input: ICrossfadeGateInput): ICrossfadeGate {
    if (input.featureEnabled !== true) {
        return { allowed: false, reason: "feature-disabled" };
    }
    if (input.desktopOnly !== true) {
        return { allowed: false, reason: "non-desktop" };
    }
    if (input.visualizationActive === true) {
        return { allowed: false, reason: "visualization-active" };
    }
    if (input.primaryLocalFile !== true) {
        return { allowed: false, reason: "primary-not-local" };
    }
    if (input.nextLocalFile !== true) {
        return { allowed: false, reason: "next-not-local" };
    }
    if (input.nextUrlReady !== true) {
        // 注意：本 reason 必须在 nextLocalFile 判定之后。
        // 两者是独立事实（是否已下载完整 / 异步预取是否返回），
        // 若装配层把它们绑定成同值，命中的是 next-not-local，
        // 预取分支将永不触发，交叉也永远不会开始。
        return { allowed: false, reason: "next-url-missing" };
    }
    const duration = Number(input.duration);
    if (!Number.isFinite(duration) || duration <= 0) {
        return { allowed: false, reason: "duration-unknown" };
    }
    if (duration < CROSSFADE_MIN_DURATION) {
        return { allowed: false, reason: "track-too-short" };
    }
    return { allowed: true, reason: "allowed" };
}

/**
 * 是否进入交叉窗口：剩余时间已不超过 fadeSeconds，且尚未播完。
 * 剩余时间用「标称时长 - 当前进度」计算，避免依赖 HTMLAudioElement.duration
 * 在流式音源里暂时为 Infinity 的情况（本地 file: 元数据完整，无此问题）。
 */
export function isInFadeWindow(
    currentTime: number,
    duration: number,
    fadeSeconds: number,
): boolean {
    const t = Number(currentTime);
    const d = Number(duration);
    const f = Number(fadeSeconds);
    if (!Number.isFinite(t) || t < 0 || !Number.isFinite(d) || d <= 0) {
        return false;
    }
    if (!Number.isFinite(f) || f <= 0) {
        return false;
    }
    const remaining = d - t;
    return remaining > 0 && remaining <= f;
}

/**
 * 交叉窗口内已过的归一化进度 [0, 1]。
 * 刚进入窗口（剩余 f 秒）时为 0，播到终点（剩余 0 秒）时为 1；
 * 尚未进入窗口（剩余 > f）钳到 0，越界（剩余 < 0）钳到 1。
 * 非法输入钳到 0，避免除零 / NaN。
 */
export function getFadeProgress(
    currentTime: number,
    duration: number,
    fadeSeconds: number,
): number {
    const t = Number(currentTime);
    const d = Number(duration);
    const f = Number(fadeSeconds);
    if (!Number.isFinite(t) || !Number.isFinite(d) || !Number.isFinite(f) || f <= 0) {
        return 0;
    }
    return clampGain(1 - (d - t) / f);
}

/**
 * 两路增益包络：主元素 base*(1-p) 淡出，第二元素 base*p 淡入，
 * base = userVolume × localGain（F1 模型）。小数保留 3 位，避免浮点噪声
 * 触发 volumechange 的误判。
 */
export function decideCrossfadeGains(
    userVolume: number,
    localGain: number,
    fadeProgress: number,
): IGainEnvelope {
    const base = clampGain(userVolume) * clampGain(localGain);
    const p = clampGain(fadeProgress);
    return {
        primary: Math.round(base * (1 - p) * 1000) / 1000,
        secondary: Math.round(base * p * 1000) / 1000,
    };
}

/**
 * 包络相邻两次推进之间允许的最大增益步进（归一化，0–1）。
 *
 * 「音量台阶感」不是公式问题，是**推进频率**问题（PITFALLS B19）：
 * 3 秒线性淡入淡出下，
 *   - `requestAnimationFrame`（~16ms）→ 步进 ≈ 0.0053，人耳听不出台阶；
 *   - `HTMLMediaElement.ontimeupdate`（实测 250–268ms）→ 步进 ≈ 0.088，
 *     3 秒窗口只剩约 12 级台阶，每级保持 90–260ms，明显可闻。
 * 取 0.02（相当于 60ms 采样间隔）作分界：留足 rAF 抖动余量，
 * 又能把 `ontimeupdate` 的稀疏推进明确判为不合格。
 *
 * 这个常量把「包络必须高频推进」从口头约定变成可断言的契约。
 */
export const CROSSFADE_MAX_ENVELOPE_STEP = 0.02;

/**
 * 给定相邻两次包络推进的时间间隔（毫秒），返回两路归一化增益的最大步进。
 * 纯复算：不读时间源、不订阅事件，间隔由调用方注入。
 */
export function crossfadeEnvelopeStep(
    intervalMs: number,
    fadeSeconds: number = CROSSFADE_SECONDS,
): number {
    const ms = Number(intervalMs);
    const f = Number(fadeSeconds);
    if (!Number.isFinite(ms) || ms < 0 || !Number.isFinite(f) || f <= 0) {
        return 0;
    }
    return clampGain(ms / 1000 / f);
}

/**
 * 交叉窗口内某时刻的**连续**包络求值：把
 * 「实时播放位置 → 归一化进度 → 两路增益」合成一步，供装配层高频循环调用。
 *
 * 时间仍由调用方注入，pure 不读时钟、不订阅事件；返回的是归一化系数
 * （base = 1），controller 再乘自己的 `userVolume × localGain`。
 */
export function decideCrossfadeGainsAt(
    currentTime: number,
    duration: number,
    fadeSeconds: number = CROSSFADE_SECONDS,
): IGainEnvelope {
    return decideCrossfadeGains(
        1,
        1,
        getFadeProgress(currentTime, duration, fadeSeconds),
    );
}

/**
 * 交叉结束后主元素接续播放的起始位置（秒）。
 * 第二元素已播完 fadeSeconds，主元素必须从同一位置接上，否则下一首开头重复。
 * 下一首时长不足以跳过时退回首帧 0 —— 宁可听感上有极短落差，也不重播内容。
 */
export function decideSeekOffset(fadeSeconds: number, nextDuration: number): number {
    const f = Number(fadeSeconds);
    const d = Number(nextDuration);
    if (!Number.isFinite(f) || f <= 0 || !Number.isFinite(d) || d <= 0) {
        return 0;
    }
    // 至少留 0.5 秒可播，避免 seek 到末尾立刻 ended
    if (d <= f + 0.5) {
        return 0;
    }
    return f;
}

/**
 * 接续位置的最终判定（以第二元素**实际播放进度**为准）。
 *
 * 为什么不用 decideSeekOffset 的标称时长推算：
 * 本地音乐项（parseLocalMusicItem）根本不写 duration 字段，
 * 标称时长恒为 undefined → decideSeekOffset 退回首帧 0 →
 * 主元素从头重播下一首前几秒，交叉淡化的听感优势被完全抵消。
 * 第二元素的 currentTime 是唯一可靠来源：它确实把那段内容播出去了。
 *
 * 边界：
 * - 进度非法 / 为 0 → 退回首帧（宁可极短静音，也不重复内容）
 * - 进度超过下一首实际时长 → 交给上层按标称时长做上限裁剪
 */
export function decideContinuationOffset(secondaryPosition: number): number {
    const p = Number(secondaryPosition);
    if (!Number.isFinite(p) || p <= 0) {
        return 0;
    }
    // 保留 3 位小数，与音量包络同一精度口径
    return Math.round(p * 1000) / 1000;
}

/**
 * 交接（handoff）判定：交叉结束时次元素是唯一正在出声的源，
 * 必须等主元素换源 + seek 到位并真正起播后，才能摘除次元素，
 * 否则两次切歌之间会出现 70–190ms 数字静音（缺陷 2）。
 *
 * 判定所需的外部事实全部由装配层注入（audio 元素的 currentTime / paused 等），
 * 本模块只读这些事实做判定，不碰 DOM / 音频元素 / 时间源。
 */
export interface ICrossfadeHandoffInput {
    /** 是否处于交接态（主元素已 ended，次元素仍在出声） */
    handoffPending: boolean;
    /** 主元素是否已有新音源（换源完成） */
    hasNewSource: boolean;
    /** 主元素是否已真正开始播放（onplaying 已到） */
    isPlaying: boolean;
    /** 主元素当前播放位置（秒） */
    currentTime: number;
    /** 主元素应接续到的位置（秒） */
    seekTarget: number;
}

/** 接续位置的对齐容差（秒）：允许 currentTime 略早于 seekTarget */
export const CROSSFADE_HANDOFF_TOLERANCE = 0.08;

/**
 * 是否可以完成交接、摘除次元素。
 *
 * 四个条件必须同时成立：
 * 1. 处于交接态；
 * 2. 主元素已换上新音源；
 * 3. 主元素已真正起播（不是 ended / paused 状态）；
 * 4. 播放位置已到达接续目标（容差内）—— 否则会听到上一首的残留开头。
 *
 * 任一不满足时保持次元素继续出声，宁可多播几十毫秒，也不留静音。
 */
export function canCompleteCrossfadeHandoff(input: ICrossfadeHandoffInput): boolean {
    if (!input.handoffPending) {
        return false;
    }
    if (!input.hasNewSource || !input.isPlaying) {
        return false;
    }
    const t = Number(input.currentTime);
    const target = Number(input.seekTarget);
    if (!Number.isFinite(t) || !Number.isFinite(target)) {
        return false;
    }
    return t >= target - CROSSFADE_HANDOFF_TOLERANCE;
}

/**
 * 关闭态「静默预交接」是否可以在主元素 ended 时瞬间接管。
 *
 * 条件（任一不满足就退回原换源路径，不会更差）：
 * 1. 处于静默预加载模式且有第二元素；
 * 2. 第二元素已缓冲到 HAVE_FUTURE_DATA（readyState >= 3）——否则 play() 会
 *    引入更长的缓冲空档，不如不接管；
 * 3. 第二元素未处于 error 态。
 *
 * 只依赖注入的只读事实，不碰 DOM / 时间源。
 */
export interface ISilentHandoffInput {
    /** 是否处于静默预加载模式 */
    silentMode: boolean;
    /** 第二元素是否存在 */
    hasSecondary: boolean;
    /** 第二元素 readyState（HTMLMediaElement 语义：3=HAVE_FUTURE_DATA） */
    readyState: number;
    /** 第二元素 networkState（HTMLMediaElement 语义：3=NETWORK_NO_SOURCE 表示失败） */
    networkState: number;
}

export function canActivateSilentHandoff(input: ISilentHandoffInput): boolean {
    if (input.silentMode !== true || input.hasSecondary !== true) {
        return false;
    }
    const rs = Number(input.readyState);
    if (!Number.isFinite(rs) || rs < 3) {
        return false;
    }
    const ns = Number(input.networkState);
    if (Number.isFinite(ns) && ns === 3) {
        return false;
    }
    return true;
}

/** dev 日志短码；prod 不记音源信息 */
export function formatCrossfadeGate(gate: ICrossfadeGate): string {
    return `[crossfade] ${gate.allowed ? "allow" : "passthrough"} (${gate.reason})`;
}
