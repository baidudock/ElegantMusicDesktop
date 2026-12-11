/**
 * 代理转发的集成测试：起一个真实的 HTTP 服务，验证超时与错误语义。
 *
 * 这是本次修复的核心行为 —— 「上游挂死时必须自己收手」，
 * 纯函数测不出来，只能真起一个不响应的上游来验。
 *
 * node:test 能直接跑（不依赖 Electron）。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import type { AddressInfo } from "node:net";
import { forwardRequest } from "./index.ts";

/** 起一个测试用的上游服务 */
function startUpstream(
    handler: (
        req: http.IncomingMessage,
        res: http.ServerResponse,
    ) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
    const server = http.createServer(handler);
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as AddressInfo;
            resolve({
                url: `http://127.0.0.1:${port}/`,
                close: () =>
                    new Promise<void>((done) => {
                        server.closeAllConnections?.();
                        server.close(() => done());
                    }),
            });
        });
    });
}

/**
 * 起一个「假装是客户端」的 HTTP 服务，把转发进来的请求当成普通请求处理。
 *
 * 为什么不用假的对象：`forwardRequest` 内部会对响应做 `pipe`，
 * 那要求目标是真正的 Writable 流。假对象撑不住 `pipe`，
 * 所以这里起真服务、走真 socket —— 顺带把整条链路也验了。
 */
function startFakeClient(pluginHeaders: Record<string, string> = {}): Promise<{
    url: string;
    /** 最近一次收到的请求的响应状态与体 */
    result: { status: number; body: string; headers: Record<string, string> };
    close: () => Promise<void>;
}> {
    const result = { status: 0, body: "", headers: {} as Record<string, string> };
    const server = http.createServer((req, res) => {
        const url = new URL(req.url || "/", "http://localhost");
        const target = url.searchParams.get("target");
        forwardRequest(
            res,
            target || "",
            "GET",
            req.headers as Record<string, string>,
            pluginHeaders,
        );
        res.on("finish", () => {
            result.status = res.statusCode;
            result.headers = res.getHeaders() as Record<string, string>;
        });
        res.on("close", () => {
            result.status = res.statusCode;
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address() as AddressInfo;
            resolve({
                url: `http://127.0.0.1:${port}/proxy?target=`,
                result,
                close: () =>
                    new Promise<void>((done) => {
                        server.closeAllConnections?.();
                        server.close(() => done());
                    }),
            });
        });
    });
}

test("上游正常返回时状态码原样透传", async () => {
    const upstream = await startUpstream((_req, res) => {
        res.writeHead(200, { "Content-Type": "audio/mpeg" });
        res.end("audio-bytes");
    });
    const client = await startFakeClient();
    try {
        const target = encodeURIComponent(upstream.url);
        const response = await fetch(`${client.url}${target}`);
        const body = await response.text();

        assert.equal(response.status, 200);
        assert.equal(body, "audio-bytes");
    } finally {
        await client.close();
        await upstream.close();
    }
});

test("上游连接被拒时返回 502 Bad Gateway", async () => {
    // 先起一个服务再关掉，拿到一个必定连不上的端口
    const upstream = await startUpstream(() => {
        // 不写任何响应：起来之后立刻关掉，客户端必定连不上
    });
    const url = upstream.url;
    await upstream.close();

    const client = await startFakeClient();
    try {
        const target = encodeURIComponent(url);
        const response = await fetch(`${client.url}${target}`);
        const body = await response.text();

        assert.equal(response.status, 502);
        assert.equal(body, "Bad Gateway");
        assert.equal(
            response.headers.get("x-musicfree-proxy-error"),
            "bad-gateway",
        );
    } finally {
        await client.close();
    }
});

test("上游挂死不返回时，超时后返回 504 Gateway Timeout", async () => {
    // 起一个「接了连接但永不响应」的上游：这是最危险的情况 ——
    // 没有超时的话请求会无限期悬挂，占住容器里的连接。
    const upstream = await startUpstream(() => {
        // 什么都不做：连接保持，但不写响应头
    });
    const client = await startFakeClient();
    try {
        const target = encodeURIComponent(upstream.url);
        const startedAt = Date.now();
        const response = await fetch(`${client.url}${target}`);
        const body = await response.text();
        const elapsed = Date.now() - startedAt;

        assert.equal(response.status, 504);
        assert.equal(body, "Gateway Timeout");
        assert.equal(
            response.headers.get("x-musicfree-proxy-error"),
            "gateway-timeout",
        );
        // 关键是「有明确的结束时刻」—— 不能无限期挂着
        assert.ok(
            elapsed < 20000,
            `应该在超时后结束，实际用了 ${elapsed}ms`,
        );
    } finally {
        await client.close();
        await upstream.close();
    }
});

test("挂死的上游不会一直占着请求 —— 有明确的结束时刻", async () => {
    const upstream = await startUpstream(() => {
        // 永不响应
    });
    const client = await startFakeClient();
    try {
        const target = encodeURIComponent(upstream.url);
        const startedAt = Date.now();
        await fetch(`${client.url}${target}`);
        const elapsed = Date.now() - startedAt;

        assert.ok(
            elapsed < 20000,
            `应该在超时后很快结束，实际用了 ${elapsed}ms`,
        );
    } finally {
        await client.close();
        await upstream.close();
    }
});

test("上游 302 时由服务端跟随，最终 206 视频流保留原始请求头", async () => {
    const upstream = await startUpstream((req, res) => {
        if (req.url === "/redirect") {
            res.writeHead(302, { location: "/media" });
            res.end("redirecting");
            return;
        }
        // 跟随请求必须保留插件给的 Referer / UA 与浏览器带来的 Range，
        // 且 Host 要换成目标 CDN 域名（不是本地转发服务的域名）。
        res.writeHead(206, {
            "content-type": "video/mp4",
            "x-seen-referer": String(req.headers.referer || ""),
            "x-seen-range": String(req.headers.range || ""),
            "x-seen-ua": String(req.headers["user-agent"] || ""),
            "x-seen-host": String(req.headers.host || ""),
        });
        res.end("VIDE");
    });

    // 复用 helper：真起一个「客户端」服务走真实 socket，
    // forwardRequest 内部会对响应做 pipe，假对象撑不住。
    const client = await startFakeClient({
        referer: "https://www.bilibili.com/",
        "user-agent": "MusicFree-Proxy-Test",
    });

    try {
        const target = encodeURIComponent(`${upstream.url}redirect`);
        const resp = await fetch(`${client.url}${target}`, {
            headers: { range: "bytes=0-1023" },
        });
        assert.equal(resp.status, 206, "应拿到跟随后的 206，而不是 302");
        assert.equal(resp.headers.get("content-type"), "video/mp4");
        assert.equal(await resp.text(), "VIDE");
        assert.equal(
            resp.headers.get("x-seen-referer"),
            "https://www.bilibili.com/",
        );
        assert.equal(resp.headers.get("x-seen-range"), "bytes=0-1023");
        assert.equal(resp.headers.get("x-seen-ua"), "MusicFree-Proxy-Test");
        assert.equal(
            resp.headers.get("x-seen-host"),
            new URL(upstream.url).host,
        );
    } finally {
        await client.close();
        await upstream.close();
    }
});
