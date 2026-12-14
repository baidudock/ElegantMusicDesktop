/**
 * 播放统计的运行时编排（可注入、零别名依赖）。
 *
 * 只负责「订阅归一化后的播放器事件 → 累计有效播放秒数 → 切歌结算 →
 * 调用 pure.ts 聚合 → 通知 UI / 触发持久化」。
 * 真实外设（trackPlayer / IndexedDB / Store / 定时器）由 index.ts 装配。
 *
 * 不碰音频链路：全程没有任何 audio / AudioContext / captureStream / crossOrigin。
 */

import {
    emptyStats,
    mergePlay,
    normalizeStats,
    pruneDays,
    shouldCountPlay,
    validDelta,
    type IPlayStatsData,
} from "./pure.ts";

/** 播放器事件在装配层归一化后的形状（避免 runtime 依赖项目类型） */
export interface IRawTrack {
    platform?: unknown;
    id?: unknown;
    title?: unknown;
    artist?: unknown;
    duration?: unknown;
}

export interface IPlayStatsRuntimeDeps {
    onMusicChanged(cb: (raw: IRawTrack | null) => void): () => void;
    onStateChanged(cb: (playing: boolean) => void): () => void;
    onProgress(
        cb: (currentTime: number, duration: number) => void,
    ): () => void;
    /** 读取持久化数据（可能失败 / 为 null） */
    load(): Promise<unknown>;
    /** 写盘；装配层内部 fire-and-forget，这里不等待 */
    persist(data: IPlayStatsData): void;
    /** 毫秒时间戳 */
    now(): number;
    /** 数据变化通知（驱动 UI Store） */
    onChange(data: IPlayStatsData): void;
    /** 定时 flush（装配层用 setInterval，返回清理函数） */
    scheduleFlush(cb: () => void): () => void;
    /** 页面隐藏时 flush（装配层用 visibilitychange，返回清理函数） */
    onVisibilityHidden(cb: () => void): () => void;
}

export interface IPlayStatsRuntime {
    start(): Promise<void>;
    stop(): void;
    /** 结算当前歌曲（切歌时自动调用；测试 / 手动触发也可用） */
    settle(): void;
    /** 把内存累计写盘（定时 / 页面隐藏时调用） */
    flush(): void;
    /** 清空全部统计并持久化 */
    clear(): void;
    /**
     * 矫正后整体替换统计：先结算当前累计，避免丢失正在播放的秒数，
     * 再用新数据覆盖内存与持久化。不重置正在播放的曲目基准。
     */
    replace(next: IPlayStatsData): void;
    getSnapshot(): IPlayStatsData;
}

export function createPlayStatsRuntime(
    deps: IPlayStatsRuntimeDeps,
): IPlayStatsRuntime {
    let data: IPlayStatsData = emptyStats();
    let currentRaw: IRawTrack | null = null;
    let lastDuration = 0;
    /** 自上次结算以来、尚未写盘的有效秒数 */
    let sessionSeconds = 0;
    /** 本首歌累计的总有效秒数（跨 flush 不清零，切歌才清零） */
    let trackSessionSeconds = 0;
    /** 本首歌是否已计过一次播放，防止分段 flush 反复 +1 */
    let countedForCurrent = false;
    /** 上一帧进度，用于过滤 seek / 跳回 / 切歌归零 */
    let lastProgress: number | null = null;
    let playing = false;
    let dirty = false;
    let started = false;
    const disposers: Array<() => void> = [];

    function persistNow() {
        if (!dirty) {
            return;
        }
        dirty = false;
        deps.persist(data);
    }

    function settle() {
        if (!currentRaw || sessionSeconds <= 0) {
            sessionSeconds = 0;
            return;
        }
        const nowTs = deps.now();
        const track = { ...currentRaw, duration: lastDuration };
        // 计数判定用「本首歌总秒数」而非「本次增量」，否则分段 flush 后
        // 每段都不达标会漏计；countedForCurrent 保证一首歌最多 +1 次。
        const shouldCount =
            !countedForCurrent &&
            shouldCountPlay(trackSessionSeconds, Number(track.duration));
        if (shouldCount) {
            countedForCurrent = true;
        }
        data = pruneDays(
            mergePlay(
                data,
                track,
                sessionSeconds,
                nowTs,
                shouldCount,
                trackSessionSeconds,
            ),
            nowTs,
        );
        sessionSeconds = 0;
        // 不重置 lastProgress：定时 flush 时进度是连续的，不该丢帧
        dirty = true;
        deps.onChange(data);
        // 结算即写盘：切歌 / 定时 flush / 页面隐藏 都不丢数据
        persistNow();
    }

    function flush() {
        // 先结算当前累计再写盘，避免只写旧数据导致正在听的秒数丢失
        settle();
        persistNow();
    }

    function clear() {
        data = emptyStats();
        sessionSeconds = 0;
        trackSessionSeconds = 0;
        countedForCurrent = false;
        lastProgress = null;
        dirty = true;
        currentRaw = null;
        deps.onChange(data);
        persistNow();
    }

    function replace(next: IPlayStatsData) {
        // 先结算当前累计，避免矫正丢失正在播放、尚未落盘的秒数
        settle();
        data = normalizeStats(next);
        dirty = true;
        deps.onChange(data);
        persistNow();
    }

    async function start() {
        if (started) {
            return;
        }
        started = true;

        const loaded = await deps.load().catch(() => null);
        data = pruneDays(normalizeStats(loaded), deps.now());
        deps.onChange(data);

        disposers.push(
            deps.onMusicChanged((raw) => {
                // 先结算上一首，再切换基准
                settle();
                currentRaw = raw;
                lastDuration = Number(raw?.duration) || 0;
                trackSessionSeconds = 0;
                countedForCurrent = false;
                sessionSeconds = 0;
                lastProgress = null;
            }),
        );
        disposers.push(
            deps.onStateChanged((isPlaying) => {
                playing = isPlaying;
                // 暂停 / 恢复后重建基准，避免把暂停时长算进去
                lastProgress = null;
            }),
        );
        disposers.push(
            deps.onProgress((currentTime, duration) => {
                if (Number.isFinite(duration) && duration > 0) {
                    lastDuration = duration;
                }
                if (!playing || !currentRaw) {
                    lastProgress = currentTime;
                    return;
                }
                if (lastProgress === null) {
                    // 首帧只记基准，不累计
                    lastProgress = currentTime;
                    return;
                }
                const delta = validDelta(lastProgress, currentTime);
                lastProgress = currentTime;
                if (delta > 0) {
                    sessionSeconds += delta;
                    trackSessionSeconds += delta;
                    dirty = true;
                }
            }),
        );
        disposers.push(deps.scheduleFlush(flush));
        disposers.push(deps.onVisibilityHidden(flush));
    }

    function stop() {
        for (const dispose of disposers.splice(0)) {
            try {
                dispose();
            } catch {
                // 单个退订失败不影响其余
            }
        }
        flush();
        started = false;
    }

    return {
        start,
        stop,
        settle,
        flush,
        clear,
        replace,
        getSnapshot: () => data,
    };
}
