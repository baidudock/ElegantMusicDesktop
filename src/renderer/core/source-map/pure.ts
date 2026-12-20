/**
 * 换源映射链的纯逻辑。
 *
 * 单独成文件是为了让 node:test 能直接加载：零依赖，不碰 Electron 与浏览器全局。
 *
 * 映射可能**成链**：
 *
 * ```
 * QQ音乐@123（失效） → 网易云@456（也失效） → 酷狗@789（最终可用）
 * ```
 *
 * 第一轮换源时 `网易云@456` 能播；第二轮它自己也失效了，换成 `酷狗@789`。
 * 这时播 `QQ音乐@123` 应该直接用 `酷狗@789` ——
 * 用中间那层 `网易云@456` 会又播不出来。
 *
 * 所以查映射要**走到链的末端**，且要防成环。
 */

/** 映射链的最大长度。超过就认为是脏数据，截断 */
export const MAX_CHAIN_DEPTH = 8;

/** 一条映射：失效条目 → 可用条目 */
export interface IMapEdge {
    platform: string;
    id: string;
    toPlatform: string;
    toId: string;
}

/** 条目的引用 */
export interface IItemRef {
    platform: string;
    id: string;
}

/** 取主键。与 @/common/media-util 的 getMediaPrimaryKey 语义一致，这里单独写是为了保持零依赖 */
export function refKey(ref: IItemRef): string {
    if (!ref?.platform || !ref?.id) {
        return "";
    }
    return `${ref.platform}@${ref.id}`;
}

/** 链的遍历结果 */
export interface IChainWalk {
    /** 链上的节点，从起点开始 */
    nodes: IItemRef[];
    /** 是否因为成环而中断（true = 链不可信） */
    cyclic: boolean;
}

/**
 * 沿映射链走一遍。
 *
 * 两种终止：
 * - **正常末端**：当前节点没有出边映射了 —— 它就是最终可用的那个；
 * - **成环**：走到了已访问过的节点 —— 链不可信。
 */
export function walkChain(
    edges: IMapEdge[],
    start: IItemRef,
): IChainWalk {
    const map = new Map<string, IMapEdge>();
    for (const edge of edges) {
        map.set(refKey(edge), edge);
    }
    const nodes: IItemRef[] = [];
    const visited = new Set<string>();
    let current = { platform: start?.platform ?? "", id: start?.id ?? "" };
    for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
        const key = refKey(current);
        if (!key || visited.has(key)) {
            return { nodes, cyclic: visited.has(key) };
        }
        visited.add(key);
        nodes.push(current);
        const edge = map.get(key);
        if (!edge) {
            // 正常末端：这一层没有出边映射
            return { nodes, cyclic: false };
        }
        current = { platform: edge.toPlatform, id: edge.toId };
    }
    // 链太长，当成不可信
    return { nodes, cyclic: true };
}

/**
 * 沿映射链找到最终可用的条目主键。
 *
 * @param edges 全部映射边
 * @param start 起点
 * @returns 链条末端的主键；起点自己就是末端（或链成环）时返回空串
 */
export function resolveChainKey(
    edges: IMapEdge[],
    start: IItemRef,
): string {
    const { nodes, cyclic } = walkChain(edges, start);
    if (!nodes.length || cyclic) {
        return "";
    }
    const end = nodes[nodes.length - 1];
    const endKey = refKey(end);
    const startKey = refKey(start);
    return endKey === startKey ? "" : endKey;
}

/**
 * 映射链上**除末端外**的每一层 —— 这些是「该被覆盖掉的旧条目」。
 *
 * 例：QQ音乐@123 → 网易云@456 → 酷狗@789
 * 返回 [QQ音乐@123, 网易云@456]；酷狗@789 是最终可用的，不用覆盖。
 *
 * 一层映射（QQ音乐@123 → 网易云@456）时返回 [QQ音乐@123] ——
 * 起点本身就是那个失效的旧条目，该被覆盖掉。
 *
 * 歌单覆盖要用它：这些旧条目留在歌单里，下次播就会又撞上失效源。
 */
export function getStaleChainRefs(
    edges: IMapEdge[],
    start: IItemRef,
): IItemRef[] {
    const { nodes, cyclic } = walkChain(edges, start);
    // 成环时链不可信，不覆盖任何东西（避免把可用的条目也覆盖掉）
    if (cyclic || nodes.length < 2) {
        return [];
    }
    // 末端（最后一个）是最终可用的那个 —— 不该被覆盖
    return nodes.slice(0, -1);
}
