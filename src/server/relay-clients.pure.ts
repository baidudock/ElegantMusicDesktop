/**
 * 中继客户端在线追踪（零依赖纯逻辑）。
 *
 * ## 为什么需要独立模块
 *
 * 原来的实现只有两个变量：
 *
 * ```ts
 * let clientCount = 0;      // 只增不减
 * let lastRegisterAt = 0;   // 任何人的 poll 都会刷新
 * ```
 *
 * 由此产生两个真实故障：
 *
 * 1. **幽灵客户端**：`clientCount` 只增不减，一旦有客户端 register 过就永远 > 0。
 *    服务端重启后计数归零，但只要历史上有一个客户端来过，之后就再也回不到 0。
 * 2. **判定被外部请求污染**：`/api/relay/poll` 是公开端点（没配
 *    `MUSICFREE_RELAY_TOKEN` 时任何人可调），它会刷新 `lastRegisterAt`。
 *    于是**任何外部探测**（监控、爬虫、排查用的 curl）都能让
 *    `hasOnlineClient()` 变成 true，而真实桌面端其实早已离线。
 *
 * 排查「为什么服务端拿不到音源」时就被这个坑过：手动 curl 一下
 * poll，服务端就认为「有桌面端在线」，于是把插件调用交给中继，
 * 然后干等 25 秒超时返回空 —— 看起来像服务端坏了，其实是桌面端没在。
 *
 * ## 本模块的判定口径
 *
 * - 每个客户端用**注册时下发的令牌**（`clientId`）区分；
 * - 只有**用同一个 clientId 注册过的客户端**，它的 poll 才算「在线心跳」；
 * - 心跳超过 TTL 未续则该客户端视为离线，计数随之归零；
 * - 计数在读取时按 TTL **实时结算**，不依赖后台定时器。
 */

/** 客户端心跳最长间隔（毫秒） */
export const RELAY_CLIENT_TTL = 90 * 1000;

/** 一个客户端的心跳记录 */
export interface IRelayClientEntry {
    /** 最近一次心跳时间 */
    lastSeenAt: number;
    /** 最近一次注册时间（用于排查） */
    registeredAt: number;
}

/** 客户端心跳表 */
export type IRelayClientMap = Map<string, IRelayClientEntry>;

/**
 * 记一次客户端注册。
 *
 * 同一个 clientId 重复注册只更新时间，不重复计数。
 *
 * @returns 当前（结算过期后）在线的客户端数
 */
export function registerClient(
    clients: IRelayClientMap,
    clientId: string,
    now: number,
): number {
    const key = normalizeClientId(clientId);
    const existing = clients.get(key);
    clients.set(key, {
        lastSeenAt: now,
        registeredAt: existing?.registeredAt ?? now,
    });
    return countOnlineClients(clients, now);
}

/**
 * 记一次客户端心跳（poll）。
 *
 * **关键**：没注册过的 clientId 不算在线 —— 这是修掉「外部 poll 污染」
 * 的核心。外部探测拿不到服务端下发的 clientId，poll 时不带或不带，
 * 都不会被计入在线数。
 *
 * @returns 当前（结算过期后）在线的客户端数
 */
export function touchClient(
    clients: IRelayClientMap,
    clientId: string,
    now: number,
): number {
    const key = normalizeClientId(clientId);
    const existing = clients.get(key);
    if (!existing) {
        // 没注册过 —— 忽略这次心跳，不把它算成在线客户端
        return countOnlineClients(clients, now);
    }
    existing.lastSeenAt = now;
    return countOnlineClients(clients, now);
}

/**
 * 现在有几个客户端在线（按 TTL 实时结算过期）。
 *
 * 过期条目会被顺手清掉，所以计数不会单调增长。
 */
export function countOnlineClients(
    clients: IRelayClientMap,
    now: number,
    ttl: number = RELAY_CLIENT_TTL,
): number {
    let count = 0;
    for (const [key, entry] of clients) {
        if (now - entry.lastSeenAt < ttl) {
            count += 1;
        } else {
            // 过期：顺手清掉，避免表无限增长
            clients.delete(key);
        }
    }
    return count;
}

/** 有没有在线客户端 */
export function hasOnlineClients(
    clients: IRelayClientMap,
    now: number,
    ttl: number = RELAY_CLIENT_TTL,
): boolean {
    return countOnlineClients(clients, now, ttl) > 0;
}

/** 清掉所有过期条目（后台清理用） */
export function pruneExpiredClients(
    clients: IRelayClientMap,
    now: number,
    ttl: number = RELAY_CLIENT_TTL,
): number {
    const before = clients.size;
    for (const [key, entry] of clients) {
        if (now - entry.lastSeenAt >= ttl) {
            clients.delete(key);
        }
    }
    return before - clients.size;
}

/**
 * 客户端标识的归一。
 *
 * 空标识（外部探测不带）归一到同一个 key —— 它永远不会注册过，
 * 因此永远不会贡献在线数。
 */
export function normalizeClientId(clientId: unknown): string {
    const raw = typeof clientId === "string" ? clientId.trim() : "";
    return raw || "__anonymous__";
}

/**
 * 生成一个客户端标识。
 *
 * 服务端在 register 时下发，客户端后续每次 poll 都带上。
 * 这样服务端才能区分「自己的桌面端」和「外部探测」。
 */
export function makeClientId(
    random: () => number = Math.random,
    now: number = Date.now(),
): string {
    const rand = Math.floor(random() * 0x100000000)
        .toString(36)
        .padStart(7, "0");
    return `c${now.toString(36)}${rand}`;
}
