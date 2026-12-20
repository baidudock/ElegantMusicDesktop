/**
 * 换源映射的过期清理（装配层）。
 *
 * 判定逻辑全在 `prune.pure.ts`（零依赖纯模块，可被 node:test 直接加载）；
 * 这里只负责接真实外设：查库、收集引用、执行删除、写盘。
 *
 * 设计依据见 `docs/architecture/source-map-expiry-cleanup.md`。
 *
 * ## 判定的三条口径（用户 12-17 确认：C 为主、A 为辅、B 联合条件）
 *
 * 1. **C（主判据）**：映射的**链末端**已不在本地音乐库 → 整条链失效，删掉
 * 2. **A（兜底）**：映射超期（默认 180 天）
 * 3. **B（联合条件）**：映射的源条目**无任何引用** —— 与 A 同时成立才删
 *
 * ## 触发时机
 *
 * 不做定时器（会在播放中突然改数据，且后台标签页定时器节流让时机不可预测）。
 * 三个时机点：
 *
 * - **T1 启动时**：`setupSourceMap()` 之后全量扫一次
 * - **T2 换源时**：换源写入新映射后，链末端变了 → 顺带清掉失效链
 * - **T3 手动**：设置页「清理失效映射」按钮
 */

import { getMediaPrimaryKey } from "@/common/media-util";
import songStore from "@renderer/core/db/song-store";
import { getAllSheets } from "@renderer/core/music-sheet/backend/dexie";
import { getRecentlyPlaylist } from "@renderer/core/recently-playlist";
import { getPlayStatsSnapshot } from "@renderer/core/play-stats";
import trackPlayer from "@renderer/core/track-player";
import { decidePrune, splitKey, type IPruneDecision } from "./prune.pure.ts";
import type { IItemRef } from "./pure.ts";

/** 清理的对外结果 */
export interface IPruneResult {
    /** 删掉了多少条 */
    removed: number;
    /** 每条的删除原因 */
    decisions: IPruneDecision[];
}

/**
 * 内存缓存同步回调（由 `index.ts` 注入）。
 *
 * 删除只发生在数据库层还不够 —— 内存里的映射还在的话，
 * 本次运行期仍能查到已删的映射，清理等于没做。
 *
 * 用回调注入而不是直接 import，是为了避开 `index.ts` ↔ `prune.ts` 的循环依赖。
 */
export type MemorySyncCallback = (removed: IPruneDecision[]) => void;

let syncMemory: MemorySyncCallback | null = null;

/** 注册内存同步回调（`index.ts` 在模块加载时调用一次） */
export function registerMemorySync(cb: MemorySyncCallback): void {
    syncMemory = cb;
}

/** 把删除结果同步到内存缓存 */
function notifyMemorySync(decisions: IPruneDecision[]): void {
    try {
        syncMemory?.(decisions);
    } catch (e) {
        console.log("[source-map] 内存缓存同步失败", e);
    }
}

/**
 * 引用数据的收集结果。
 *
 * `complete` 为 false 表示**至少一路引用源读取失败**。
 * 此时引用集合不完整 —— 若据此判定「无引用」会误删用户还在用的映射，
 * 所以必须整体降级为「不做僵尸判定」。
 */
export interface IReferencedSnapshot {
    /** 用户仍持有的条目主键 */
    keys: Set<string>;
    /** 引用数据是否完整（所有来源都读成功） */
    complete: boolean;
}

/**
 * 收集用户仍持有的条目主键集合。
 *
 * 「持有」= 出现在下面任一处：
 *
 * - 歌单（`musicStore` 表 —— 带 `$$ref` 引用计数，**归零即从表移除**，
 *   所以表里有就说明还被歌单引用）
 * - 歌单条目本身（覆盖 `musicStore` 未收录的情况）
 * - 播放列表 / 最近播放 / 下载列表
 * - 播放统计（听歌记录）
 *
 * 收藏（`starredMusicSheets`）存的是**歌单引用**而不是歌曲条目，不算。
 *
 * **安全约束**：任何一路读取失败 ⇒ `complete=false` ⇒ 上层跳过僵尸判定。
 * 「拿不准就不删」比「误删用户还在用的映射」安全得多。
 */
async function collectReferencedKeys(): Promise<IReferencedSnapshot> {
    const keys = new Set<string>();
    let complete = true;
    const add = (platform?: string, id?: string) => {
        if (!platform || !id) {
            return;
        }
        keys.add(getMediaPrimaryKey({ platform, id } as IMedia.IMediaBase));
    };

    try {
        // 歌单：musicStore 表里有的条目就是还被歌单引用的
        // （`$$ref` 引用计数归零即从表移除 ⇒ 表里有 = 仍被歌单持有）
        const allMusic = await songStore.music.getAll();
        if (Array.isArray(allMusic)) {
            for (const item of allMusic) {
                add(item?.platform, item?.id);
            }
        } else {
            complete = false;
        }
    } catch (e) {
        console.log("[source-map] 读取音乐库失败（引用判定降级）", e);
        complete = false;
    }

    // 歌单条目（走歌单本身再扫一遍，覆盖 musicStore 未收录的情况）
    try {
        for (const sheet of getAllSheets() ?? []) {
            for (const item of sheet?.musicList ?? []) {
                add(item?.platform, item?.id);
            }
        }
    } catch (e) {
        console.log("[source-map] 读取歌单失败（引用判定降级）", e);
        complete = false;
    }

    /**
     * 播放队列 / 最近播放 / 播放统计。
     *
     * 全部走**内存态**的稳定接口，不碰 user-perference 模块：
     *
     * - 播放队列：`trackPlayer.musicQueue`（公开 getter）
     * - 最近播放：`getRecentlyPlaylist()`（模块内存 store）
     * - 播放统计：`getPlayStatsSnapshot()`（模块内存 store）
     *
     * 播放统计是「用户是否还在听这个歌」的最准信号 ——
     * 没有它，判定会偏严（把仍在听的歌误判为无引用）。
     * 拿不到就整体降级为「不做僵尸判定」。
     */
    try {
        for (const item of trackPlayer.musicQueue ?? []) {
            add(item?.platform, item?.id);
        }
    } catch (e) {
        console.log("[source-map] 读取播放队列失败（引用判定降级）", e);
        complete = false;
    }

    try {
        for (const item of getRecentlyPlaylist() ?? []) {
            add(item?.platform, item?.id);
        }
    } catch (e) {
        console.log("[source-map] 读取最近播放失败（引用判定降级）", e);
        complete = false;
    }

    try {
        const stats = getPlayStatsSnapshot();
        const tracks = stats?.tracks;
        if (tracks && typeof tracks === "object") {
            for (const key of Object.keys(tracks)) {
                const track = tracks[key];
                add(track?.platform, track?.id);
            }
        }
    } catch (e) {
        console.log("[source-map] 读取播放统计失败（引用判定降级）", e);
        complete = false;
    }

    return { keys, complete };
}

/**
 * 清理过期的换源映射。
 *
 * @param options.now 当前时间戳（测试可注入）
 * @param options.zombieAgeMs 僵尸阈值（毫秒）
 * @returns 清理结果
 */
export async function pruneSourceMap(options?: {
    now?: number;
    zombieAgeMs?: number;
}): Promise<IPruneResult> {
    const now = options?.now ?? Date.now();

    // 当前全部映射
    let edges;
    try {
        edges = await songStore.sourceMap.getAll();
    } catch (e) {
        console.log("[source-map] 读取映射失败，跳过清理", e);
        return { removed: 0, decisions: [] };
    }
    if (!edges.length) {
        return { removed: 0, decisions: [] };
    }

    // ── 批量查所有可能的链末端是否还在库里 ──
    // 用 getMany 一次事务查完，不要 N 次 get
    const candidateRefs: IItemRef[] = [];
    for (const edge of edges) {
        if (!edge?.platform || !edge?.id) {
            continue;
        }
        candidateRefs.push({
            platform: edge.platform,
            id: edge.id,
        });
        candidateRefs.push({
            platform: edge.toPlatform,
            id: edge.toId,
        });
    }
    const existsMap = new Map<string, boolean>();
    try {
        const items = await songStore.music.getMany(candidateRefs);
        candidateRefs.forEach((ref, index) => {
            existsMap.set(getMediaPrimaryKey(ref), !!items[index]);
        });
    } catch (e) {
        console.log("[source-map] 批量查询目标条目失败，跳过清理", e);
        return { removed: 0, decisions: [] };
    }

    // ── 收集用户仍持有的条目 ──
    const referenced = await collectReferencedKeys();

    // ── 判定 ──
    const decisions = decidePrune({
        edges: edges.map((edge) => ({
            platform: edge.platform,
            id: edge.id,
            toPlatform: edge.toPlatform,
            toId: edge.toId,
            at: edge.at,
        })),
        targetExists: (ref) => existsMap.get(getMediaPrimaryKey(ref)) ?? false,
        stillReferenced: (ref) =>
            referenced.keys.has(getMediaPrimaryKey(ref)),
        now,
        // 引用数据不完整时**禁用僵尸判定** ——
        // 拿不准「用户是否还持有」就别删，误删的代价远大于多留几条。
        zombieAgeMs: referenced.complete
            ? options?.zombieAgeMs
            : Number.POSITIVE_INFINITY,
    });

    if (!decisions.length) {
        return { removed: 0, decisions: [] };
    }

    // ── 执行删除（批量）──
    // 桌面版走 Dexie 的 bulkDelete，网页版走服务端的批量接口
    let removed = 0;
    const removedDecisions: IPruneDecision[] = [];
    try {
        await songStore.sourceMap.removeMany(
            decisions.map((d) => ({
                platform: d.platform,
                id: d.id,
            })),
        );
        removed = decisions.length;
        removedDecisions.push(...decisions);
    } catch (e) {
        console.log("[source-map] 批量清理映射失败，逐条重试", e);
        for (const decision of decisions) {
            try {
                await songStore.sourceMap.remove(
                    decision.platform,
                    decision.id,
                );
                removed++;
                removedDecisions.push(decision);
            } catch (err) {
                console.log(
                    `[source-map] 清理映射失败 ${decision.platform}@${decision.id}`,
                    err,
                );
            }
        }
    }

    // 内存缓存同步 —— 否则本次运行期仍能查到已删的映射
    notifyMemorySync(removedDecisions);

    if (removed) {
        console.log(
            `[source-map] 清理过期映射 ${removed} 条：` +
                decisions
                    .slice(0, 20)
                    .map(
                        (d) =>
                            `${d.platform}@${d.id}(${d.reason})`,
                    )
                    .join(", "),
        );
    }

    return { removed, decisions };
}

/**
 * 链末端失效时，删除整条链的映射。
 *
 * 换源写入新映射后调用 —— 新映射可能让原本正常的链末端变成失效，
 * 此时把这条失效链上的旧映射一并清掉。
 *
 * @param edges 当前全部映射边
 * @param from 换源的源条目
 * @returns 删掉的条数
 */
export async function pruneChainOf(
    edges: Array<{
        platform: string;
        id: string;
        toPlatform: string;
        toId: string;
        at?: number;
    }>,
    from: IItemRef,
): Promise<number> {
    if (!edges.length || !from?.platform || !from?.id) {
        return 0;
    }
    // 找出这条链上的所有起点
    const chainStarts = new Set<string>();
    for (const edge of edges) {
        if (!edge?.platform || !edge?.id) {
            continue;
        }
        // 简单的可达性检查：反复沿边走，直到走不动
        let current = { platform: edge.platform, id: edge.id };
        const visited = new Set<string>();
        let isReachable = false;
        while (!visited.has(getMediaPrimaryKey(current))) {
            visited.add(getMediaPrimaryKey(current));
            if (
                current.platform === from.platform &&
                current.id === from.id
            ) {
                isReachable = true;
                break;
            }
            const next = edges.find(
                (e) =>
                    e.platform === current.platform &&
                    e.id === current.id,
            );
            if (!next) {
                break;
            }
            current = {
                platform: next.toPlatform,
                id: next.toId,
            };
        }
        if (isReachable) {
            chainStarts.add(
                getMediaPrimaryKey({ platform: edge.platform, id: edge.id }),
            );
        }
    }
    if (!chainStarts.size) {
        return 0;
    }

    // 只保留「链末端还在库」的边；末端失效则整条链删
    const refs = edges.filter((edge) =>
        chainStarts.has(
            getMediaPrimaryKey({ platform: edge.platform, id: edge.id }),
        ),
    );
    if (!refs.length) {
        return 0;
    }
    const candidateRefs = refs.map((edge) => ({
        platform: edge.toPlatform,
        id: edge.toId,
    }));
    const items = await songStore.music.getMany(candidateRefs);
    const existsMap = new Map<string, boolean>();
    candidateRefs.forEach((ref, index) => {
        existsMap.set(getMediaPrimaryKey(ref), !!items[index]);
    });

    const decisions = decidePrune({
        edges: refs.map((edge) => ({
            platform: edge.platform,
            id: edge.id,
            toPlatform: edge.toPlatform,
            toId: edge.toId,
            at: edge.at,
        })),
        targetExists: (ref) => existsMap.get(getMediaPrimaryKey(ref)) ?? false,
        // 换源刚发生，条目必然还被持有 —— 不按僵尸删
        stillReferenced: () => true,
        now: Date.now(),
    });

    let removed = 0;
    const removedDecisions: IPruneDecision[] = [];
    try {
        await songStore.sourceMap.removeMany(
            decisions.map((d) => ({
                platform: d.platform,
                id: d.id,
            })),
        );
        removed = decisions.length;
        removedDecisions.push(...decisions);
    } catch (e) {
        console.log("[source-map] 批量清理链上失效映射失败", e);
    }
    notifyMemorySync(removedDecisions);
    return removed;
}

export { splitKey };
