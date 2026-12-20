/**
 * 换源映射的过期判定（纯逻辑）。
 *
 * 单独成文件是为了让 node:test 能直接加载：
 * 零依赖，不碰 Electron、浏览器全局与运行时依赖。
 *
 * 这份判定回答一个问题：**哪些换源映射可以删掉？**
 *
 * 背景见 `docs/architecture/source-map-expiry-cleanup.md`。
 * 先说清楚为什么需要它 —— 存储压力其实不是问题
 * （一万条映射也就 1–2 MB），真正的问题是**逻辑污染**：
 *
 * ```
 * 源失效 → 换源到 B → 过一阵 B 也失效 → 映射还指着 B
 * ```
 *
 * 这时「查映射」比「不查」更差 —— 命中映射直接换成又一个坏源，
 * 跳过了正常的「取源 → 探测 → 跨平台搜索」救援路径。
 *
 * ## 判定口径（用户 12-17 确认：C 为主、A 为辅、B 联合条件）
 *
 * | 编号 | 规则 | 依据 |
 * | --- | --- | --- |
 * | C | **链末端**不在本地音乐库 → 整条链失效 | **主判据**：依据是事实不是猜测 |
 * | A | 超期（默认 180 天）**且**无任何引用 → 僵尸 | 兜底，阈值保守 |
 * | B | 仅作 A 的**联合条件**，不单独成立 | 「不再持有」≠「映射无效」 |
 *
 * 关于 B 的取舍：用户删掉歌单里的歌，映射**未必该失效** ——
 * 他完全可能通过搜索重新播放同一首歌，这时映射正是救命的。
 * 所以只有「无引用」**且**「超期」两个条件同时成立才删。
 *
 * ## 判定为什么落在「链末端」而不是单条边
 *
 * 映射可能成链，而链查询（`resolveChainKey`）**自动走到末端、跳过所有中间层**：
 *
 * ```
 * A → B → C
 * ```
 *
 * 查 A 直接得到 C（实测：中间层 B 根本不会被使用）。
 * 所以一条边「指向中间层」并**不**是危害 —— 链查询根本不会用那一层。
 *
 * 唯一的危害是**链末端本身失效**：查 A 得到一个坏源 C。
 * 而这已经被规则 C 覆盖 —— 判「末端在不在库」即可。
 *
 * 推论（很重要，勿推翻）：
 *
 * 1. **中间层失效不需要单独清理**。`A→B→C` 里 B 坏了，但查 A 走的是 C，
 *    整条链照常工作。清理 B 那条边反而会**破坏链的可达性**。
 * 2. **成环的链不需要清理**。环上每个起点都查不到末端（返回空串），
 *    会自动退化成「走正常取源流程」，行为正确。删环上的边只会丢信息。
 * 3. 因此本模块**不实现「死边」规则** —— 那条规则的前提经实测不成立，
 *    实现了反而会误删、破坏可达性。详见设计文档 §1「关键补充」的订正说明。
 *
 * ## 链末端失效时的删除范围
 *
 * 末端失效 ⇒ 整条链都指向坏源 ⇒ **链上所有边都该删**。
 * 因为查任何一个起点都会走到同一个坏末端。
 *
 * 例：`A→B→C`，C 不在库 ⇒ 删 `A→B` 与 `B→C` 两条。
 * 删完之后查 A 查不到映射，走正常取源流程 —— 这才是正确行为。
 */

import { refKey, walkChain } from "./pure.ts";
import type { IMapEdge, IItemRef } from "./pure.ts";

/**
 * 删除原因。
 *
 * 每一类都对应一种判据，日志与设置页展示都靠它区分。
 */
export type PruneReason =
    /** C：链末端已不在本地音乐库，整条链失效 */
    | "target-missing"
    /** 数据自映射（from 与 to 相同） */
    | "self-map"
    /** 字段不完整 */
    | "incomplete"
    /** A+B：超期且无任何引用 */
    | "zombie";

/** 僵尸映射的默认年龄阈值：180 天 */
export const DEFAULT_ZOMBIE_AGE_MS = 180 * 24 * 60 * 60 * 1000;

/** 一条待删除的映射 */
export interface IPruneDecision {
    /** 失效条目的 platform */
    platform: string;
    /** 失效条目的 id */
    id: string;
    /** 为什么删它 */
    reason: PruneReason;
    /** 人类可读的说明（设置页展示 / 日志） */
    detail: string;
}

/** 判定的输入 */
export interface IPruneInput {
    /** 当前全部映射边 */
    edges: IMapEdge[];
    /**
     * 目标条目是否还在本地音乐库。
     *
     * 调用方**批量**查好后传入，不要在这里发 IO ——
     * 本模块是纯逻辑，不碰任何运行时依赖。
     */
    targetExists: (ref: IItemRef) => boolean;
    /**
     * 源条目是否还被用户持有。
     *
     * 「持有」= 出现在歌单 / 收藏 / 播放列表 / 最近播放 / 下载列表 / 播放统计里。
     * 只用于僵尸判定的联合条件。
     */
    stillReferenced: (ref: IItemRef) => boolean;
    /** 现在的时间戳 */
    now: number;
    /** 僵尸阈值（毫秒），默认 {@link DEFAULT_ZOMBIE_AGE_MS} */
    zombieAgeMs?: number;
}

/** 带时间戳的映射边（判定需要 `at`） */
export interface IPruneEdge extends IMapEdge {
    /** 记录时间（毫秒时间戳） */
    at?: number;
}

/**
 * 判定哪些映射该删。
 *
 * @returns 待删除的决策列表；没有该删的返回空数组
 */
export function decidePrune(input: IPruneInput): IPruneDecision[] {
    const edges = input.edges ?? [];
    if (!edges.length) {
        return [];
    }
    const now = input.now;
    const zombieAge = input.zombieAgeMs ?? DEFAULT_ZOMBIE_AGE_MS;

    /**
     * 链末端缓存：起点主键 → 末端主键。
     *
     * 同一个链上的所有边指向同一个末端，末端失效则**整条链都该删**。
     * 用缓存避免同一条链被重复遍历。
     */
    const chainEndCache = new Map<string, string | null>();

    /** 取某条边的链末端；成环或无出边时返回 null */
    const resolveEnd = (start: IItemRef): string | null => {
        const key = refKey(start);
        if (chainEndCache.has(key)) {
            return chainEndCache.get(key) ?? null;
        }
        const { nodes, cyclic } = walkChain(edges, start);
        let result: string | null = null;
        if (!cyclic && nodes.length >= 2) {
            result = refKey(nodes[nodes.length - 1]);
        }
        chainEndCache.set(key, result);
        return result;
    };

    /** 末端失效的链上的所有起点（用于整链删除） */
    const deadChainStarts = new Set<string>();

    // ── 第一轮：找出所有「末端失效」的链 ──
    for (const edge of edges) {
        if (!edge.platform || !edge.id) {
            continue;
        }
        const start = { platform: edge.platform, id: edge.id };
        const endKey = resolveEnd(start);
        if (!endKey) {
            // 成环或没有出边 —— 不判定，交给后续规则
            continue;
        }
        const end = splitKey(endKey);
        if (!input.targetExists(end)) {
            deadChainStarts.add(refKey(start));
        }
    }

    const decisions: IPruneDecision[] = [];

    for (const edge of edges) {
        const { platform, id, toPlatform, toId } = edge;

        // ── 字段不完整 ──
        if (!platform || !id || !toPlatform || !toId) {
            decisions.push({
                platform: platform ?? "",
                id: id ?? "",
                reason: "incomplete",
                detail: "映射字段不完整",
            });
            continue;
        }

        // ── 自映射 ──
        if (platform === toPlatform && id === toId) {
            decisions.push({
                platform,
                id,
                reason: "self-map",
                detail: "映射指向自己",
            });
            continue;
        }

        const from = { platform, id };

        // ── C（主判据）：链末端已不在本地音乐库 → 整条链都失效 ──
        const endKey = resolveEnd(from);
        if (endKey) {
            const end = splitKey(endKey);
            if (!input.targetExists(end)) {
                decisions.push({
                    platform,
                    id,
                    reason: "target-missing",
                    detail: `链末端 ${end.platform}@${end.id} 已不在本地音乐库`,
                });
                continue;
            }
        }

        // ── A + B 联合：超期且无引用 → 僵尸 ──
        // 「无引用」是必须条件：用户还在用这张表，映射可能随时被命中。
        const at = (edge as IPruneEdge).at;
        if (typeof at === "number" && Number.isFinite(at)) {
            const age = now - at;
            if (age > zombieAge && !input.stillReferenced(from)) {
                const days = Math.floor(age / (24 * 60 * 60 * 1000));
                decisions.push({
                    platform,
                    id,
                    reason: "zombie",
                    detail: `已 ${days} 天未更新且无任何引用`,
                });
            }
        }
    }

    return decisions;
}

/**
 * 拆开 `platform@id`。
 *
 * platform / id 里都可能带 `@`，所以**从最后一个 @ 拆**——
 * 与 `source-map/index.ts` 里 `resolveSourceChainItem` 的拆法一致。
 */
export function splitKey(key: string): IItemRef {
    const sep = key.lastIndexOf("@");
    if (sep < 0) {
        return { platform: key, id: "" };
    }
    return { platform: key.slice(0, sep), id: key.slice(sep + 1) };
}

/**
 * 链末端的主键（供装配层核对删边后仍可达）。
 *
 * 与 `resolveChainKey` 同义，但接受本模块的边格式。
 */
export function pruneChainEndKey(
    edges: IMapEdge[],
    start: IItemRef,
): string {
    const { nodes, cyclic } = walkChain(edges, start);
    if (!nodes.length || cyclic) {
        return "";
    }
    const end = nodes[nodes.length - 1];
    const endKey = refKey(end);
    return endKey === refKey(start) ? "" : endKey;
}
