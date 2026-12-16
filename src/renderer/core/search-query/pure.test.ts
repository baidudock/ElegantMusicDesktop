import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { extractSearchQuery } from "./pure.ts";

describe("extractSearchQuery", () => {
    it("剥离画质 / 营销标签", () => {
        const r = extractSearchQuery("【无损高音质】夜曲");
        assert.equal(r.query, "夜曲");
        assert.equal(r.cleaned, true);
        assert.equal(r.original, "【无损高音质】夜曲");
    });

    it("剥离版本标注", () => {
        assert.equal(extractSearchQuery("起风了 (钢琴版)").query, "起风了");
        assert.equal(extractSearchQuery("稻香（Live版）").query, "稻香");
        assert.equal(extractSearchQuery("稻香 [Live]").query, "稻香");
    });

    it("剥离影视综艺标注（含内嵌书名号）", () => {
        assert.equal(
            extractSearchQuery("小幸运 (电视剧《夏至未至》插曲)").query,
            "小幸运",
        );
    });

    it("保留歌手名（实测剥离会降低命中率）", () => {
        assert.equal(extractSearchQuery("晴天 - 周杰伦").query, "晴天 - 周杰伦");
        assert.equal(extractSearchQuery("孤勇者 - 陈奕迅").query, "孤勇者 - 陈奕迅");
        assert.equal(extractSearchQuery("海阔天空 Beyond").query, "海阔天空 Beyond");
    });

    it("保留歌名内部的连字符", () => {
        assert.equal(
            extractSearchQuery("Crying in the Rain").query,
            "Crying in the Rain",
        );
        assert.equal(
            extractSearchQuery("Take-Me-Home").query,
            "Take-Me-Home",
        );
    });

    it("普通搜索词原样返回", () => {
        const r = extractSearchQuery("周杰伦");
        assert.equal(r.query, "周杰伦");
        assert.equal(r.cleaned, false);
        assert.deepEqual(r.removed, []);
    });

    it("英文歌名带括号内容时保守不动", () => {
        // 括号里不是已知标签词 → 不动，避免误伤
        assert.equal(extractSearchQuery("Hello (World)").query, "Hello (World)");
    });

    it("整句都是标签时保留原词（剥光反而搜不到）", () => {
        const r = extractSearchQuery("【无损高音质】");
        assert.equal(r.query, "【无损高音质】");
        assert.equal(r.cleaned, false);
    });

    it("空输入安全", () => {
        assert.equal(extractSearchQuery("").query, "");
        assert.equal(extractSearchQuery(null).query, "");
        assert.equal(extractSearchQuery(undefined).query, "");
        assert.equal(extractSearchQuery(123).query, "");
    });

    it("剥离后归一化多余空白", () => {
        const r = extractSearchQuery("  【高清】  夜曲  ");
        assert.equal(r.query, "夜曲");
    });

    it("记录被剥掉的标签", () => {
        const r = extractSearchQuery("【无损高音质】夜曲(钢琴版)");
        assert.equal(r.query, "夜曲");
        assert.ok(r.removed.length >= 2);
        assert.ok(r.removed.some((t) => t.includes("无损")));
    });

    it("多个标签同时出现", () => {
        assert.equal(
            extractSearchQuery("【4K高画质】夜曲(现场版)").query,
            "夜曲",
        );
    });

    it("带歌手与标签的组合", () => {
        const r = extractSearchQuery("【无损高音质】夜曲 - 周杰伦");
        assert.equal(r.query, "夜曲 - 周杰伦");
    });
});
