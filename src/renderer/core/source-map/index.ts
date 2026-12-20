/**
 * 换源映射：失效的源 → 换上去的可用源。
 *
 * 这张表解决的是「下次播放同一首歌，还是要搜索」的问题。
 *
 * 源播不出来时（403/404/签名过期/防盗链），系统会跨平台找到同一首歌的
 * 另一个能播的源。**光换过去播是不够的** —— 下次播到原来那个失效条目时，
 * 又要走一遍「取源 → 探测 → 跨平台搜索」，慢且可能失败。
 *
 * 所以换源成功时把映射**记下来**：
 *
 * ```
 * 失效条目 (QQ音乐@123)  →  可用条目 (网易云@456)
 * ```
 *
 * 下次播到 (QQ音乐@123)：
 *   1. 先查映射，命中就直接用 (网易云@456)，**不搜索**；
 *   2. 歌单里也把 (QQ音乐@123) 覆盖成 (网易云@456)，
 *      堵上「旧条目已移出歌单就再也覆盖不到」的缺口。
 *
 * 映射写进本地数据库（桌面版 IndexedDB / 网页版服务端），
 * 重启应用后依然有效。
 */

import { getMediaPrimaryKey } from "@/common/media-util";
import songStore from "@renderer/core/db/song-store";
import {
    getStaleChainRefs as getStaleChainRefsPure,
    resolveChainKey,
} from "./pure.ts";
import {
    pruneChainOf,
    pruneSourceMap,
    registerMemorySync,
} from "./prune.ts";

/** 换源原因 */
export type SourceMapReason =
    /** 源播不出来（403/404 等），换到另一个平台的条目 */
    | "failed"
    /** 拿到的是试听片段，换到完整版 */
    | "preview";

/** 内存缓存：失效条目的主键 → 映射 */
const sourceMap = new Map<string, IMusic.IMusicSourceMapItem>();

/**
 * 内存缓存：失效条目的主键 → 换上去的**完整条目**。
 *
 * 为什么单独存一份：
 *
 * 目标条目不一定在本地歌曲库里 —— 「从搜索结果直接播」的歌从来没进过歌单，
 * 换源时新条目也就没有入库。映射表只记了 platform@id，
 * 光靠它拿不到条目的完整信息（歌名、歌手、时长），映射就等于没记。
 *
 * 所以换源成功时把新条目**顺手存进本地歌曲库**（songStore.music），
 * 同时在内存里留一份 —— 播放前查映射就能直接拿到可用条目，不用等一次数据库读。
 */
const targetCache = new Map<string, IMusic.IMusicItem>();

/**
 * 过期清理删掉映射后，同步清掉内存缓存。
 *
 * 删库不删内存的话，本次运行期仍能查到已删的映射 —— 清理等于没做。
 */
registerMemorySync((decisions) => {
    for (const decision of decisions) {
        const key = getMediaPrimaryKey({
            platform: decision.platform,
            id: decision.id,
        });
        sourceMap.delete(key);
        targetCache.delete(key);
    }
});

/** 供界面订阅用 */
let notifyCount = 0;

/**
 * 启动时把映射读进内存。
 *
 * 读失败不影响启动 —— 映射只是优化，缺了就退化成「每次都搜」。
 */
export async function setupSourceMap(): Promise<void> {
    try {
        const all = await songStore.sourceMap.getAll();
        sourceMap.clear();
        for (const item of all) {
            sourceMap.set(getMediaPrimaryKey(item), item);
        }
    } catch (e) {
        console.log("[source-map] 换源映射读取失败", e);
    }
}

/**
 * 记下这次换源。
 *
 * @param from 失效的条目
 * @param to   换上去的条目
 */
export async function rememberSourceMap(
    from: IMusic.IMusicItem,
    to: IMusic.IMusicItem,
    reason: SourceMapReason = "failed",
): Promise<void> {
    if (!from?.platform || !from?.id || !to?.platform || !to?.id) {
        return;
    }
    // 同一个条目不映射到自己
    if (from.platform === to.platform && from.id === to.id) {
        return;
    }
    const item: IMusic.IMusicSourceMapItem = {
        platform: from.platform,
        id: from.id,
        toPlatform: to.platform,
        toId: to.id,
        reason,
        at: Date.now(),
    };
    // 覆盖前记下旧映射。T2 要清理的是「被换掉的旧目标」开始的链 ——
    // 换源后这条链失去入口成为孤儿链，末端失效时必须一并清掉。
    // 若误传新映射的 from 作链起点，walkChain 会沿新映射走到刚入库的
    // 新目标（必然在库），永远判「末端有效」，失效链清不掉。
    const previous = sourceMap.get(getMediaPrimaryKey(from));
    sourceMap.set(getMediaPrimaryKey(from), item);
    targetCache.set(getMediaPrimaryKey(from), to);
    notifyCount++;
    try {
        await songStore.sourceMap.put(item);
    } catch (e) {
        console.log("[source-map] 换源映射写入失败", e);
    }
    /**
     * 目标条目顺手入库 —— 否则「从搜索结果直接播」的歌换源后，
     * 映射指向的条目在库里查不到，下次播旧条目时映射等于白记。
     */
    try {
        await songStore.music.put(to);
    } catch (e) {
        console.log("[source-map] 换源目标条目入库失败", e);
    }

    /**
     * T2：换源时清理受影响的链。
     *
     * 换源 from→to 会覆盖旧的 from→oldTarget，使 oldTarget 开始的链
     * 失去入口成为孤儿链。如果这条链的末端已经失效，就必须清掉 ——
     * 否则失效映射一直留在表里（表只增不减），下次若有别的源再指向
     * oldTarget 时会被带到不存在的目标。
     *
     * 因此链起点必须传**旧目标** previous.to，而不是 from：
     * 传 from 时 walkChain 会沿刚写入的新映射走到新目标（已顺手入库，
     * 必然在库），末端永远判「有效」，失效链清不掉（真机实测确证）。
     *
     * 首次换源（无旧映射）没有孤儿链，跳过。
     * 只处理受影响的链，不做全量扫描 —— 换源是用户正在等待的操作。
     * 全量清理由启动时的 T1（pruneSourceMap）与设置页的 T3 负责。
     * 失败不影响换源本身：映射已经写好了，清理只是收尾。
     */
    if (previous) {
        try {
            const edges = Array.from(sourceMap.values()).map((item) => ({
                platform: item.platform,
                id: item.id,
                toPlatform: item.toPlatform,
                toId: item.toId,
                at: item.at,
            }));
            const removed = await pruneChainOf(edges, {
                platform: previous.toPlatform,
                id: previous.toId,
            });
            if (removed > 0) {
                console.log(
                    `[source-map] 换源后清理受影响链上的失效映射 ${removed} 条`,
                );
            }
        } catch (e) {
            console.log("[source-map] 换源后链清理失败", e);
        }
    }
}

/**
 * 取映射到的**完整条目**。
 *
 * 先查内存（换源时留的副本），再查本地歌曲库。
 *
 * @returns 目标条目；没有映射或目标不可得时返回 null
 */
export async function getMappedItem(
    musicItem?: IMedia.IMediaBase | null,
): Promise<IMusic.IMusicItem | null> {
    const record = getSourceMap(musicItem);
    if (!record) {
        return null;
    }
    const cached = targetCache.get(getMediaPrimaryKey(musicItem));
    if (cached) {
        return cached;
    }
    try {
        const item = await songStore.music.get(
            record.toPlatform,
            record.toId,
        );
        if (item) {
            targetCache.set(getMediaPrimaryKey(musicItem), item);
        }
        return item ?? null;
    } catch (e) {
        console.log("[source-map] 读取映射目标失败", e);
        return null;
    }
}

/**
 * 查这个条目有没有对应的可用替代。
 *
 * @returns 映射记录；没有则 null
 */
export function getSourceMap(
    musicItem?: IMedia.IMediaBase | null,
): IMusic.IMusicSourceMapItem | null {
    if (!musicItem?.platform || !musicItem?.id) {
        return null;
    }
    return sourceMap.get(getMediaPrimaryKey(musicItem)) ?? null;
}

/**
 * 查这个条目映射到的目标条目的主键。
 *
 * @returns "platform@id"；没有映射则空串
 */
export function getMappedKey(
    musicItem?: IMedia.IMediaBase | null,
): string {
    const record = getSourceMap(musicItem);
    if (!record) {
        return "";
    }
    return `${record.toPlatform}@${record.toId}`;
}

/**
 * 取这个条目映射到的目标条目的引用。
 *
 * 用引用而不是拼字符串：platform / id 里都可能带 `@`，
 * 拼起来再拆回去会拆错。
 */
export function getMappedRef(
    musicItem?: IMedia.IMediaBase | null,
): { platform: string; id: string } | null {
    const record = getSourceMap(musicItem);
    if (!record) {
        return null;
    }
    return { platform: record.toPlatform, id: record.toId };
}

/**
 * 沿映射链找到最终可用的条目主键。
 *
 * 映射是可能成链的：
 *
 * ```
 * QQ音乐@123（失效） → 网易云@456 → 酷狗@789（最终可用）
 * ```
 *
 * 第一轮换源时 `网易云@456` 能播；第二轮 `网易云@456` 也失效了，
 * 换成 `酷狗@789`。这时播 `QQ音乐@123` 应该直接用 `酷狗@789`，
 * 而不是用中间那层 `网易云@456`（它自己也是坏的）。
 *
 * 所以查映射要**走到链的末端**。
 *
 * @returns 链条末端的主键；没有映射则空串
 */
export function resolveSourceChainKey(
    musicItem?: IMedia.IMediaBase | null,
): string {
    if (!musicItem?.platform || !musicItem?.id) {
        return "";
    }
    return resolveChainKey([...sourceMap.values()], {
        platform: musicItem.platform,
        id: musicItem.id,
    });
}

/**
 * 沿映射链找到最终可用的**完整条目**。
 *
 * 与 `getMappedItem` 的区别：会沿链走到底，
 * 中间层若自己也失效了，会继续往后找。
 */
export async function resolveSourceChainItem(
    musicItem?: IMedia.IMediaBase | null,
): Promise<IMusic.IMusicItem | null> {
    const chainKey = resolveSourceChainKey(musicItem);
    if (!chainKey) {
        return null;
    }
    const sep = chainKey.lastIndexOf("@");
    const platform = chainKey.slice(0, sep);
    const id = chainKey.slice(sep + 1);
    // 先查内存副本
    const cached = targetCache.get(getMediaPrimaryKey(musicItem));
    if (cached && cached.platform === platform && cached.id === id) {
        return cached;
    }
    try {
        const item = await songStore.music.get(platform, id);
        if (item) {
            targetCache.set(getMediaPrimaryKey(musicItem), item);
        }
        return item ?? null;
    } catch (e) {
        console.log("[source-map] 读取映射链末端失败", e);
        return null;
    }
}

/**
 * 映射链上**除末端外**的每一层（这些是「该被覆盖掉的旧条目」）。
 *
 * 例：QQ音乐@123 → 网易云@456 → 酷狗@789
 * 返回 [QQ音乐@123, 网易云@456] —— 酷狗@789 是最终可用的，不用覆盖。
 *
 * 歌单覆盖要用它：这些旧条目留在歌单里，下次播就会又撞上失效源。
 */
export function getStaleChainRefs(
    musicItem?: IMedia.IMediaBase | null,
): Array<{ platform: string; id: string }> {
    if (!musicItem?.platform || !musicItem?.id) {
        return [];
    }
    return getStaleChainRefsPure(
        [...sourceMap.values()],
        { platform: musicItem.platform, id: musicItem.id },
    );
}

/**
 * 清除某个条目的映射。
 *
 * 用户手动改了歌单条目、或源修好了之后用得上。
 */
export async function clearSourceMap(
    musicItem?: IMedia.IMediaBase | null,
): Promise<void> {
    if (!musicItem?.platform || !musicItem?.id) {
        return;
    }
    const key = getMediaPrimaryKey(musicItem);
    sourceMap.delete(key);
    targetCache.delete(key);
    try {
        await songStore.sourceMap.remove(musicItem.platform, musicItem.id);
    } catch (e) {
        console.log("[source-map] 换源映射清除失败", e);
    }
}

/**
 * 把一批失效条目映射到同一个目标。
 *
 * 「整张歌单的条目都失效、一次性换成另一个平台的版本」这类场景用得上。
 */
export async function rememberSourceMapBatch(
    entries: IMusic.IMusicItem[],
    to: IMusic.IMusicItem,
    reason: SourceMapReason = "failed",
): Promise<void> {
    for (const entry of entries) {
        await rememberSourceMap(entry, to, reason);
    }
}

/**
 * 映射的条数（诊断用）。
 */
export function sourceMapSize(): number {
    return sourceMap.size;
}

const SOURCE_MAP_BRIDGE = "__elegantMusicSourceMap";

export interface ISourceMapBridge {
    /** 记下一次换源（写盘） */
    remember(
        from: { platform: string; id: string },
        to: { platform: string; id: string },
        reason?: string,
    ): Promise<boolean>;
    /** 读某个条目的映射 */
    lookup(item: {
        platform: string;
        id: string;
    }): IMusic.IMusicSourceMapItem | null;
    /** 读回全部映射 */
    all(): IMusic.IMusicSourceMapItem[];
    /** 映射条数 */
    size(): number;
    /** 清除某个条目的映射 */
    clear(item: { platform: string; id: string }): Promise<void>;
    /** 把某个条目塞进本地歌曲库（模拟「目标条目已入库」） */
    seedMusicItem(item: IMusic.IMusicItem): Promise<void>;
    /**
     * 把某个条目从本地歌曲库删掉（模拟「目标条目已失效/被移除」）。
     *
     * 只为真机验收准备 —— 用来造出「映射链末端已不在库」的场景，
     * 验证换源时的链清理（T2）确实会生效。
     */
    removeMusicItem(item: {
        platform: string;
        id: string;
    }): Promise<void>;
    /**
     * 模拟「播放前查映射」：给定旧条目，看会不会换成映射目标。
     *
     * 走的是播放器的同一套判定入口（`applyMappedSource`），
     * 返回换成的条目主键；没有映射则返回 null。
     */
    resolveForPlay(item: {
        platform: string;
        id: string;
    }): Promise<string | null>;
    /**
     * 手动触发一次过期清理。
     *
     * @returns 删掉的条数与每条的原因
     */
    prune(): Promise<{
        removed: number;
        decisions: Array<{
            platform: string;
            id: string;
            reason: string;
            detail: string;
        }>;
    }>;
}

/**
 * 换源映射的诊断桥：供 CDP 真机验收读写映射。
 *
 * 只碰映射表与本地歌曲库，不碰音频链路。幂等。
 */
export function installSourceMapBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[SOURCE_MAP_BRIDGE]) {
        return false;
    }
    const api: ISourceMapBridge = {
        async remember(from, to, reason) {
            if (!from?.platform || !to?.platform) {
                return false;
            }
            await rememberSourceMap(
                { platform: from.platform, id: from.id } as IMusic.IMusicItem,
                { platform: to.platform, id: to.id } as IMusic.IMusicItem,
                (reason as SourceMapReason) ?? "failed",
            );
            return true;
        },
        lookup(item) {
            return getSourceMap(item);
        },
        all() {
            return [...sourceMap.values()];
        },
        size() {
            return sourceMap.size;
        },
        async clear(item) {
            await clearSourceMap(item);
        },
        async seedMusicItem(item) {
            await songStore.music.put(item);
        },
        async removeMusicItem(item) {
            if (!item?.platform || !item?.id) {
                return;
            }
            await songStore.music.remove(item.platform, item.id);
        },
        async resolveForPlay(item) {
            const musicItem = item as IMusic.IMusicItem;
            const target = await getMappedItem(musicItem);
            if (!target) {
                return null;
            }
            return getMediaPrimaryKey(target);
        },
        async prune() {
            // 内存缓存的同步由 pruneSourceMap 内部完成
            return await pruneSourceMap();
        },
    };
    Object.defineProperty(root, SOURCE_MAP_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
