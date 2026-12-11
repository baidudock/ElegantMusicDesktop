/**
 * 音源代理。
 *
 * 桌面版里这个功能由 `res/.service/request-forwarder.js` 承担 ——
 * 一个 fork 出来的独立 Node 进程，监听 127.0.0.1:52735，
 * 渲染进程用 `?url=&method=&headers=` 拼地址。
 *
 * Web 版把它搬进服务端本体（同一个 HTTP server 的一个路由），
 * 好处是**同源**：浏览器的 <audio>/<video>/hls.js 直接引用，
 * 既不用触发 CORS 预检，也能带上插件给的请求头（MV 普遍要 Referer）。
 */

import http from "http";
import https from "https";
import net from "net";
import {
    classifyProxyFailure,
    filterProxyResponseHeaders,
    PROXY_FAILURE_MESSAGE,
    PROXY_FAILURE_STATUS,
    PROXY_FIRST_BYTE_TIMEOUT_MS,
    PROXY_TIMEOUT_MS,
    resolveProxyTimeout,
} from "./pure.ts";
// 类型只能用 type 导入：Node 的 ESM 运行时没有类型信息，
// 值导入会报 "does not provide an export named"
import type { ProxyFailureKind } from "./pure.ts";

/**
 * 域名白名单。
 *
 * 这是一个对外开放的转发口，不加限制就等于替别人做代理（SSRF）。
 * 用 MUSICFREE_PROXY_ALLOWLIST 指定逗号分隔的域名后缀（如 "music.163.com,y.qq.com"）；
 * 不设置时放行全部，但会在启动时打一条醒目的日志提醒。
 */
const allowList = (process.env.MUSICFREE_PROXY_ALLOWLIST || "")
    .split(",")
    .map((it) => it.trim().toLowerCase())
    .filter(Boolean);

/**
 * 这个地址能不能走代理。
 *
 * @param list 白名单（域名后缀）。默认读环境变量；
 *   传参是为了能单测 —— 环境变量在模块求值时就固定了，改不动。
 */
export function isProxyAllowed(url: string, list = allowList): boolean {
    if (!list.length) {
        return true;
    }
    try {
        const host = new URL(url).hostname.toLowerCase();
        return list.some((suffix) => host === suffix || host.endsWith("." + suffix));
    } catch {
        return false;
    }
}

function safeParse(data: string | null): Record<string, string> {
    if (!data) {
        return {};
    }
    try {
        return JSON.parse(data) || {};
    } catch {
        return {};
    }
}

/**
 * 浏览器带来的头不能原样转给上游：
 * 逐跳头（connection 之类）会让连接复用出问题，
 * 而 referer / origin / cookie 是浏览器的，泄露出去没意义。
 *
 * 但**插件自己给的请求头必须原样保留** —— QQ 音乐的音源要
 * `referer: https://y.qq.com/` 才不会被 CDN 拒掉。
 * 所以过滤只作用于浏览器那一层，插件的头在后面覆盖。
 */
const blockedHeaders = new Set([
    "connection",
    "keep-alive",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "origin",
    "cookie",
    "referer",
    "sec-fetch-dest",
    "sec-fetch-mode",
    "sec-fetch-site",
    "sec-fetch-user",
    "sec-ch-ua",
    "sec-ch-ua-mobile",
    "sec-ch-ua-platform",
]);

function pickForwardHeaders(
    headers: Record<string, string>,
): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (!blockedHeaders.has(key.toLowerCase())) {
            result[key] = value;
        }
    }
    return result;
}

/**
 * 构造转发给上游的请求参数。
 *
 * 两个容易踩的坑都在这儿：
 *
 * 1. **Host 必须是目标域名**。
 *    上游 CDN 靠 Host 路由，发成本站域名会 404；
 *    更要命的是 Node 的 TLS 证书校验会拿 Host 头的值去比对证书 altnames ——
 *    用本站域名（比如 musicfree-web.onrender.com）会直接
 *    `ERR_TLS_CERT_ALTNAME_INVALID`，代理变成 500。
 * 2. **SNI 要用目标域名**，同理。
 */
export function buildForwardOptions(
    url: string,
    method: string,
    browserHeaders: Record<string, string>,
    pluginHeaders: Record<string, string> = {},
): {
        method: string;
        headers: Record<string, string>;
        servername?: string;
    } {
    const target = new URL(url);
    return {
        method,
        headers: {
            // 浏览器那一层：去掉逐跳头和本地信息
            ...pickForwardHeaders(browserHeaders),
            // 插件那一层：原样保留（referer 之类全靠它）
            ...pluginHeaders,
            // Host / SNI 一律用目标域名，放在最后覆盖
            host: target.host,
        },
        // IP 形式的地址不能设 SNI
        ...(net.isIP(target.hostname) ? {} : { servername: target.hostname }),
    };
}

/** 跟随上游 3xx 的最大跳数，防止 Location 循环把连接占死 */
export const MAX_PROXY_REDIRECTS = 5;

/**
 * 把请求转发到目标地址，响应原样回给客户端。
 *
 * ## 超时为什么必须有
 *
 * 上游半开（连上了但迟迟不返回数据）时，`req` 既不触发 error 也不触发 response，
 * 请求会**无限期悬挂**。桌面版的转发器也有这个问题，但它只监听 127.0.0.1；
 * Web 版把它搬进了公网容器，一个挂起的请求就会占住连接与文件描述符，
 * 攒够之后新连接建立不起来 —— 网关拿到连接失败，用户看到的是 502。
 *
 * 所以这里加两段超时：
 * - **建连超时**（`PROXY_TIMEOUT_MS`）：DNS + TCP + TLS 全程
 * - **首字节超时**（`PROXY_FIRST_BYTE_TIMEOUT_MS`）：连上后多久拿不到响应头
 *
 * ## 错误语义
 *
 * 转发失败不再一律 500，而是区分：
 * - `502 Bad Gateway`：上游没接住（连接被拒、DNS 失败、TLS 失败）
 * - `504 Gateway Timeout`：上游接住了但没在时间内给数据
 *
 * 这样日志里能一眼分清「本服务返回的 502」和「网关返回的 502」——
 * 前者是上游音源的问题，后者是实例本身不可达，根因完全不同。
 *
 * @param browserHeaders 浏览器发过来的头（会被过滤掉逐跳头与本地信息）
 * @param pluginHeaders  插件给的请求头（原样保留，QQ 音乐的 referer 靠它）
 * @param timeoutMs      这次转发的总超时上限
 * @param redirectCount  已跟随的 3xx 跳数（内部递归使用）
 */
export function forwardRequest(
    clientRes: http.ServerResponse,
    url: string,
    method: string,
    browserHeaders: Record<string, string>,
    pluginHeaders: Record<string, string> = {},
    timeoutMs: number = PROXY_TIMEOUT_MS,
    redirectCount = 0,
) {
    const options = buildForwardOptions(url, method, browserHeaders, pluginHeaders);
    const totalTimeout = resolveProxyTimeout(timeoutMs);

    const protocol = url.startsWith("https") ? https : http;

    /** 是不是我们自己触发的超时 —— 与真正的上游故障区分开 */
    let timedOut = false;
    /** 响应是否已经写过 —— 避免重复 writeHead 抛 ERR_HTTP_HEADERS_SENT */
    let responded = false;

    /**
     * 两个计时器放在对象里持有。
     *
     * 用对象而不是两个 `let`：响应回调（在 `protocol.request` 里注册）
     * 需要在**声明之前**就能引用它们，而 `let` 单独声明再赋值
     * 会被 lint 判成 prefer-const。放对象里就没有这个矛盾。
     */
    const timers: {
        connect?: NodeJS.Timeout;
        firstByte?: NodeJS.Timeout;
    } = {};

    /** 撤掉两个计时器 —— 拿到响应头、出错、客户端断开时都要调 */
    const clearTimers = () => {
        if (timers.connect) {
            clearTimeout(timers.connect);
        }
        if (timers.firstByte) {
            clearTimeout(timers.firstByte);
        }
    };

    const failClient = (kind: ProxyFailureKind, detail?: string) => {
        if (responded || clientRes.headersSent) {
            return;
        }
        responded = true;
        const status = PROXY_FAILURE_STATUS[kind];
        const message = PROXY_FAILURE_MESSAGE[kind];
        clientRes.writeHead(status, {
            "Content-Type": "text/plain; charset=utf-8",
            "X-MusicFree-Proxy-Error": kind,
        });
        clientRes.end(message);
        if (detail) {
            console.error(`[proxy] ${kind}: ${detail}`);
        }
    };

    const req = protocol.request(url, options, (targetRes) => {
        // 拿到响应头 = 上游接住了，两段计时器都用不上了
        clearTimers();

        if (responded) {
            // 理论上不会走到：失败分支已经写过响应
            targetRes.destroy();
            return;
        }

        const status = targetRes.statusCode ?? 0;
        const location = targetRes.headers.location;

        // 与桌面转发器同理：B 站 CDN 会把流地址 302 到备用线路，
        // 浏览器自己跟随会丢掉插件给的 Referer / UA 而被 CDN 拒掉。
        // 因此由服务端跟随，复用原始请求头（含 Range），最终响应才回给客户端。
        if (status >= 300 && status < 400 && location && redirectCount < MAX_PROXY_REDIRECTS) {
            targetRes.resume(); // 丢掉 3xx 的 body
            let nextUrl: string | null = null;
            try {
                nextUrl = new URL(location, url).toString();
            } catch {
                // 非法 Location 按原样透传，不要吞掉错误
            }
            if (nextUrl) {
                clientRes.off("close", onClientClose);
                return forwardRequest(
                    clientRes,
                    nextUrl,
                    method,
                    browserHeaders,
                    pluginHeaders,
                    timeoutMs,
                    redirectCount + 1,
                );
            }
        }

        responded = true;
        // 剥掉 set-cookie 与逐跳头：上游的第三方统计 cookie 不该写进我们的域，
        // 逐跳头转发给客户端也没有意义（见 pure.ts 的说明）
        clientRes.writeHead(
            status,
            filterProxyResponseHeaders(targetRes.headers),
        );
        targetRes.pipe(clientRes, { end: true });

        // 上游中途断开时 pipe 不会把错误传给客户端响应，
        // 客户端会一直挂着等一个永远不来的结尾。
        targetRes.on("error", (error) => {
            console.error("Error forwarding response:", error);
            clientRes.destroy();
        });

        clientRes.on("close", () => {
            targetRes.destroy();
        });
    });

    // 建连超时：DNS / TCP / TLS 全程的上限
    timers.connect = setTimeout(() => {
        timedOut = true;
        req.destroy(new Error("upstream connect timeout"));
    }, totalTimeout);

    // 首字节超时：连上了但对方不吭声（半开连接）
    timers.firstByte = setTimeout(() => {
        timedOut = true;
        req.destroy(new Error("upstream first byte timeout"));
    }, Math.min(PROXY_FIRST_BYTE_TIMEOUT_MS, totalTimeout));

    req.on("error", (error) => {
        clearTimers();
        const kind = classifyProxyFailure(error, timedOut);
        failClient(kind, error instanceof Error ? error.message : String(error));
    });

    // 客户端先走了就把上游也断掉，同时撤掉计时器 ——
    // 否则没人等的请求还会占着定时器直到超时。
    // 具名是为了跟随 3xx 递归时摘掉本层监听，避免层层累积。
    function onClientClose() {
        clearTimers();
        req.destroy();
    }
    clientRes.on("close", onClientClose);

    req.end();
}

export function handleProxyRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    timeoutMs: number = PROXY_TIMEOUT_MS,
) {
    // 请求路径是 /api/proxy?url=...&method=...&headers=...
    const query = new URL(req.url || "/", "http://localhost").searchParams;
    const url = query.get("url");
    const method = query.get("method") || "GET";
    const headers = safeParse(query.get("headers"));

    if (!url) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Bad Request: Missing URL");
        return;
    }

    if (!isProxyAllowed(url)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden: host not allowed");
        return;
    }

    // 只转发 GET：媒体流是 GET；POST 之类交给插件自己发（服务端直连，没有跨域问题）
    if (req.method !== "GET") {
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Only GET requests are allowed");
        return;
    }

    forwardRequest(
        res,
        url,
        method,
        // 浏览器的头：过滤掉逐跳头与本地信息（referer/origin/cookie）
        req.headers as Record<string, string>,
        // 插件自己给的头：原样保留 —— QQ 音乐的音源要 referer 才不会被 CDN 拒
        headers as Record<string, string>,
        timeoutMs,
    );
}
