import assert from "node:assert";
import { describe, it } from "node:test";

import {
    buildCspHeaderValue,
    buildCspMetaTag,
    shouldApplyCsp,
} from "./csp.pure.ts";

/** 把 CSP 字符串拆成指令表，便于逐条断言 */
function parseCsp(value: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of value.split(";")) {
        const trimmed = part.trim();
        if (!trimmed) {
            continue;
        }
        const spaceIdx = trimmed.indexOf(" ");
        if (spaceIdx === -1) {
            out[trimmed] = "";
        } else {
            out[trimmed.slice(0, spaceIdx)] = trimmed.slice(spaceIdx + 1).trim();
        }
    }
    return out;
}

describe("shouldApplyCsp", () => {
    it("本地应用页面加 CSP", () => {
        assert.equal(
            shouldApplyCsp(
                "file:///D:/app/resources/app/.webpack/renderer/main_window/index.html#/main",
            ),
            true,
        );
        assert.equal(
            shouldApplyCsp("file:///C:/x/lrc_window/index.html"),
            true,
        );
    });

    it("外部请求不加 CSP（响应头由对端决定，不该改写）", () => {
        assert.equal(shouldApplyCsp("https://api.example.com/song"), false);
        assert.equal(shouldApplyCsp("http://playlistout.lengxiqwq.com/"), false);
        assert.equal(
            shouldApplyCsp("https://cdn.jsdelivr.net/gh/x/y.js"),
            false,
        );
    });

    it("file:// 下非 html 资源不加 CSP", () => {
        assert.equal(shouldApplyCsp("file:///D:/app/main_window/index.js"), false);
        assert.equal(shouldApplyCsp("file:///D:/app/main_window/index.css"), false);
    });

    it("空值与非法输入返回 false", () => {
        assert.equal(shouldApplyCsp(""), false);
        assert.equal(shouldApplyCsp(undefined as unknown as string), false);
    });

    it("带 query / hash 的 html 仍加 CSP", () => {
        assert.equal(
            shouldApplyCsp("file:///D:/app/main_window/index.html?x=1"),
            true,
        );
        assert.equal(
            shouldApplyCsp("file:///D:/app/main_window/index.html#/main/musicsheet"),
            true,
        );
    });
});

describe("buildCspHeaderValue", () => {
    const csp = buildCspHeaderValue();
    const directives = parseCsp(csp);

    it("script-src 只允许 self（这是 CSP 最核心的一条）", () => {
        assert.equal(directives["script-src"], "'self'");
    });

    it("script-src 不含 unsafe-eval / unsafe-inline", () => {
        assert.ok(!directives["script-src"].includes("unsafe-eval"));
        assert.ok(!directives["script-src"].includes("unsafe-inline"));
    });

    it("style-src 含 unsafe-inline（React style 属性 + 主题包 innerHTML 注入）", () => {
        assert.ok(directives["style-src"].includes("'self'"));
        assert.ok(directives["style-src"].includes("'unsafe-inline'"));
    });

    it("img-src 允许跨域（插件返回的封面 URL）", () => {
        assert.ok(directives["img-src"].includes("https:"));
        assert.ok(directives["img-src"].includes("http:"));
        assert.ok(directives["img-src"].includes("data:"));
        assert.ok(directives["img-src"].includes("blob:"));
    });

    it("media-src 允许跨域 + blob（本地文件转存）", () => {
        assert.ok(directives["media-src"].includes("https:"));
        assert.ok(directives["media-src"].includes("http:"));
        assert.ok(directives["media-src"].includes("blob:"));
    });

    it("connect-src 允许跨域（音源探测 / 听歌识曲 / LastFM）", () => {
        assert.ok(directives["connect-src"].includes("https:"));
        assert.ok(directives["connect-src"].includes("http:"));
        assert.ok(directives["connect-src"].includes("ws:"));
        assert.ok(directives["connect-src"].includes("wss:"));
    });

    it("frame-src 不为 none（主题包保留 iframe 能力）", () => {
        assert.ok(directives["frame-src"]);
        assert.notEqual(directives["frame-src"], "'none'");
    });

    it("object-src 为 none", () => {
        assert.equal(directives["object-src"], "'none'");
    });

    it("不含 frame-ancestors（meta 里无效，写了等于假防护）", () => {
        assert.equal(directives["frame-ancestors"], undefined);
        assert.ok(!csp.includes("frame-ancestors"));
    });

    it("worker-src 含 self（downloader / local-file-watcher 用本地 worker 脚本）", () => {
        assert.ok(directives["worker-src"].includes("'self'"));
    });

    it("default-src 为 self（基线收紧）", () => {
        assert.equal(directives["default-src"], "'self'");
    });

    it("刻意不含 upgrade-insecure-requests（会把插件写死的 http 接口升级导致失效）", () => {
        assert.equal(directives["upgrade-insecure-requests"], undefined);
        assert.ok(!csp.includes("upgrade-insecure-requests"));
    });

    it("每条指令以分号分隔且无空段", () => {
        for (const part of csp.split(";")) {
            assert.ok(part.trim().length > 0);
        }
    });

    it("不同资源类型产出一致的策略（当前四窗口策略相同）", () => {
        assert.equal(buildCspHeaderValue("style"), csp);
        assert.equal(buildCspHeaderValue("font"), csp);
        assert.equal(buildCspHeaderValue("image"), csp);
        assert.equal(buildCspHeaderValue("media"), csp);
    });
});

describe("buildCspMetaTag", () => {
    it("生成完整的 meta 标签", () => {
        const tag = buildCspMetaTag();
        assert.ok(tag.startsWith("<meta http-equiv=\"Content-Security-Policy\""));
        assert.ok(tag.endsWith("\">"));
        assert.ok(tag.includes("script-src 'self'"));
    });

    it("meta 的 content 与 buildCspHeaderValue 一致（单一来源）", () => {
        const tag = buildCspMetaTag();
        const m = tag.match(/content="([^"]*)"/);
        assert.ok(m);
        assert.equal(m[1], buildCspHeaderValue());
    });

    it("content 里不含双引号（否则会截断 HTML 属性）", () => {
        const m = buildCspMetaTag().match(/content="([^"]*)"/);
        assert.ok(m);
        assert.ok(!m[1].includes("\""));
        assert.ok(!m[1].includes("<"));
        assert.ok(!m[1].includes(">"));
    });
});
