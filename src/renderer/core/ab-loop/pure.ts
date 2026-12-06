/**
 * AB 片段循环的纯逻辑（零依赖，可被 node:test 直接加载）。
 *
 * 只做状态机、区间钳制、跳回判定，不碰播放器 / DOM / 时间源。
 * 口径见 docs/superpowers/specs/2026-12-06-ab-loop-design.md。
 */

/** 进度到达 B 点前的检测容差（秒），吸收 ProgressChanged 的事件间隔 */
export const AB_LOOP_TOLERANCE = 0.15;

/** 跳回 A 后的冷却（毫秒），防止 seek 后残留帧造成连续 seek */
export const AB_LOOP_COOLDOWN_MS = 400;

/** A、B 最小间隔（秒），过短的区间不启用 */
export const AB_LOOP_MIN_SPAN = 0.5;

/** B 点距歌曲结尾至少留出的余量（秒），避免先触发 onEnded 自动切歌 */
export const AB_LOOP_END_MARGIN = 1;

export type AbLoopPhase = "off" | "armedA" | "looping";

export interface IAbLoopState {
    phase: AbLoopPhase;
    /** A 点（秒） */
    a: number;
    /** B 点（秒） */
    b: number;
    /** 上次跳回 A 的时间戳（毫秒）；0 表示从未跳过 */
    lastLoopAt: number;
}

export interface IAbLoopRange {
    a: number;
    b: number;
}

export function emptyAbLoopState(): IAbLoopState {
    return { phase: "off", a: 0, b: 0, lastLoopAt: 0 };
}

/**
 * 把时间点钳制到 [0, duration - END_MARGIN]。
 * duration 非法时只保证非负，不设上界（不抛错、不返回 NaN）。
 */
export function clampPoint(raw: number, duration: number): number {
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
        return 0;
    }
    const upper =
    Number.isFinite(duration) && duration > AB_LOOP_END_MARGIN
        ? duration - AB_LOOP_END_MARGIN
        : Number.POSITIVE_INFINITY;
    return Math.min(value, upper);
}

/** 校验并归一化区间；A>=B 或间隔过短返回 null */
export function normalizeRange(
    a: number,
    b: number,
    duration: number,
): IAbLoopRange | null {
    const lo = clampPoint(a, duration);
    const hi = clampPoint(b, duration);
    if (hi - lo < AB_LOOP_MIN_SPAN) {
        return null;
    }
    return { a: lo, b: hi };
}

/**
 * 按钮循环切换：off → armedA → looping → off。
 * armedA 时若区间无效（A>=B / 过短），把这次点击当作新的 A 点，
 * 停留在 armedA，让用户再点一次即可设 B。
 */
export function advancePhase(
    state: IAbLoopState,
    currentTime: number,
    duration: number,
): IAbLoopState {
    if (state.phase === "off") {
        return {
            phase: "armedA",
            a: clampPoint(currentTime, duration),
            b: 0,
            lastLoopAt: 0,
        };
    }
    if (state.phase === "armedA") {
        const b = clampPoint(currentTime, duration);
        const range = normalizeRange(state.a, b, duration);
        if (!range) {
            return { phase: "armedA", a: b, b: 0, lastLoopAt: 0 };
        }
        return {
            phase: "looping",
            a: range.a,
            b: range.b,
            lastLoopAt: 0,
        };
    }
    return emptyAbLoopState();
}

/**
 * 是否该跳回 A：仅 looping 态、不在冷却期、且进度已到 B（含容差）。
 * currentTime 非法时安全返回 false。
 */
export function shouldSeekBack(
    state: IAbLoopState,
    currentTime: number,
    now: number,
): boolean {
    if (state.phase !== "looping") {
        return false;
    }
    if (
        state.lastLoopAt > 0 &&
        now - state.lastLoopAt < AB_LOOP_COOLDOWN_MS
    ) {
        return false;
    }
    const t = Number(currentTime);
    return Number.isFinite(t) && t >= state.b - AB_LOOP_TOLERANCE;
}

/** 跳回 A 后由装配层调用，记录时间戳以启用冷却 */
export function markLooped(state: IAbLoopState, now: number): IAbLoopState {
    return { ...state, lastLoopAt: now };
}

/** UI 展示用：固定一位小数，跨语言通用 */
export function formatPoint(seconds: number): string {
    const n = Number(seconds);
    return (Number.isFinite(n) && n >= 0 ? n : 0).toFixed(1);
}
