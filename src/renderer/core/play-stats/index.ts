/**
 * 播放统计的装配层（真实外设）。
 *
 * 只做「把项目里的真实模块接进 createPlayStatsRuntime」：
 * - trackPlayer 的三个公开事件订阅（零修改 track-player）
 * - IndexedDB 读写（getUserPreferenceIDB / setUserPreferenceIDB）
 * - Store 把聚合结果暴露给设置页 UI
 * - 60 秒定时 flush 与页面隐藏 flush
 *
 * 所有判定 / 聚合逻辑在 pure.ts 与 runtime.ts，本文件不含业务判断。
 * 不碰音频链路：只用 trackPlayer.on/off 读事件，不调任何播放器命令，
 * 不引用 audio / AudioContext / captureStream / crossOrigin。
 */

import Store from "@/common/store";
import { PlayerState } from "@/common/constant";
import { PlayerEvents } from "@renderer/core/track-player/enum";
import type { CurrentTime } from "@renderer/core/track-player/enum";
import trackPlayer from "@renderer/core/track-player";
import {
    getUserPreferenceIDB,
    setUserPreferenceIDB,
} from "@/renderer/utils/user-perference";
import { resolveMusicItem } from "@renderer/core/track-title";

import {
    emptyStats,
    normalizeStats,
    rebuildStatsAfterCorrection,
    type IPlayStatsData,
    type IStatsRebuildResult,
} from "./pure.ts";
import {
    createPlayStatsRuntime,
    type IPlayStatsRuntime,
    type IRawTrack,
} from "./runtime.ts";

const playStatsStore = new Store<IPlayStatsData>(emptyStats());

/** 供设置页订阅：聚合后的统计数据 */
export function usePlayStats(): IPlayStatsData {
    return playStatsStore.useValue();
}

/** 供诊断 / 测试读取当前快照 */
export function getPlayStatsSnapshot(): IPlayStatsData {
    return playStatsStore.getValue();
}

let runtime: IPlayStatsRuntime | null = null;

/** 在 bootstrap 挂载一次（幂等） */
export function setupPlayStats(): IPlayStatsRuntime {
    if (runtime) {
        return runtime;
    }

    runtime = createPlayStatsRuntime({
        onMusicChanged(cb) {
            const handler = (musicItem: IMusic.IMusicItem | null) => {
                if (!musicItem) {
                    cb(null);
                    return;
                }
                // 与播放栏共用同一套解析口径：新记录直接落干净歌名 / 规范歌手，
                // 不改播放器里的原始 mediaItem，也不碰音频链路。
                const effective = resolveMusicItem(musicItem);
                cb({
                    ...musicItem,
                    title: effective.title,
                    artist: effective.artist,
                } as IRawTrack);
            };
            trackPlayer.on(PlayerEvents.MusicChanged, handler);
            return () => trackPlayer.off(PlayerEvents.MusicChanged, handler);
        },
        onStateChanged(cb) {
            const handler = (state: PlayerState) =>
                cb(state === PlayerState.Playing);
            trackPlayer.on(PlayerEvents.StateChanged, handler);
            return () => trackPlayer.off(PlayerEvents.StateChanged, handler);
        },
        onProgress(cb) {
            const handler = (progress: CurrentTime) =>
                cb(progress.currentTime, progress.duration);
            trackPlayer.on(PlayerEvents.ProgressChanged, handler);
            return () =>
                trackPlayer.off(PlayerEvents.ProgressChanged, handler);
        },
        load: () => getUserPreferenceIDB("playStats"),
        persist(data) {
            // fire-and-forget：切歌结算 / 定时 flush 都会调，失败由底层静默处理
            void setUserPreferenceIDB("playStats", data);
        },
        now: () => Date.now(),
        onChange(data) {
            playStatsStore.setValue(data);
        },
        scheduleFlush(cb) {
            const id = setInterval(cb, 60_000);
            return () => clearInterval(id);
        },
        onVisibilityHidden(cb) {
            if (typeof document === "undefined") {
                return () => undefined;
            }
            const handler = () => {
                if (document.visibilityState === "hidden") {
                    cb();
                }
            };
            document.addEventListener("visibilitychange", handler);
            return () =>
                document.removeEventListener("visibilitychange", handler);
        },
    });

    void runtime.start();
    return runtime;
}

/**
 * 矫正后重新统计：用与播放栏一致的 `resolveMusicItem` 口径刷新每条历史记录
 * 的歌名 / 歌手，再把「歌名 + 歌手名都相同」的记录合并，整体替换并写盘。
 * 供「全库矫正」流程在矫正完成后调用，也可单独触发。
 */
export function rescanPlayStats(): IStatsRebuildResult | null {
    if (!runtime) {
        return null;
    }
    const current = runtime.getSnapshot();
    const result = rebuildStatsAfterCorrection(
        current,
        (track) => {
            const effective = resolveMusicItem(track as IMusic.IMusicItem);
            return { title: effective.title, artist: effective.artist };
        },
        Date.now(),
    );
    runtime.replace(result.stats);
    return result;
}

/** 设置页「清空统计」按钮 */
export function clearPlayStats() {
    runtime?.clear();
}

/**
 * 从备份恢复播放统计（覆盖当前统计）。
 *
 * 用 normalizeStats 容错解析，坏字段回退到零值，避免损坏的备份拖垮统计模块。
 * runtime 已挂载时走 replace（先结算未落盘的累计、替换内存、通知 UI 并写盘）；
 * 未挂载时直接落盘，下次 start() 会读到。
 * @returns 备份里是否有可恢复的统计对象；null / 非对象返回 false，不覆盖当前统计
 */
export function restorePlayStats(raw: unknown): boolean {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return false;
    }
    const stats = normalizeStats(raw);
    if (runtime) {
        runtime.replace(stats);
    } else {
        void setUserPreferenceIDB("playStats", stats);
    }
    return true;
}

/** 完整卸载（测试 / 将来热卸载用） */
export function teardownPlayStats() {
    runtime?.stop();
    runtime = null;
}
