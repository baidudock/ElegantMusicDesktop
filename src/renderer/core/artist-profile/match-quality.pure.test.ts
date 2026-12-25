import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    ARTIST_MATCH_THRESHOLD,
    TRACK_TITLE_MATCH_THRESHOLD,
    TRACK_TITLE_STRICT_THRESHOLD,
    diceCoefficient,
    editDistanceAtMostOne,
    isArtistNameMatch,
    isExactArtistNameMatch,
    isItunesTrackMatch,
    isUpOwnerNameLike,
} from "./match-quality.pure.ts";

describe("diceCoefficient", () => {
    it("完全相同的串返回 1", () => {
        assert.equal(diceCoefficient("Idina Menzel", "Idina Menzel"), 1);
    });

    it("空串返回 0", () => {
        assert.equal(diceCoefficient("", "abc"), 0);
        assert.equal(diceCoefficient("abc", ""), 0);
    });

    it("无共同 bigram 时接近 0", () => {
        assert.ok(diceCoefficient("abcdef", "zyxwvut") < 0.2);
    });

    it("部分重合时介于 0 与 1 之间", () => {
        const v = diceCoefficient("同学们的音乐君", "蚂蚁同学们");
        assert.ok(v > 0 && v < 1, `期望 0<v<1，实际 ${v}`);
    });
});

describe("editDistanceAtMostOne", () => {
    it("相同返回 true", () => {
        assert.equal(editDistanceAtMostOne("abc", "abc"), true);
    });

    it("差一个字符返回 true", () => {
        assert.equal(editDistanceAtMostOne("abc", "abd"), true);
        assert.equal(editDistanceAtMostOne("abc", "ab"), true);
        assert.equal(editDistanceAtMostOne("ab", "abc"), true);
    });

    it("差两个及以上返回 false", () => {
        assert.equal(editDistanceAtMostOne("abc", "axy"), false);
        assert.equal(editDistanceAtMostOne("abc", "a"), false);
    });
});

describe("isArtistNameMatch", () => {
    it("完全相等放行", () => {
        assert.equal(isArtistNameMatch("Idina Menzel", "Idina Menzel"), true);
    });

    it("忽略大小写与空格", () => {
        assert.equal(isArtistNameMatch("IDINA MENZEL", "idina menzel"), true);
    });

    it("包含关系放行（官方全称形态）", () => {
        assert.equal(
            isArtistNameMatch("周杰倫 Jay Chou", "周杰倫"),
            true,
        );
        assert.equal(
            isArtistNameMatch("Idina Menzel", "Idina Menzel (Idina Menzel)"),
            true,
        );
    });

    it("繁简差异放行（只差一个字）", () => {
        assert.equal(isArtistNameMatch("周杰倫", "周杰伦"), true);
    });

    it("★ 拦下 iTunes 的模糊误匹配（本次缺陷本体）", () => {
        // 实测：查「同学们的音乐君」→ iTunes 返回「蚂蚁同学们」
        assert.equal(
            isArtistNameMatch("蚂蚁同学们", "同学们的音乐君"),
            false,
        );
    });

    it("无关歌手名被拦下", () => {
        assert.equal(isArtistNameMatch("Coldplay", "Beyonce"), false);
        assert.equal(isArtistNameMatch("Taylor Swift", "Adele"), false);
    });

    it("空串一律不匹配", () => {
        assert.equal(isArtistNameMatch("", "abc"), false);
        assert.equal(isArtistNameMatch("abc", ""), false);
    });

    it("阈值常量被单测直接断言", () => {
        assert.equal(ARTIST_MATCH_THRESHOLD, 0.55);
        assert.ok(ARTIST_MATCH_THRESHOLD > 0 && ARTIST_MATCH_THRESHOLD < 1);
    });
});

describe("isExactArtistNameMatch", () => {
    it("完全相等（归一化后）才为 true", () => {
        assert.equal(isExactArtistNameMatch("Natania", "Natania"), true);
        assert.equal(isExactArtistNameMatch("Natania", "natania"), true);
        assert.equal(isExactArtistNameMatch("  Natania  ", "Natania"), true);
        assert.equal(
            isExactArtistNameMatch("Idina Menzel", "Idina Menzel"),
            true,
        );
    });

    it("★ 同名实体不算精确匹配（「Natania Lalwani」≠「Natania」）", () => {
        // 宽松规则会判 true（包含关系），但这正是取到错人的原因
        assert.equal(isArtistNameMatch("Natania Lalwani", "Natania"), true);
        assert.equal(isExactArtistNameMatch("Natania Lalwani", "Natania"), false);
    });

    it("繁简差异不算精确匹配（交给宽松规则处理）", () => {
        assert.equal(isExactArtistNameMatch("周杰倫", "周杰伦"), false);
    });

    it("空串一律为 false", () => {
        assert.equal(isExactArtistNameMatch("", "abc"), false);
        assert.equal(isExactArtistNameMatch("abc", ""), false);
    });
});

describe("isUpOwnerNameLike", () => {
    it("★ 命中实测的 UP 主名", () => {
        assert.equal(isUpOwnerNameLike("同学们的音乐君"), true);
    });

    it("命中「XX的音乐」「XX的音乐台」形态", () => {
        assert.equal(isUpOwnerNameLike("飞翔的石头"), false);
        assert.equal(isUpOwnerNameLike("某某的音乐台"), true);
        assert.equal(isUpOwnerNameLike("某某的音乐频道"), true);
        assert.equal(isUpOwnerNameLike("某某歌单"), true);
        assert.equal(isUpOwnerNameLike("音乐放映台"), true);
    });

    it("命中「XX同学们」短昵称", () => {
        assert.equal(isUpOwnerNameLike("蚂蚁同学们"), true);
    });

    it("不误伤真实歌手名", () => {
        assert.equal(isUpOwnerNameLike("Idina Menzel"), false);
        assert.equal(isUpOwnerNameLike("Adele"), false);
        assert.equal(isUpOwnerNameLike("王菲"), false);
        assert.equal(isUpOwnerNameLike("Taylor Swift"), false);
        assert.equal(isUpOwnerNameLike("Michael Learns To Rock"), false);
        assert.equal(isUpOwnerNameLike("周杰伦"), false);
        assert.equal(isUpOwnerNameLike("Lady Gaga"), false);
    });

    it("空串不算噪声（表示没有歌手）", () => {
        assert.equal(isUpOwnerNameLike(""), false);
        assert.equal(isUpOwnerNameLike("   "), false);
        assert.equal(isUpOwnerNameLike(null), false);
        assert.equal(isUpOwnerNameLike(undefined), false);
    });

    it("「君」结尾但不含音乐语义的名字不判噪声", () => {
        // 「李君」这类真名不命中
        assert.equal(isUpOwnerNameLike("李君"), false);
    });
});

describe("isItunesTrackMatch", () => {
    it("常量契约", () => {
        assert.equal(TRACK_TITLE_MATCH_THRESHOLD, 0.6);
        assert.equal(TRACK_TITLE_STRICT_THRESHOLD, 0.75);
    });

    it("歌名与歌手都对得上 → 放行", () => {
        assert.equal(
            isItunesTrackMatch("Fix You", "Coldplay", {
                trackName: "Fix You",
                artistName: "Coldplay",
            }),
            true,
        );
        assert.equal(
            isItunesTrackMatch("Yesterday Once More", "Carpenters", {
                trackName: "Yesterday Once More (1991 Remix)",
                artistName: "Carpenters",
            }),
            true,
        );
    });

    it("歌手对不上 → 拒绝错配", () => {
        assert.equal(
            isItunesTrackMatch("Fix You", "Coldplay", {
                trackName: "Fix You",
                artistName: "Someone Else",
            }),
            false,
        );
        assert.equal(
            isItunesTrackMatch("Fix You", "Coldplay", {
                trackName: "Yellow",
                artistName: "Coldplay",
            }),
            false,
        );
    });

    it("歌手是 UP 主噪声 → 仅按严格标题相似度放行", () => {
        assert.equal(
            isItunesTrackMatch("Fix You", "同学们的音乐君", {
                trackName: "Fix You",
                artistName: "Coldplay",
            }),
            true,
        );
        assert.equal(
            isItunesTrackMatch("Fix You", "", {
                trackName: "Fix You (Live)",
                artistName: "Coldplay",
            }),
            false,
        );
        assert.equal(isItunesTrackMatch("Fix You", "", null), false);
    });
});
