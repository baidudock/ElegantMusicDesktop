import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildExtractUrl,
    buildWikiLink,
    lookupWikiSummary,
    WIKIPEDIA_API_BASE,
    WIKIPEDIA_EN_API_BASE,
    WIKIPEDIA_UA,
    type WikiGet,
} from "./wikipedia.ts";

describe("buildExtractUrl", () => {
    it("构造摘要查询 URL（含 exintro/explaintext）", () => {
        const url = buildExtractUrl("周杰伦", "zh");
        assert.ok(url.startsWith(WIKIPEDIA_API_BASE));
        assert.ok(url.includes("prop=extracts"));
        assert.ok(url.includes("exintro=1"));
        assert.ok(url.includes("explaintext=1"));
        assert.ok(url.includes("redirects=1"));
        assert.ok(url.includes(`titles=${encodeURIComponent("周杰伦")}`));
    });

    it("英文站用不同域名", () => {
        assert.ok(buildExtractUrl("Coldplay", "en").startsWith(WIKIPEDIA_EN_API_BASE));
    });
});

describe("buildWikiLink", () => {
    it("构造原文链接，空格转下划线", () => {
        assert.equal(
            buildWikiLink("Jay Chou", "en"),
            "https://en.wikipedia.org/wiki/Jay_Chou",
        );
        assert.ok(buildWikiLink("周杰伦", "zh").startsWith("https://zh.wikipedia.org/wiki/"));
    });
});

describe("lookupWikiSummary", () => {
    it("命中时返回摘要与原文链接", async () => {
        const get: WikiGet = async () => ({
            query: {
                pages: {
                    "-1": {
                        title: "周杰倫",
                        extract: "周杰倫（英語：Jay Chou，1979年1月18日—），臺灣男歌手。",
                    },
                },
            },
        });
        const r = await lookupWikiSummary(get, "周杰伦", "zh");
        assert.equal(r?.title, "周杰倫");
        assert.ok(r?.summary.includes("臺灣男歌手"));
        assert.ok(r?.link?.includes("zh.wikipedia.org"));
    });

    it("页面无摘要时返回 null", async () => {
        const get: WikiGet = async () => ({
            query: { pages: { "-1": { title: "X", extract: "" } } },
        });
        assert.equal(await lookupWikiSummary(get, "X", "zh"), null);
    });

    it("空标题不发请求返回 null", async () => {
        let called = 0;
        const get: WikiGet = async () => {
            called++;
            return {};
        };
        assert.equal(await lookupWikiSummary(get, "  ", "zh"), null);
        assert.equal(called, 0);
    });

    it("网络失败返回 null（降级）", async () => {
        const get: WikiGet = async () => {
            throw new Error("network");
        };
        assert.equal(await lookupWikiSummary(get, "周杰伦", "zh"), null);
    });

    it("使用符合维基要求的 User-Agent", async () => {
        let headers: Record<string, string> = {};
        const get: WikiGet = async (_url, h) => {
            headers = h;
            return { query: { pages: { "-1": { title: "A", extract: "x" } } } };
        };
        await lookupWikiSummary(get, "A", "zh");
        assert.equal(headers["User-Agent"], WIKIPEDIA_UA);
        assert.ok(headers["User-Agent"].includes("+https://"));
    });
});
