/**
 * 音源健康状态与降级选择（纯逻辑，零依赖）。
 *
 * 历史修正（2026-12-11）：早期注释写「酷我 openapi code -1001 已下线」是误判 ——
 * 当时拿已下线 / 转付费的固定曲目去探，且判据把成功码写死为 0（酷我实际是 200），
 * 于是网关明明活着却恒显示「失效」。vkeys 同类误判在 12-03 已修，酷我探针当时遗漏。
 * 探测判据因此改为与插件取链逻辑一致、并动态挑选可播曲目，见 index.ts。
 *
 * 本模块维护每个音源的探活状态，并给出「按健康度排序后的取链顺序」，
 * 供插件与 UI 使用。判定规则保守：连续失败达到阈值才标记 unhealthy，
 * 避免偶发抖动误杀；恢复同样需要连续成功，避免抖动误恢复。
 */

/** 来源标识 */
export type SourceId = "vkeys" | "kuwo-openapi" | "meting";

/** 单源健康状态 */
export interface ISourceHealth {
    id: SourceId;
    /** 连续成功次数 */
    successes: number;
    /** 连续失败次数 */
    failures: number;
    /** 最后探测时间戳（ms） */
    lastCheckAt: number;
    /** 最后错误信息 */
    lastError?: string;
}

/** 判定为健康所需的最小连续成功次数 */
export const HEALTHY_THRESHOLD = 1;
/** 判定为失效所需的连续失败次数 */
export const UNHEALTHY_THRESHOLD = 2;

/** 默认取链优先级（健康度相同时按此顺序） */
export const DEFAULT_SOURCE_ORDER: ReadonlyArray<SourceId> = [
    "vkeys",
    "kuwo-openapi",
    "meting",
];

/** 创建新源的初始健康状态 */
export function createSourceHealth(id: SourceId): ISourceHealth {
    return { id, successes: 0, failures: 0, lastCheckAt: 0 };
}

/**
 * 记录一次探测结果，返回更新后的状态（不可变）。
 * @param ok 本次探测是否成功
 */
export function recordProbe(
    state: ISourceHealth,
    ok: boolean,
    now: number,
    error?: string,
): ISourceHealth {
    return {
        id: state.id,
        successes: ok ? state.successes + 1 : 0,
        failures: ok ? 0 : state.failures + 1,
        lastCheckAt: now,
        lastError: ok ? undefined : error || "探测失败",
    };
}

/** 源是否健康（连续成功达到阈值） */
export function isHealthy(state: ISourceHealth): boolean {
    return state.successes >= HEALTHY_THRESHOLD;
}

/** 源是否确认失效（连续失败达到阈值） */
export function isUnhealthy(state: ISourceHealth): boolean {
    return state.failures >= UNHEALTHY_THRESHOLD;
}

/**
 * 按健康度排序取链源。
 *
 * 规则：
 *   1. 健康的源优先；
 *   2. 未确认失效的源（未知/偶发失败）次之，保留尝试机会；
 *   3. 已确认失效的源最后；
 *   4. 同档内按 DEFAULT_SOURCE_ORDER 稳定排序。
 */
export function rankSources(states: Record<SourceId, ISourceHealth>): SourceId[] {
    const tier = (id: SourceId): number => {
        const state = states[id];
        if (!state) return 1;
        if (isHealthy(state)) return 0;
        if (isUnhealthy(state)) return 2;
        return 1;
    };
    return [...DEFAULT_SOURCE_ORDER].sort((a, b) => tier(a) - tier(b));
}

/** 生成供插件与 UI 读取的健康快照 */
export function healthSnapshot(states: Record<SourceId, ISourceHealth>) {
    return DEFAULT_SOURCE_ORDER.map((id) => {
        const state = states[id];
        return {
            id,
            healthy: state ? isHealthy(state) : false,
            unhealthy: state ? isUnhealthy(state) : false,
            lastCheckAt: state?.lastCheckAt || 0,
            lastError: state?.lastError,
        };
    });
}

/**
 * 判定一次探测响应是否表示该源可用。
 *
 * 各上游的成功格式不统一，判据必须与插件取链逻辑一致：
 *  - vkeys：`code === 0` 且 `data.url` 有值；
 *  - kuwo-openapi：成功码是 **200**（不是 0），响应里带 `data.url`。
 *    早期写死 `code === 0`，即使拿到有效直链也判失效；这里不再判 code，
 *    只看有没有 url，与 `kuwo-music.js` 的 `getMediaSource` 保持一致，
 *    也避免上游码值再变造成误判。
 *  - meting：`type=url` 应给出可播放直链（2xx 的纯文本 URL，或 302 的
 *    Location，由调用方取出来传入）。只查 `type=song` 元数据数组里的 url
 *    字段是假阳性 —— 那个 url 指向二级接口，实测可能返回空。
 */
export function isHealthyResponse(id: SourceId, data: unknown): boolean {
    if (id === "vkeys") {
        const d = data as { code?: number; data?: { url?: string } } | null;
        return d?.code === 0 && !!d.data?.url;
    }
    if (id === "kuwo-openapi") {
        const d = data as { data?: { url?: string }; url?: string } | null;
        return !!(d?.data?.url || d?.url);
    }
    return typeof data === "string" && /^https?:\/\/\S+/i.test(data.trim());
}

/**
 * 从酷我 openapi 搜索结果里挑出可试听的 rid。
 *
 * 固定 mid 会随时间失效（已下线 / 转付费），是 2026-12-11 误报的直接原因；
 * 探测时改为现取现用。过滤付费与禁止在线播放的条目，最多返回 limit 个。
 */
export function pickPlayableKuwoRids(data: unknown, limit = 3): string[] {
    if (limit <= 0) return [];
    const list = (data as { data?: { list?: unknown[] } } | null)?.data?.list;
    if (!Array.isArray(list)) return [];
    const rids: string[] = [];
    for (const item of list) {
        const track = item as {
            rid?: number | string;
            isListenFee?: boolean;
            payInfo?: { cannotOnlinePlay?: number };
        };
        if (track?.isListenFee === true) continue;
        if (track?.payInfo?.cannotOnlinePlay === 1) continue;
        if (track?.rid === undefined || track?.rid === null) continue;
        const rid = String(track.rid);
        if (rid && !rids.includes(rid)) rids.push(rid);
        if (rids.length >= limit) break;
    }
    return rids;
}
