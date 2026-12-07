/**
 * 可视化使用强度统计的纯逻辑（零依赖）。
 *
 * 目的：回答 G4 的原始问题 —— **「用户是否常用可视化」**。
 * 这是阶段 3 均衡器开工准入的唯一卡点：C1（均衡器与可视化互斥）的代价高低
 * 取决于用户多常用可视化，而这一点无法从单次基线得出，只能靠时间序列。
 *
 * 采集口径（刻意收窄，只回答「常用与否」）：
 * - 记 **会话数**（打开次数）与 **累计使用时长**（毫秒），不记任何内容；
 * - 按 **自然日** 聚合，与 play-stats 的 days 结构一致，便于横向比较；
 * - **不记** 窗口位置 / 尺寸 / 效果名 / 频谱数据 —— 那些与「强度」无关，且会引入隐私面；
 * - 单次会话时长上限钳制，避免「开着窗口忘了关」把统计污染成假高频用户。
 *
 * 纯模块约束：不 import 别名、不依赖 electron / DOM、不读时间源（时间由装配层注入）。
 */

export const VISUALIZATION_USAGE_VERSION = 1;

/** 单次会话时长上限（毫秒）。默认 12 小时 —— 超过多半是「开着忘了关」 */
export const SESSION_MAX_DURATION_MS = 12 * 60 * 60 * 1000;

/** 单次会话的最小时长（毫秒）。低于它算「误触/闪开」，不计入统计 */
export const SESSION_MIN_DURATION_MS = 1000;

/** 保留的最大天数（超出后丢弃最旧的），防止 IDB 无限增长 */
export const MAX_TRACKED_DAYS = 400;

export interface IVisualizationUsageData {
    version: number;
    updatedAt: number;
    /** 自然日 → 当日会话数 */
    days: Record<string, { sessions: number; durationMs: number }>;
    /** 累计会话数 */
    totalSessions: number;
    /** 累计使用时长（毫秒） */
    totalDurationMs: number;
    /** 最近一次使用的起始时间戳（0 = 从未使用） */
    lastUsedAt: number;
}

export interface IVisualizationUsageSession {
    /** 会话起始时间戳（毫秒） */
    startedAt: number;
    /** 会话结束时间戳（毫秒） */
    endedAt: number;
}

export function emptyVisualizationUsage(): IVisualizationUsageData {
    return {
        version: VISUALIZATION_USAGE_VERSION,
        updatedAt: 0,
        days: {},
        totalSessions: 0,
        totalDurationMs: 0,
        lastUsedAt: 0,
    };
}

/** 把时间戳折成自然日键（本地时区 YYYY-MM-DD） */
export function toDayKey(timestamp: number): string {
    const t = Number(timestamp);
    if (!Number.isFinite(t) || t <= 0) {
        return "";
    }
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) {
        return "";
    }
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

/**
 * 会话时长（毫秒）。
 *
 * - 结束早于开始 → 0（时钟回拨 / 脏数据）
 * - 超过上限 → 钳到上限（「开着忘了关」不算作长时间使用）
 * - 非法输入 → 0
 */
export function computeSessionDuration(session: IVisualizationUsageSession): number {
    const s = Number(session?.startedAt);
    const e = Number(session?.endedAt);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s <= 0 || e <= 0) {
        return 0;
    }
    const raw = e - s;
    if (raw <= 0) {
        return 0;
    }
    return Math.min(raw, SESSION_MAX_DURATION_MS);
}

/**
 * 一次会话是否计入统计。
 * 短于 SESSION_MIN_DURATION_MS 的算「误触」，不计入 —— 否则开一次就 +1 会话，
 * 会把「使用强度」灌水。
 */
export function shouldCountSession(durationMs: number): boolean {
    const d = Number(durationMs);
    if (!Number.isFinite(d) || d <= 0) {
        return false;
    }
    if (d < SESSION_MIN_DURATION_MS) {
        return false;
    }
    return d <= SESSION_MAX_DURATION_MS;
}

/**
 * 把一次会话累加进统计数据（纯函数，不改入参）。
 *
 * 脏数据一律忽略：非法时间戳、非正时长、过短会话一律不计入，
 * 但**仍然更新 updatedAt** —— 让调用方知道「这次确实处理过了」。
 */
export function applySession(
    data: IVisualizationUsageData,
    session: IVisualizationUsageSession,
): IVisualizationUsageData {
    const base = data && typeof data === "object" ? data : emptyVisualizationUsage();
    const days = { ...(base.days ?? {}) };
    const duration = computeSessionDuration(session);
    const startedAt = Number(session?.startedAt);

    const next: IVisualizationUsageData = {
        version: VISUALIZATION_USAGE_VERSION,
        updatedAt: Math.max(Number(base.updatedAt) || 0, Number(session?.endedAt) || 0),
        days,
        totalSessions: Number(base.totalSessions) || 0,
        totalDurationMs: Number(base.totalDurationMs) || 0,
        lastUsedAt: Number(base.lastUsedAt) || 0,
    };

    if (!shouldCountSession(duration)) {
        return next;
    }

    const key = toDayKey(startedAt);
    if (!key) {
        return next;
    }

    const prev = days[key] ?? { sessions: 0, durationMs: 0 };
    days[key] = {
        sessions: (Number(prev.sessions) || 0) + 1,
        durationMs: (Number(prev.durationMs) || 0) + duration,
    };
    next.totalSessions += 1;
    next.totalDurationMs += duration;
    next.lastUsedAt = Math.max(next.lastUsedAt, startedAt);

    // 只保留最近 MAX_TRACKED_DAYS 天（按天键字符串排序即可，格式是 YYYY-MM-DD）
    const keys = Object.keys(days).sort();
    if (keys.length > MAX_TRACKED_DAYS) {
        const drop = new Set(keys.slice(0, keys.length - MAX_TRACKED_DAYS));
        for (const k of drop) {
            delete days[k];
        }
    }

    return next;
}

/**
 * 使用强度分档 —— G4 的判据口径。
 *
 * 为什么要分档而不是给个连续值：C1 互斥的决策要的是「常用 / 偶尔 / 几乎不用」
 * 这种粗粒度判断，连续数字会诱导过度解读（听 3 小时和 30 分钟的区别不改变结论）。
 *
 * 阈值依据「总使用时长」而非会话数 —— 一天开 20 次但每次 2 秒，
 * 和一周开一次但每次 1 小时，后者才真的与均衡器互斥冲突。
 */
export type VisualizationUsageLevel = "never" | "rare" | "occasional" | "frequent";

export interface IVisualizationUsageSummary {
    level: VisualizationUsageLevel;
    totalSessions: number;
    totalDurationMs: number;
    totalDurationMinutes: number;
    activeDays: number;
    /** 最近一次使用距今天数（-1 = 从未使用） */
    daysSinceLastUse: number;
}

/** 分档阈值（分钟） */
export const USAGE_RARE_MINUTES = 30;
export const USAGE_OCCASIONAL_MINUTES = 300;

/**
 * 汇总使用强度。
 *
 * @param data 统计数据
 * @param now 当前时间戳（由装配层注入，纯模块不读时间源）
 */
export function summarizeUsage(
    data: IVisualizationUsageData,
    now: number,
): IVisualizationUsageSummary {
    const src = data && typeof data === "object" ? data : emptyVisualizationUsage();
    const totalSessions = Number(src.totalSessions) || 0;
    const totalDurationMs = Number(src.totalDurationMs) || 0;
    const days = src.days ?? {};
    const activeDays = Object.keys(days).filter((k) => {
        const d = days[k];
        return (Number(d?.sessions) || 0) > 0;
    }).length;

    const lastUsedAt = Number(src.lastUsedAt) || 0;
    let daysSinceLastUse = -1;
    if (lastUsedAt > 0) {
        const nowT = Number(now);
        if (Number.isFinite(nowT) && nowT > 0) {
            const diff = nowT - lastUsedAt;
            daysSinceLastUse = diff >= 0 ? Math.floor(diff / 86400000) : 0;
        }
    }

    const totalDurationMinutes = Math.round(totalDurationMs / 60000);
    let level: VisualizationUsageLevel = "never";
    if (totalDurationMs > 0) {
        if (totalDurationMinutes >= USAGE_OCCASIONAL_MINUTES) {
            level = "frequent";
        } else if (totalDurationMinutes >= USAGE_RARE_MINUTES) {
            level = "occasional";
        } else {
            level = "rare";
        }
    }

    return {
        level,
        totalSessions,
        totalDurationMs,
        totalDurationMinutes,
        activeDays,
        daysSinceLastUse,
    };
}

/**
 * 分档的判定说明（供 UI / 报告引用，避免各处自己解释阈值）。
 */
export function describeUsageLevel(level: VisualizationUsageLevel): string {
    switch (level) {
        case "frequent":
            return "常用（累计使用时长 ≥ 5 小时）—— 与均衡器互斥的代价高";
        case "occasional":
            return "偶尔使用（累计 30 分钟 ~ 5 小时）—— 互斥代价可接受";
        case "rare":
            return "几乎不用（累计 < 30 分钟）—— 互斥代价低";
        default:
            return "从未使用";
    }
}

/** UI 趋势条默认展示的近几天。集中定义，避免各处各写各的 14 */
export const DEFAULT_RECENT_DAYS = 14;

export interface IVisualizationUsageDay {
    /** 自然日键（本地时区 YYYY-MM-DD） */
    dayKey: string;
    sessions: number;
    durationMs: number;
    durationMinutes: number;
    /** 0 = 当天没用；1~4 = 窗口内相对强度（按当日时长归一化） */
    intensity: number;
}

/**
 * 近 count 天的逐日使用序列（含今天，按时间升序，最旧在前）。
 *
 * 为什么需要它：累计总时长会被长期使用不断堆高，看不出「最近还常不常用」，
 * 而 G4 要判的恰恰是近期习惯。逐日序列是回答这个问题的最小数据形态。
 *
 * 纯模块约束：不读时间源。now 由装配层注入；now 非法时返回全零序列
 * （而不是偷偷取 Date.now()），保持可重复测试。
 * 日期回推用 new Date(y, m, d - i)，由运行时处理跨月 / 跨年 / 闰年，
 * 不自己加减 86400000（夏令时会错）。
 */
export function recentDailyUsage(
    data: IVisualizationUsageData,
    now: number,
    count: number,
): IVisualizationUsageDay[] {
    const src = data && typeof data === "object" ? data : emptyVisualizationUsage();
    const days = src.days ?? {};
    const n = Number(count);
    const size = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
    const nowT = Number(now);
    const validNow = Number.isFinite(nowT) && nowT > 0 ? nowT : 0;

    const result: IVisualizationUsageDay[] = [];
    if (size === 0) {
        return result;
    }

    // 以「今天 00:00」为锚点回推，保证与 toDayKey 的本地时区口径一致
    const anchor = validNow > 0 ? new Date(validNow) : new Date(0);
    const today = new Date(
        anchor.getFullYear(),
        anchor.getMonth(),
        anchor.getDate(),
    );

    for (let i = size - 1; i >= 0; i--) {
        const d = new Date(
            today.getFullYear(),
            today.getMonth(),
            today.getDate() - i,
        );
        const key = toDayKey(d.getTime());
        const raw = key ? days[key] : undefined;
        const sessions = Math.max(0, Math.floor(Number(raw?.sessions) || 0));
        const durationMs = Math.max(0, Number(raw?.durationMs) || 0);
        result.push({
            dayKey: key,
            sessions,
            durationMs,
            durationMinutes: Math.round(durationMs / 60000),
            intensity: 0,
        });
    }

    // 相对强度：窗口内最大值归一化到 1~4，避免写死绝对阈值导致新用户全是空白
    const maxMs = result.reduce((m, d) => Math.max(m, d.durationMs), 0);
    if (maxMs > 0) {
        for (const d of result) {
            if (d.durationMs > 0) {
                d.intensity = Math.min(4, Math.max(1, Math.ceil((d.durationMs / maxMs) * 4)));
            }
        }
    }

    return result;
}
