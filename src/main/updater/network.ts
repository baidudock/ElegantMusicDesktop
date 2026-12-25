/**
 * 更新通道的网络出口。
 *
 * 背景：更新检查、Release 列表、资产摘要、资产下载，全都指向
 * GitHub / jsDelivr。在国内网络下，这些域名的直连会被重置
 * （`read ECONNRESET`），而应用自己的智能分流开关一关
 * （`network.proxy.smartEnabled = false`），连本机代理发现出来的地址
 * 也被丢弃，于是更新通道彻底瘫痪。
 *
 * 但「应用自己的更新通道」和「音乐源的域名分流」是两件事：
 *
 * - 用户关掉智能分流，意图是「别让国内音乐请求走海外出口」
 *   （网易云会按出口 IP 分级风控，挡成 400 / code=-462）；
 * - 不应该顺带把更新通道也掐死 —— 否则应用永远停在旧版本，
 *   安全更新与缺陷修复都收不到。
 *
 * 所以这里给更新通道单独一套出口策略：
 *   1. 直连与本机代理**并发竞速**，谁先成功用谁；
 *   2. 流式下载（更新包上百 MB）改用串行回退 —— 两条路同时开等于
 *      把带宽翻倍，得不偿失；
 *   3. 两条路都不通 → 抛出错误。
 *
 * 为什么是竞速而不是「直连失败再回退」：直连 GitHub API 实测延迟在
 * 0.6s ~ 14.8s 之间波动，而超时阈值是 15s —— 几乎随时会超时；
 * 走代理只要 0.4s 以内。若按「先直连」来，用户每次检查更新都要先卡
 * 十几秒才看到结果。
 *
 * 刻意不改动全局分流状态：更新通道的出口选择是局部决策，
 * 不能反过来影响音乐源的代理配置。
 */
import axios, { type AxiosInstance } from "axios";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

import logger from "@shared/logger/main";
import { discoverLocalProxy } from "@main/proxy-config/discover";
import { parseProxyEndpoint, type IProxyEndpoint } from "./network-pure";

/**
 * CONNECT 隧道 agent 的类型。
 *
 * Node 的 `AgentOptions` 类型定义里没有 `createConnection`，
 * 但运行时 `http.Agent` / `https.Agent` 都支持这个选项 ——
 * 只差一个类型断言。
 */
type ConnectTunnelAgent = https.Agent & {
    createConnection: (
        options: { host?: string; port?: number; servername?: string },
        callback: (err: Error | null, socket?: tls.TLSSocket) => void,
    ) => void;
};

/**
 * 创建一个「走 CONNECT 隧道」的 https.Agent。
 *
 * 为什么要自己造，而不是直接用 axios 的 `config.proxy`：
 *
 * axios 的 setProxy 对 HTTPS 目标用的是 **absolute-form 转发** ——
 * 把 `GET https://target/path HTTP/1.1` 直接发给代理，让代理代取内容。
 * 而 curl、浏览器、以及绝大多数代理客户端对 HTTPS 用的是
 * **CONNECT 隧道** —— 先建隧道，隧道内再跑 TLS。
 *
 * 实测本机的代理客户端（Veee）只认 CONNECT：对 absolute-form 的
 * HTTPS 请求一律回 503，于是 axios 经代理访问任何 HTTPS 站点都失败，
 * 而 curl 同一个代理同一个地址却是 200。这个差异不显眼，但会让
 * 「配了代理也没用」变成一个查不出原因的玄学问题。
 */
function createConnectTunnelAgent(proxy: IProxyEndpoint): https.Agent {
    const agent = new https.Agent({ keepAlive: false }) as ConnectTunnelAgent;

    agent.createConnection = (options, callback) => {
        const targetPort = options.port || 443;
        const target = `${options.host}:${targetPort}`;
        const headers: Record<string, string> = { Host: target };
        if (proxy.auth) {
            headers["Proxy-Authorization"] =
                "Basic " +
                Buffer.from(
                    `${proxy.auth.username}:${proxy.auth.password}`,
                    "utf-8",
                ).toString("base64");
        }

        const req = http.request({
            host: proxy.host,
            port: proxy.port,
            method: "CONNECT",
            path: target,
            headers,
            // CONNECT 请求本身不能复用连接
            agent: false,
        });

        req.once("connect", (res, socket, head) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                callback(
                    new Error(`代理 CONNECT 失败: HTTP ${res.statusCode}`),
                );
                return;
            }
            // 代理可能在 CONNECT 响应后紧跟着发来 TLS 数据，
            // 这段 head 必须回灌到「原始 socket」——
            // 此时 tls socket 还没完成握手，塞给它会丢掉数据。
            if (head && head.length) socket.unshift(head);

            const tlsSocket = tls.connect({
                socket,
                servername: options.servername || options.host,
                // 明确只协商 http/1.1：更新通道不需要 HTTP/2，
                // 而部分代理对 h2 隧道的处理并不可靠
                ALPNProtocols: ["http/1.1"],
            });
            tlsSocket.once("secureConnect", () => callback(null, tlsSocket));
            tlsSocket.once("error", (e) => callback(e));
        });

        req.once("error", callback);
        req.end();
    };

    return agent;
}

/**
 * 创建一个专用于更新通道的 axios 实例。
 *
 * 用 `axios.create()` 而不是全局 `axios`：
 * - 全局实例上挂着按域名分流的请求拦截器（国内音乐直连 / 其余走代理），
 *   更新通道不该被那套规则管；
 * - `axios.create()` 不会继承全局实例的 interceptors，正好是这里要的隔离。
 *
 * @param proxy 指定代理时走 CONNECT 隧道；不指定则直连且忽略环境变量代理。
 */
function createUpdateClient(proxy?: IProxyEndpoint | null): AxiosInstance {
    return axios.create({
        // 出口由我们自己决定：一律不走环境变量代理（HTTP_PROXY 等）
        proxy: false,
        httpAgent: undefined,
        // 走代理时由 CONNECT 隧道 agent 负责；直连时留空走 Node 默认
        httpsAgent: proxy ? createConnectTunnelAgent(proxy) : undefined,
    });
}

/**
 * 发起一次更新通道请求：直连与本机代理并发竞速，谁先成功用谁。
 *
 * @param run 接收一个 axios 实例并发起请求
 * @param context 上下文描述，用于日志定位
 * @param options.mode
 *   - `race`（默认）：直连与代理并发竞速，用于体积小的元数据请求；
 *   - `serial`：先直连，失败再走代理，用于流式下载 ——
 *     两个流同时开会把带宽翻倍。
 */
export async function requestWithFallback<T>(
    run: (client: AxiosInstance) => Promise<T>,
    context: string,
    options?: { mode?: "race" | "serial" },
): Promise<T> {
    const mode = options?.mode ?? "race";

    if (mode === "serial") {
        return await requestSerial(run, context);
    }

    const direct = run(createUpdateClient(null));

    // 代理路径：先发现地址，再发请求。失败也要参与 Promise.any 的失败汇总，
    // 因此这里不能让它提前放弃整条链。
    const viaProxy = (async () => {
        const discovered = await discoverLocalProxy(true);
        const endpoint = discovered.address
            ? parseProxyEndpoint(discovered.address)
            : null;
        if (!endpoint) {
            throw new Error("未发现可用的本机代理");
        }
        try {
            const result = await run(createUpdateClient(endpoint));
            logger.logInfo(`[updater] ${context} 已通过代理访问成功`, {
                proxy: discovered.address,
                source: discovered.source,
            });
            return result;
        } catch (e) {
            logger.logInfo(`[updater] ${context} 代理路径失败`, {
                proxy: discovered.address,
                error: (e as Error)?.message,
            });
            throw e;
        }
    })();

    try {
        // Promise.any：首个成功的即返回；全失败时抛 AggregateError
        return await Promise.any([direct, viaProxy]);
    } catch (aggregateError) {
        const failures = (aggregateError as AggregateError)?.errors ?? [];
        logger.logError(
            `[updater] ${context} 直连与代理均失败`,
            new Error(
                failures
                    .map((e: any) => e?.message ?? String(e))
                    .join(" / ") || "未知错误",
            ),
        );
        // 优先抛出代理那次的错误（通常更具体）
        throw failures[failures.length - 1] ?? aggregateError;
    }
}

/**
 * 串行回退：先直连，失败才改走代理。
 *
 * 用于流式下载 —— 两个下载流同时开等于把带宽翻倍，得不偿失。
 */
async function requestSerial<T>(
    run: (client: AxiosInstance) => Promise<T>,
    context: string,
): Promise<T> {
    let directError: unknown;
    try {
        return await run(createUpdateClient(null));
    } catch (e) {
        directError = e;
    }

    logger.logInfo(`[updater] ${context} 直连失败，尝试改走本机代理`, {
        error: (directError as Error)?.message,
    });

    let discovered: { address: string | null; source: string };
    try {
        // 强制刷新发现缓存：代理软件可能刚刚才启动或切换端口
        discovered = await discoverLocalProxy(true);
    } catch (e) {
        logger.logError(`[updater] ${context} 代理发现失败`, e as Error);
        throw directError;
    }

    const endpoint = discovered.address
        ? parseProxyEndpoint(discovered.address)
        : null;
    if (!endpoint) {
        logger.logError(
            `[updater] ${context} 直连失败且未发现可用代理`,
            directError as Error,
        );
        throw directError;
    }

    try {
        const result = await run(createUpdateClient(endpoint));
        logger.logInfo(`[updater] ${context} 已通过代理访问成功`, {
            proxy: discovered.address,
            source: discovered.source,
        });
        return result;
    } catch (proxyError) {
        logger.logError(
            `[updater] ${context} 直连与代理均失败`,
            proxyError as Error,
        );
        throw proxyError;
    }
}
