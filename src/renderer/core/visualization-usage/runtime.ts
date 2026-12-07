/**
 * 可视化使用强度统计的运行时编排（可注入、零别名依赖）。
 *
 * 只负责「窗口开启 / 关闭事件 → 会话计时 → 调用 pure.ts 聚合 → 写盘」。
 * 真实外设（message-bus / IndexedDB / Store / 定时器）由 index.ts 装配。
 *
 * 关键设计：**会话在关闭时才结算**。
 * 开着可视化窗口期间只记起始时间；窗口关闭时算时长、累加、写盘。
 * 这样「使用时长」不会因为崩溃 / 强杀而永久停留在一个会话里。
 *
 * 不碰音频链路：全程没有任何 audio / AudioContext / captureStream / crossOrigin，
 * 也不读播放器状态 —— 可视化是否「开着」由窗口生命周期决定，与播放无关。
 */

import {
    applySession,
    emptyVisualizationUsage,
    summarizeUsage,
    type IVisualizationUsageData,
    type IVisualizationUsageSummary,
} from "./pure.ts";

export interface IVisualizationUsageRuntimeDeps {
    /** 订阅「可视化窗口已开启」事件 */
    onOpened(cb: (startedAt: number) => void): () => void;
    /** 订阅「可视化窗口已关闭」事件 */
    onClosed(cb: (endedAt: number) => void): () => void;
    /** 读取持久化数据（可能失败 / 为 null） */
    load(): Promise<unknown>;
    /** 写盘；装配层内部 fire-and-forget，这里不等待 */
    persist(data: IVisualizationUsageData): void;
    /** 毫秒时间戳 */
    now(): number;
    /** 数据变化通知（驱动 UI Store / 探针读取） */
    onChange(data: IVisualizationUsageData): void;
}

export interface IVisualizationUsageRuntime {
    start(): Promise<void>;
    stop(): void;
    /** 当前是否有进行中的会话 */
    isTracking(): boolean;
    /** 强制结算当前会话（应用退出 / 测试用） */
    settle(): void;
    getSnapshot(): IVisualizationUsageData;
    getSummary(): IVisualizationUsageSummary;
}

/**
 * 容错解析持久化数据。
 *
 * 存量数据可能是 null / 旧版本 / 结构不对 —— 一律回落到空统计，
 * 绝不因为脏数据让整个埋点挂掉。
 */
export function normalizeUsageData(raw: unknown): IVisualizationUsageData {
    const empty = emptyVisualizationUsage();
    if (!raw || typeof raw !== "object") {
        return empty;
    }
    const src = raw as Partial<IVisualizationUsageData>;
    const days: IVisualizationUsageData["days"] = {};
    const rawDays = src.days;
    if (rawDays && typeof rawDays === "object") {
        for (const key of Object.keys(rawDays)) {
            const d = rawDays[key];
            const sessions = Math.max(0, Math.floor(Number(d?.sessions) || 0));
            const durationMs = Math.max(0, Number(d?.durationMs) || 0);
            if (sessions > 0 || durationMs > 0) {
                days[key] = { sessions, durationMs };
            }
        }
    }
    return {
        version: empty.version,
        updatedAt: Math.max(0, Number(src.updatedAt) || 0),
        days,
        totalSessions: Math.max(0, Math.floor(Number(src.totalSessions) || 0)),
        totalDurationMs: Math.max(0, Number(src.totalDurationMs) || 0),
        lastUsedAt: Math.max(0, Number(src.lastUsedAt) || 0),
    };
}

export function createVisualizationUsageRuntime(
    deps: IVisualizationUsageRuntimeDeps,
): IVisualizationUsageRuntime {
    let data: IVisualizationUsageData = emptyVisualizationUsage();
    /** 进行中的会话起始时间（0 = 无进行中会话） */
    let sessionStartedAt = 0;
    let started = false;
    const disposers: Array<() => void> = [];

    function persistNow() {
        deps.persist(data);
    }

    function settle() {
        if (sessionStartedAt <= 0) {
            return;
        }
        const endedAt = deps.now();
        data = applySession(data, { startedAt: sessionStartedAt, endedAt });
        sessionStartedAt = 0;
        deps.onChange(data);
        persistNow();
    }

    async function start() {
        if (started) {
            return;
        }
        started = true;

        const loaded = await deps.load().catch(() => null);
        data = normalizeUsageData(loaded);
        deps.onChange(data);

        disposers.push(
            deps.onOpened((startedAt) => {
                // 已经在跟踪中 → 重复的「开启」事件，忽略（避免把时长算成两段）
                if (sessionStartedAt > 0) {
                    return;
                }
                const ts = Number(startedAt);
                sessionStartedAt = Number.isFinite(ts) && ts > 0 ? ts : deps.now();
            }),
        );

        disposers.push(
            deps.onClosed((endedAt) => {
                // 没有进行中的会话 → 忽略（关闭事件不该凭空造一段）
                if (sessionStartedAt <= 0) {
                    return;
                }
                const ts = Number(endedAt);
                const end = Number.isFinite(ts) && ts > 0 ? ts : deps.now();
                data = applySession(data, { startedAt: sessionStartedAt, endedAt: end });
                sessionStartedAt = 0;
                deps.onChange(data);
                persistNow();
            }),
        );
    }

    function stop() {
        for (const dispose of disposers.splice(0)) {
            try {
                dispose();
            } catch {
                // 单个退订失败不影响其余
            }
        }
        // 退出前把进行中的会话结算掉，别丢掉这段时间
        settle();
        started = false;
    }

    return {
        start,
        stop,
        isTracking: () => sessionStartedAt > 0,
        settle,
        getSnapshot: () => data,
        getSummary: () => summarizeUsage(data, deps.now()),
    };
}
