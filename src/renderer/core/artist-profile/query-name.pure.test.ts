import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildQueryNameCandidates,
    splitParenParts,
    stripAccents,
    hasLatin,
} from "./query-name.pure.ts";

describe("splitParenParts", () => {
    it("拆出全角括号内的内容与括号外内容", () => {
        const r = splitParenParts("伊莲（Hélène Rollès）");
        assert.deepEqual(r.inner, ["Hélène Rollès"]);
        assert.equal(r.outer, "伊莲");
    });

    it("支持半角方括号与尖括号", () => {
        assert.deepEqual(splitParenParts("Artist [Remastered]").inner, [
            "Remastered",
        ]);
        assert.deepEqual(splitParenParts("歌名《原版》").inner, ["原版"]);
    });

    it("无括号时 inner 为空、outer 为原串", () => {
        const r = splitParenParts("Coldplay");
        assert.deepEqual(r.inner, []);
        assert.equal(r.outer, "Coldplay");
    });

    it("空值与非字符串返回空结构", () => {
        assert.deepEqual(splitParenParts(""), { inner: [], outer: "" });
        assert.deepEqual(splitParenParts(null), { inner: [], outer: "" });
    });
});

describe("stripAccents", () => {
    it("去掉拉丁字母的重音符号", () => {
        assert.equal(stripAccents("Hélène Rollès"), "Helene Rolles");
        assert.equal(stripAccents("Björk"), "Bjork");
        assert.equal(stripAccents("Sigur Rós"), "Sigur Ros");
    });

    it("中文与无重音文本不变", () => {
        assert.equal(stripAccents("周杰伦"), "周杰伦");
        assert.equal(stripAccents("Coldplay"), "Coldplay");
    });

    it("空值返回空串", () => {
        assert.equal(stripAccents(""), "");
        assert.equal(stripAccents(null), "");
    });
});

describe("hasLatin", () => {
    it("识别含拉丁字母的字符串", () => {
        assert.equal(hasLatin("Hélène Rollès"), true);
        assert.equal(hasLatin("Coldplay"), true);
        assert.equal(hasLatin("周杰伦"), false);
        assert.equal(hasLatin(""), false);
    });
});

describe("buildQueryNameCandidates", () => {
    it("真实案例：伊莲（Hélène Rollès）拆出可检索候选", () => {
        const c = buildQueryNameCandidates("伊莲（Hélène Rollès）");
        assert.equal(c[0], "伊莲（Hélène Rollès）");
        assert.ok(c.includes("Hélène Rollès"), "应包含括号内正名");
        assert.ok(c.includes("伊莲"), "应包含括号外中文名");
        assert.ok(c.includes("Helene Rolles"), "应包含去重音拉丁名");
        // 顺序：原名 → 括号内 → 括号外 → 去重音
        assert.deepEqual(c, [
            "伊莲（Hélène Rollès）",
            "Hélène Rollès",
            "伊莲",
            "Helene Rolles",
        ]);
    });

    it("普通歌手名只有一个候选", () => {
        assert.deepEqual(buildQueryNameCandidates("Coldplay"), ["Coldplay"]);
    });

    it("去重：括号内外相同时不重复", () => {
        const c = buildQueryNameCandidates("Coldplay (Coldplay)");
        assert.deepEqual(c, ["Coldplay (Coldplay)", "Coldplay"]);
    });

    it("多组括号都被拆出", () => {
        const c = buildQueryNameCandidates("A (B) 中文 (D)");
        assert.ok(c.includes("B"));
        assert.ok(c.includes("D"));
    });

    it("空值与空白返回空数组", () => {
        assert.deepEqual(buildQueryNameCandidates(""), []);
        assert.deepEqual(buildQueryNameCandidates("   "), []);
        assert.deepEqual(buildQueryNameCandidates(null), []);
        assert.deepEqual(buildQueryNameCandidates(undefined), []);
    });

    it("中文名不会产生去重音变体", () => {
        const c = buildQueryNameCandidates("周杰伦");
        assert.deepEqual(c, ["周杰伦"]);
    });

    it("clean 偏好：干净名优先（原名兜底）", () => {
        const c = buildQueryNameCandidates("伊莲（Hélène Rollès）", "clean");
        assert.equal(c[0], "伊莲");
        assert.ok(c.includes("Hélène Rollès"));
        assert.ok(c.includes("伊莲（Hélène Rollès）"));
    });

    it("clean 偏好：无括号时与 raw 结果一致", () => {
        assert.deepEqual(
            buildQueryNameCandidates("周杰伦", "clean"),
            buildQueryNameCandidates("周杰伦", "raw"),
        );
    });
});
