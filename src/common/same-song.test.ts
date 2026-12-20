import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    MIN_CONFIRM_TITLE_SIMILARITY,
    MIN_TITLE_SIMILARITY,
    STRICT_CONFIRM_TITLE_SIMILARITY,
    STRICT_TITLE_SIMILARITY,
    SUSPICIOUS_DURATION_DIFF,
    SUSPICIOUS_DURATION_RATIO,
    artistSimilarity,
    isAutoAcceptable,
    isUserSelectable,
    normalizeForCompare,
    preserveOriginalIdentity,
    titleSimilarity,
    verifySameSong,
} from "./same-song.ts";

describe("阈值常量", () => {
    it("各档相似度阈值递减且落在 0..1", () => {
        assert.ok(STRICT_TITLE_SIMILARITY > STRICT_CONFIRM_TITLE_SIMILARITY);
        assert.ok(STRICT_CONFIRM_TITLE_SIMILARITY >= 0);
        assert.ok(STRICT_CONFIRM_TITLE_SIMILARITY <= 1);
    });

    it("可疑时长差阈值为正数秒", () => {
        assert.equal(SUSPICIOUS_DURATION_DIFF, 20);
        assert.ok(SUSPICIOUS_DURATION_DIFF > 0);
    });

    it("可疑时长比例阈值在 0~1 之间", () => {
        assert.ok(SUSPICIOUS_DURATION_RATIO > 0);
        assert.ok(SUSPICIOUS_DURATION_RATIO < 1);
    });
});

describe("normalizeForCompare", () => {
    it("剥尾部版本标注后归一（比较前必须先剥）", () => {
        assert.equal(normalizeForCompare("晴天 (Live)"), "晴天");
        assert.equal(normalizeForCompare("All I Want (feat. Bo Bruce)"), "alliwant");
    });

    it("转小写并去装饰符", () => {
        assert.equal(normalizeForCompare("  Yellow  "), "yellow");
    });

    it("空值返回空串", () => {
        assert.equal(normalizeForCompare(undefined), "");
        assert.equal(normalizeForCompare(null), "");
        assert.equal(normalizeForCompare(""), "");
    });
});

describe("titleSimilarity", () => {
    it("完全相同记 1，版本标注先剥再比", () => {
        assert.equal(titleSimilarity("晴天", "晴天"), 1);
        assert.equal(titleSimilarity("晴天 (Live)", "晴天"), 1);
        assert.equal(titleSimilarity("All I Want", "All I Want (feat. Bo Bruce)"), 1);
        assert.equal(titleSimilarity("虫儿飞", "虫儿飞 (DJ版)"), 1);
    });

    it("互为子串只记 0.9（Hotel California 与 Hotel Californian 是两首）", () => {
        assert.equal(titleSimilarity("Hotel California", "Hotel Californian"), 0.9);
    });

    it("明显不同的歌相似度低", () => {
        assert.equal(titleSimilarity("夜曲", "青花瓷") < 0.5, true);
        assert.equal(titleSimilarity("Hotel California", "Twinkle Twinkle Little Star") < 0.5, true);
    });
});

describe("artistSimilarity", () => {
    it("缺歌手不算矛盾", () => {
        assert.equal(artistSimilarity("", ""), 1);
        assert.equal(artistSimilarity("周杰伦", ""), 1);
        assert.equal(artistSimilarity("", "周杰伦"), 1);
    });

    it("多歌手写法取最像的一组", () => {
        assert.equal(artistSimilarity("Black Eyed Peas", "Various Artists / Black Eyed Peas") >= 0.9, true);
    });

    it("完全不同的歌手相似度低", () => {
        assert.equal(artistSimilarity("周杰伦", "Michael Jackson") < 0.6, true);
    });
});

describe("verifySameSong", () => {
    it("直接判定接口可独立调用（导出被直接断言）", () => {
        const r = verifySameSong(
            { title: "晴天", artist: "周杰伦" },
            { title: "晴天 (Live)", artist: "周杰伦" },
        );
        assert.equal(typeof r.verdict, "string");
        assert.equal(typeof r.titleScore, "number");
        assert.equal(typeof r.artistScore, "number");
        assert.equal(typeof r.reason, "string");
        assert.equal(["accept", "confirm", "reject"].includes(r.verdict), true);
    });

    it("歌名完全一致即接受（版本差异、歌手不同都不拦）", () => {
        const r = verifySameSong(
            { title: "虫儿飞", artist: "郑伊健" },
            { title: "虫儿飞 (DJ版)", artist: "DJ小白" },
        );
        assert.equal(r.verdict, "accept");
        assert.equal(isAutoAcceptable(r), true);
    });

    it("歌名一致、歌手一致、时长接近 —— 接受", () => {
        const r = verifySameSong(
            { title: "Autumn Leaves", artist: "Eric Clapton", duration: 285 },
            { title: "Autumn Leaves", artist: "Eric Clapton", duration: 288 },
        );
        assert.equal(r.verdict, "accept");
    });

    it("明显是另一首歌 —— 拒绝", () => {
        const r = verifySameSong(
            { title: "Moonlight Shadow", artist: "Maggie Reilly" },
            { title: "Hotel California", artist: "Eagles", duration: 302 },
        );
        assert.equal(r.verdict, "reject");
        assert.equal(isUserSelectable(r), false);
    });

    it("歌名接近但歌手对不上 —— 需人工确认，不自动换", () => {
        const r = verifySameSong(
            { title: "Hotel California", artist: "Eagles" },
            { title: "Hotel Californian", artist: "Someone Else" },
        );
        assert.equal(r.verdict, "confirm");
        assert.equal(isAutoAcceptable(r), false);
        assert.equal(isUserSelectable(r), true);
    });

    it("歌名高度相似、歌手不同 —— 接受（同一首歌的原唱/翻唱）", () => {
        const r = verifySameSong(
            { title: "起风了", artist: "买辣椒也用券" },
            { title: "起风了", artist: "吴青峰" },
        );
        assert.equal(r.verdict, "accept");
    });

    it("缺歌名 —— 拒绝（无法确认）", () => {
        const r = verifySameSong({ artist: "X" }, { artist: "Y" });
        assert.equal(r.verdict, "reject");
    });

    it("时长相差过大且歌名只是接近 —— 降到需确认", () => {
        const r = verifySameSong(
            { title: "起风了", artist: "买辣椒也用券", duration: 300 },
            { title: "起风了翻唱版", artist: "买辣椒也用券", duration: 60 },
        );
        assert.equal(r.verdict, "confirm");
    });

    it("同一首歌的不同演唱版本（时长差 40~54 秒）—— 放行，不打扰用户", () => {
        // 真实数据：《一剪梅》费玉清版与高胜美版
        const r = verifySameSong(
            { title: "一剪梅", artist: "费玉清", duration: 290 },
            { title: "一剪梅", artist: "高胜美", duration: 236 },
        );
        assert.equal(r.verdict, "accept");
    });

    it("比例悬殊的时长差仍然需确认", () => {
        const r = verifySameSong(
            { title: "起风了", artist: "A", duration: 300 },
            { title: "起风了", artist: "A", duration: 60 },
        );
        assert.equal(r.verdict, "confirm");
    });

    it("阈值常量自洽", () => {
        assert.equal(MIN_CONFIRM_TITLE_SIMILARITY < MIN_TITLE_SIMILARITY, true);
        assert.equal(MIN_TITLE_SIMILARITY <= STRICT_TITLE_SIMILARITY, true);
    });
});

describe("preserveOriginalIdentity —— 换源不改编名（用户底线）", () => {
    const original = {
        platform: "旧平台",
        id: "old-1",
        title: "起风了",
        artist: "买辣椒也用券",
        album: "旧专辑",
        duration: 300,
    };
    const replacement = {
        platform: "新平台",
        id: "new-2",
        title: "起风了 (Live)",
        artist: "某UP主",
        album: "别的专辑",
        duration: 305,
    };

    it("保留原曲歌名歌手专辑，只换 platform@id 与其它字段", () => {
        const merged = preserveOriginalIdentity(original, replacement);
        assert.equal(merged?.title, "起风了");
        assert.equal(merged?.artist, "买辣椒也用券");
        assert.equal(merged?.album, "旧专辑");
        assert.equal(merged?.platform, "新平台");
        assert.equal(merged?.id, "new-2");
        assert.equal(merged?.duration, 305);
    });

    it("原条目缺失时直接返回新条目", () => {
        const merged = preserveOriginalIdentity(null, replacement);
        assert.equal(merged?.title, "起风了 (Live)");
    });

    it("新条目缺失时返回 null", () => {
        assert.equal(preserveOriginalIdentity(original, null), null);
    });

    it("不修改传入的对象", () => {
        preserveOriginalIdentity(original, replacement);
        assert.equal(original.title, "起风了");
        assert.equal(replacement.title, "起风了 (Live)");
    });
});
