/**
 * 插件调用中继：把服务端跑不通的插件调用交给用户自己的桌面端执行。
 *
 * ## 为什么需要它
 *
 * 网页版部署在 Render 免费层（region = singapore），插件是在**服务端**执行的。
 * 而网易云、酷狗这些平台会对海外 IP 做风控：
 *
 * - 网易云：`/api/search/get` 等接口一律返回 `code = -462`（风险控制）
 * - 酷狗：搜索接口返回空
 *
 * 实测（2026-11-29）：
 *
 * | 插件 | 服务端 search | 服务端 getMusicAlternatives |
 * | --- | --- | --- |
 * | 完整版搜索（网易云） | HTTP 500（code=-462） | 0 条 |
 * | 酷狗音乐 | 0 条 | 0 条 |
 * | QQ音乐 | 30 条 | 2 条 |
 *
 * 于是应用内「搜索完整播放版本」弹窗里**永远只剩 QQ 音乐一个来源** ——
 * 不是应用偏心，是另外两个源在服务端根本调不通。
 *
 * 试过把调用转给中国境内的第三方聚合 API（落月API / GD音乐台 / Meting），
 * 要么没有按歌名搜索的接口，要么服务不可用（GD音乐台 503）。
 *
 * ## 做法
 *
 * 用户自己的桌面端在国内，插件全都正常。于是让桌面端**注册**到服务端，
 * 服务端遇到本地跑不出结果的插件调用时，把任务交给桌面端执行。
 *
 * - 服务端先本地执行；**只有本地报错或返回空**时才走中继
 *   （这样桌面端开着也不会给每次调用都加延迟）
 * - 中继任务放在**内存**里：Render 免费层 `/data` 每次重启都会清空，
 *   任务本来就不该跨重启存活
 * - 桌面端不在时行为与现在完全一致（只是多一次失败的尝试）
 *
 * ## 鉴权
 *
 * `MUSICFREE_RELAY_TOKEN` 配了就必须带对；没配就与现有的歌单库接口一样不鉴权
 * （自用部署的既有现状，见 docs/web-deployment.md）。
 */

import http from "http";
import { readBody, sendJson } from "./http-util";
import {
    countOnlineClients,
    makeClientId,
    normalizeClientId,
    pruneExpiredClients,
    registerClient,
    touchClient,
    type IRelayClientMap,
} from "./relay-clients.pure.ts";

/** 中继令牌。没配就是不鉴权（与歌单库接口一致）。 */
const RELAY_TOKEN = (process.env.MUSICFREE_RELAY_TOKEN || "").trim();

/** 桌面端多久没来登记就算离线（毫秒） */
const CLIENT_TTL = 90 * 1000;

/** 旧版桌面端（不传 clientId）的兼容标识，仍须先 register 才算在线 */
const LEGACY_CLIENT_ID = "legacy-desktop";

/** 单个中继任务最长等多久（毫秒） */
const RELAY_TIMEOUT = 25 * 1000;

/** 任务在内存里最多留多久（毫秒），超时清理 */
const TASK_TTL = 60 * 1000;

export interface IRelayTask {
    id: string;
    hash: string;
    platform: string;
    method: string;
    args: any[];
    status: "pending" | "done";
    result?: any;
    error?: string;
    createdAt: number;
}

export interface IRelayRouteContext {
    /**
     * 服务端的歌单库是不是空的。
     *
     * 空 = 被重新部署清掉了（Render 免费层没有持久盘）。
     * 桌面端轮询时看到这个标志，就把自己那份歌单补推上去。
     */
    libraryEmpty: () => boolean;
}

/** 待办 / 已完成的任务 */
const tasks = new Map<string, IRelayTask>();

/**
 * 在线客户端心跳表。
 *
 * 判定逻辑见 relay-clients.pure.ts：只有**注册过**的客户端的 poll
 * 才算在线心跳，外部探测（没带服务端下发的 clientId）不会污染判定。
 */
const clients: IRelayClientMap = new Map();

let taskSeq = 0;

function nextTaskId(): string {
    taskSeq += 1;
    return `t${Date.now().toString(36)}-${taskSeq}`;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 令牌对不对 */
function authorized(token: string | null | undefined): boolean {
    if (!RELAY_TOKEN) {
        return true;
    }
    return (token ?? "").trim() === RELAY_TOKEN;
}

/** 现在有没有桌面端在线 */
export function hasOnlineClient(): boolean {
    return countOnlineClients(clients, Date.now(), CLIENT_TTL) > 0;
}

/** 当前在线的桌面端数量（按 TTL 实时结算） */
export function onlineClientCount(): number {
    return countOnlineClients(clients, Date.now(), CLIENT_TTL);
}

/**
 * 这个结果算不算「没拿到东西」。
 *
 * - `null` / `undefined`：插件没返回结果
 * - `{ data: [] }`：插件返回了空列表（被平台风控时就是这样）
 * - 其它对象：有内容
 */
export function isEmptyResult(result: any): boolean {
    if (result === null || result === undefined) {
        return true;
    }
    if (Array.isArray(result)) {
        return result.length === 0;
    }
    if (typeof result === "object" && Array.isArray((result as any).data)) {
        return (result as any).data.length === 0;
    }
    return false;
}

/** 清理过期任务 */
function sweepTasks() {
    const now = Date.now();
    for (const [id, task] of tasks) {
        if (now - task.createdAt > TASK_TTL) {
            tasks.delete(id);
        }
    }
}

/**
 * 把一次插件调用交给桌面端执行。
 *
 * @returns 桌面端返回的结果；没有桌面端在线 / 超时 / 执行失败都返回 null
 */
export async function relayPluginCall(
    hash: string,
    platform: string,
    method: string,
    args: any[],
    timeoutMs = RELAY_TIMEOUT,
): Promise<any | null> {
    if (!hasOnlineClient()) {
        return null;
    }
    sweepTasks();
    const id = nextTaskId();
    tasks.set(id, {
        id,
        hash,
        platform,
        method,
        args,
        status: "pending",
        createdAt: Date.now(),
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await sleep(120);
        const task = tasks.get(id);
        if (!task) {
            return null;
        }
        if (task.status === "done") {
            tasks.delete(id);
            if (task.error) {
                console.warn(`[relay] 桌面端执行失败：${task.error}`);
                return null;
            }
            return task.result ?? null;
        }
    }

    tasks.delete(id);
    console.warn("[relay] 等待桌面端响应超时");
    return null;
}

/**
 * 处理中继相关的 HTTP 请求。
 *
 * @returns 处理了返回 true，没处理返回 false
 */
export async function handleRelayRequest(
    ctx: IRelayRouteContext,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    searchParams: URLSearchParams,
): Promise<boolean> {
    if (!pathname.startsWith("/api/relay/")) {
        return false;
    }

    /* 桌面端登记 */
    if (pathname === "/api/relay/register" && req.method === "POST") {
        const raw = await readBody(req);
        let payload: any = {};
        try {
            payload = JSON.parse(raw || "{}");
        } catch {
            payload = {};
        }
        if (!authorized(payload?.token)) {
            sendJson(res, { error: "unauthorized" }, 401);
            return true;
        }
        // 服务端下发客户端标识：客户端后续每次 poll 都带上它。
        // 这样服务端才能区分「自己的桌面端」和「外部探测」——
        // 外部探测没注册过，poll 不会被计入在线数。
        // 旧版桌面端不传 clientId 也不解析响应里的 clientId，
        // 给它一个固定的兼容标识：仍须先 register 才算在线，
        // 因此不会让裸 poll 的探测请求重新污染在线判定。
        const clientId =
            payload?.clientId === undefined
                ? LEGACY_CLIENT_ID
                : makeClientId();
        const online = registerClient(clients, clientId, Date.now());
        sendJson(res, { ok: true, online: true, clientId, onlineClients: online });
        return true;
    }

    /* 桌面端领任务 */
    if (pathname === "/api/relay/poll" && req.method === "GET") {
        if (!authorized(searchParams.get("token"))) {
            sendJson(res, { error: "unauthorized" }, 401);
            return true;
        }
        // 只有注册过的 clientId 才算在线心跳；未注册的（外部探测）不计入
        // 旧版桌面端不带 clientId，使用与 register 一致的兼容标识
        touchClient(
            clients,
            searchParams.get("clientId") ?? LEGACY_CLIENT_ID,
            Date.now(),
        );
        pruneExpiredClients(clients, Date.now(), CLIENT_TTL);
        sweepTasks();
        // 服务端歌单库空不空：Render 免费层重新部署会把 /data 清空，
        // 桌面端看到这个标志就把本地歌单补推一份上来。
        const libraryMissing = ctx.libraryEmpty?.() ?? false;
        for (const task of tasks.values()) {
            if (task.status === "pending") {
                sendJson(res, { task, libraryMissing });
                return true;
            }
        }
        // 没有任务。带标志就不能再用 204 了，改成 200 + JSON。
        // 老版本桌面端拿到 { task: null } 会当成「没任务」，行为不变。
        sendJson(res, { task: null, libraryMissing });
        return true;
    }

    /* 桌面端回传结果 */
    if (pathname === "/api/relay/result" && req.method === "POST") {
        const raw = await readBody(req);
        let payload: any = {};
        try {
            payload = JSON.parse(raw || "{}");
        } catch {
            sendJson(res, { error: "invalid json" }, 400);
            return true;
        }
        if (!authorized(payload?.token)) {
            sendJson(res, { error: "unauthorized" }, 401);
            return true;
        }
        const task = tasks.get(String(payload?.id ?? ""));
        if (!task) {
            sendJson(res, { error: "unknown task" }, 404);
            return true;
        }
        task.status = "done";
        task.result = payload?.result;
        task.error = payload?.error ? String(payload.error) : undefined;
        sendJson(res, { ok: true });
        return true;
    }

    sendJson(res, { error: "not found" }, 404);
    return true;
}
