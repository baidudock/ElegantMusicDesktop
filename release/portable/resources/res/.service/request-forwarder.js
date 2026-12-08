const http = require("http");
const https = require("https");


const defaultPort = 52735;
const maxRetries = 20;

let retryCount = 0;

function forwardRequest(clientRes, url, method, headers) {

    // 确保 host 正确
    let host = headers?.host;

    if (!host || host.includes("localhost") || host.includes("127.0.0.1")) {
        // 如果没有提供 host，且是本地请求，则使用目标 URL 的主机名
        host = new URL(url).host;
    }

    const options = {
        method: method,
        headers: {
            ...(headers || {}),
            host, // 确保目标主机名正确
        },
    };

    const protocol = url.startsWith("https") ? https : http;

    const req = protocol.request(url, options, (targetRes) => {
        // 将目标响应的状态码和头部转发到客户端
        // webSecurity:true 后，渲染进程的 fetch 必须拿到允许跨源的响应头。
        // 上游 CDN 自带的 ACAO 可能是具体域名（不含 file:// 的 null origin），
        // 直接透传会让转发响应被 Chromium 拒绝，因此本机 CORS 头最后覆盖。
        clientRes.writeHead(targetRes.statusCode, {
            ...targetRes.headers,
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "Range, Content-Type, Authorization, User-Agent, Referer",
            "access-control-allow-methods": "GET, POST, OPTIONS",
        });

        // 将目标响应的数据流转发到客户端
        targetRes.pipe(clientRes, {
            end: true,
        });

        // 上游中途断开时，pipe 不会把错误传给客户端响应，
        // 客户端就会一直挂着等一个永远不来的结尾（body 少了 content-length 那么多字节）。
        // 这里主动断开，让客户端立刻看到「传输中断」而不是无声卡住。
        targetRes.on("error", (error) => {
            console.error("Error forwarding response:", error);
            clientRes.destroy();
        });

        // 客户端先走了就把上游也断掉，避免白流一整首
        clientRes.on("close", () => {
            targetRes.destroy();
        });
    });

    req.on("error", (error) => {
        console.error("Error forwarding request:", error);
        clientRes.writeHead(500, { "Content-Type": "text/plain" });
        clientRes.end("Internal Server Error");
    });

    // 结束目标请求
    req.end();
}


function safeParse(data) {
    try {
        return JSON.parse(data) || {};
    } catch (e) {
        return {};
    }
}


function startServer(port) {

    // 创建一个 HTTP 服务器
    const server = http.createServer((req, res) => {
        // webSecurity:true 后渲染进程的 fetch 是跨源的，所有响应（含 4xx/5xx）
        // 都要带 CORS 头，否则错误被 Chromium 吞成笼统的网络失败，难以排障。
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Headers", "Range, Content-Type, Authorization, User-Agent, Referer");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");

        // 带 Range 等自定义头的 fetch 会先发 OPTIONS 预检，必须在方法白名单
        // 之前放行，否则预检被 405 拒绝导致正式请求永不发生。
        if (req.method === "OPTIONS") {
            res.setHeader("Access-Control-Max-Age", "86400");
            res.writeHead(204);
            return res.end();
        }

        if (req.method !== "GET") {
            res.writeHead(405, { "Content-Type": "text/plain" });
            return res.end("Only GET requests are allowed");
        }

        if (req.url === "/heartbeat") {
            res.writeHead(200, { "Content-Type": "text/plain" });
            return res.end("OK");
        }

        const query = new URLSearchParams(req.url.slice(1));


        const url = query.get("url");
        const method = query.get("method") || "GET"; // 默认使用 GET 方法
        const headers = safeParse(query.get("headers"));

        if (!url) {
            res.writeHead(400, { "Content-Type": "text/plain" });
            return res.end("Bad Request: Missing URL");
        }

        forwardRequest(res, url, method, {
            ...(req.headers || {}),
            ...(headers || {})
        });
    });

    server.listen(port, () => {
        process.send?.({
            type: "port",
            port
        });
        console.log(`Proxy server is running on http://localhost:${port}`);
    });

    server.on("error", (err) => {
        console.error("Server error:", err);
        if (retryCount < maxRetries) {
            retryCount++;
            const newPort = port + 1; // 尝试下一个端口
            console.log(`Retrying on port: ${newPort} (attempt ${retryCount})`);
            startServer(newPort);
        } else {
            process.send?.({ type: "error", error: "Max retries reached" });
        }
    })
}


startServer(defaultPort);
