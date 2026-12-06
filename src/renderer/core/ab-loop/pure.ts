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

/** 精确微调的细步长（秒） */
export const AB_LOOP_FINE_STEP = 0.1;

/** 精确微调的粗步长（秒） */
export const AB_LOOP_COARSE_STEP = 1;

/** 微调面板按钮的步进（秒），按 UI 顺序排列 */
export const AB_LOOP_NUDGE_STEPS = [
    -AB_LOOP_COARSE_STEP,
    -AB_LOOP_FINE_STEP,
    AB_LOOP_FINE_STEP,
    AB_LOOP_COARSE_STEP,
] as const;

export type AbLoopPhase = "off" | "armedA" | "looping";

/** 精确微调可操作的点 */
export type AbLoopPointKey = "a" | "b";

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

/** 时间点的合法上界；duration 非法时不设上界 */
function pointUpper(duration: number): number {
    return Number.isFinite(duration) && duration > AB_LOOP_END_MARGIN
        ? duration - AB_LOOP_END_MARGIN
        : Number.POSITIVE_INFINITY;
}

/** 三位小数取整，消除 0.1 步长累加的浮点误差 */
function round3(value: number): number {
    return Math.round(value * 1000) / 1000;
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
    return Math.min(value, pointUpper(duration));
}

/**
 * 解析用户输入的精确时间点（秒）。
 * 支持 "83.4" / "1:23.4" / "0:01:23.4" / "83.4s"，空 / 非法 / 负数返回 null。
 */
export function parsePointInput(raw: unknown): number | null {
    if (typeof raw !== "string") {
        return null;
    }
    let text = raw.trim();
    if (!text) {
        return null;
    }
    text = text.replace(/s$/i, "").trim();
    if (!text) {
        return null;
    }
    const parts = text.split(":").map((part) => part.trim());
    if (
        parts.length > 3 ||
        parts.some((part) => part === "" || !/^\d+(\.\d+)?$/.test(part))
    ) {
        return null;
    }
    let seconds = 0;
    for (const part of parts) {
        const n = Number(part);
        if (!Number.isFinite(n)) {
            return null;
        }
        seconds = seconds * 60 + n;
    }
    if (!Number.isFinite(seconds) || seconds < 0) {
        return null;
    }
    return round3(seconds);
}

/**
 * 精确设定 A 或 B 点（来自输入框 / 「取当前进度」）。
 * - off：设 A 进入 armedA；设 B 无效（还没有 A 点）。
 * - armedA：设 A 更新；设 B 校验区间，合法则进入 looping。
 * - looping：调整单点并钳制到「刚好合法」，不因一次微调丢掉循环态。
 * 任何改动都重置 lastLoopAt，避免旧冷却挡住新区间第一次跳回。
 */
export function setPoint(
    state: IAbLoopState,
    which: AbLoopPointKey,
    seconds: number,
    duration: number,
): IAbLoopState {
    const value = clampPoint(seconds, duration);

    if (state.phase === "off") {
        if (which === "b") {
            return state;
        }
        return { phase: "armedA", a: value, b: 0, lastLoopAt: 0 };
    }

    if (state.phase === "armedA") {
        if (which === "a") {
            return { phase: "armedA", a: value, b: 0, lastLoopAt: 0 };
        }
        const range = normalizeRange(state.a, value, duration);
        if (!range) {
            return { phase: "armedA", a: state.a, b: 0, lastLoopAt: 0 };
        }
        return { phase: "looping", a: range.a, b: range.b, lastLoopAt: 0 };
    }

    // looping：微调钳制到刚好合法，避免一次点击把状态打回 armedA
    let a = state.a;
    let b = state.b;
    if (which === "a") {
        a = Math.max(0, Math.min(value, round3(b - AB_LOOP_MIN_SPAN)));
    } else {
        b = Math.min(
            pointUpper(duration),
            Math.max(value, round3(a + AB_LOOP_MIN_SPAN)),
        );
    }
    const range = normalizeRange(a, b, duration);
    if (!range) {
        return { phase: "armedA", a: state.a, b: 0, lastLoopAt: 0 };
    }
    return { phase: "looping", a: range.a, b: range.b, lastLoopAt: 0 };
}

/** 在现有值上按步长微调；off 无点可调，armedA 无 B 可调 */
export function nudgePoint(
    state: IAbLoopState,
    which: AbLoopPointKey,
    delta: number,
    duration: number,
): IAbLoopState {
    if (state.phase === "off") {
        return state;
    }
    if (which === "b" && state.phase === "armedA") {
        return state;
    }
    const step = Number(delta);
    if (!Number.isFinite(step)) {
        return state;
    }
    const base = which === "a" ? state.a : state.b;
    return setPoint(state, which, round3(base + step), duration);
}

/** 区间长度（秒）；非 looping 态返回 0 */
export function rangeSpan(state: IAbLoopState): number {
    if (state.phase !== "looping") {
        return 0;
    }
    const span = round3(state.b - state.a);
    return Number.isFinite(span) && span > 0 ? span : 0;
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

/** UI 展示用：固定一位小数，跨语言通用（tooltip 用） */
export function formatPoint(seconds: number): string {
    const n = Number(seconds);
    return (Number.isFinite(n) && n >= 0 ? n : 0).toFixed(1);
}

/** 微调面板用：可指定小数位（默认 2 位），非法 / 负数按 0 处理 */
export function formatPointPrecise(seconds: number, digits: number = 2): string {
    const n = Number(seconds);
    const d = Number.isFinite(digits)
        ? Math.min(3, Math.max(0, Math.floor(digits)))
        : 2;
    return (Number.isFinite(n) && n >= 0 ? n : 0).toFixed(d);
}
