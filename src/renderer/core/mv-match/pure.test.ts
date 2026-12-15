import test from "node:test";
import assert from "node:assert/strict";
import {
    MIN_DURATION_SCORE,
    MIN_TITLE_SCORE,
    MV_MATCH_THRESHOLD,
    MV_MATCH_WEIGHTS,
    mvArtistSimilarity,
    mvDurationScore,
    mvTextSimilarity,
    mvWrongVersionPenalty,
    normalizeMvText,
    pickBestMv,
    rankMvCandidates,
    scoreMvCandidate,
    type IMvSongLike,
} from "./pure.ts";

const song: IMvSongLike = {
    title: "Because I Love You",
    artist: "Shakin' Stevens",
    duration: 210,
};

test("权重与阈值契约：权重和为 1，阈值在合理区间", () => {
    const sum = Object.values(MV_MATCH_WEIGHTS).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
    assert.ok(MV_MATCH_THRESHOLD > 0.6 && MV_MATCH_THRESHOLD <= 1);
    assert.ok(MIN_TITLE_SCORE > 0.5 && MIN_TITLE_SCORE <= 1);
    assert.ok(MIN_DURATION_SCORE > 0 && MIN_DURATION_SCORE <= 0.5);
});

test("normalizeMvText：去括号、MV 装饰词与大小写", () => {
    assert.equal(normalizeMvText("《Because I Love You》(官方MV)"), "becauseiloveyou");
    assert.equal(normalizeMvText("Because I Love You [4K HD]"), "becauseiloveyou");
    assert.equal(normalizeMvText("Ｂｅｃａｕｓｅ Ｉ Ｌｏｖｅ Ｙｏｕ"), "becauseiloveyou");
    assert.equal(normalizeMvText(null), "");
});

test("mvTextSimilarity：完全相同、包含关系与完全不同", () => {
    assert.equal(mvTextSimilarity("Because I Love You", "Because I Love You"), 1);
    assert.equal(
        mvTextSimilarity("Because I Love You", "Because I Love You (官方MV)"),
        1,
    );
    assert.ok(mvTextSimilarity("Yesterday Once More", "Because I Love You") < 0.4);
    assert.equal(mvTextSimilarity("", "Because I Love You"), 0);
});

test("mvArtistSimilarity：多歌手写法、缺失给中性分", () => {
    assert.equal(mvArtistSimilarity("Shakin' Stevens", "Shakin' Stevens"), 1);
    assert.ok(
        mvArtistSimilarity("Shakin' Stevens", "全球典藏音乐 / Shakin' Stevens") >
            0.9,
    );
    assert.equal(mvArtistSimilarity("Shakin' Stevens", ""), 0.5);
});

test("mvDurationScore：允许 MV 片头片尾，差太远给低分", () => {
    assert.equal(mvDurationScore(210, 210), 1);
    assert.equal(mvDurationScore(210, 216), 1);
    assert.equal(mvDurationScore(210, 222), 0.9);
    assert.equal(mvDurationScore(210, 230), 0.7);
    assert.equal(mvDurationScore(210, 245), 0.4);
    assert.equal(mvDurationScore(210, 180), 0.4);
    assert.equal(mvDurationScore(210, 140), 0);
    // 插件把毫秒当秒写成 216000，归一化后与 216 秒等价
    assert.equal(mvDurationScore(210, 216000), 1);
    // 缺一边给中性分，不因缺数据一票否决
    assert.equal(mvDurationScore(210, undefined), 0.5);
    assert.equal(mvDurationScore(undefined, 210), 0.5);
});

test("mvWrongVersionPenalty：现场/翻唱/字幕/伴奏扣分，普通 MV 不扣", () => {
    assert.equal(mvWrongVersionPenalty({ title: "Because I Love You" }), 0);
    assert.ok(mvWrongVersionPenalty({ title: "Because I Love You (Live 现场版)" }) > 0);
    assert.ok(mvWrongVersionPenalty({ title: "Because I Love You 翻唱" }) > 0);
    assert.ok(mvWrongVersionPenalty({ title: "Because I Love You 字幕版" }) > 0);
    assert.ok(mvWrongVersionPenalty({ title: "Because I Love You 伴奏" }) > 0);
});

test("scoreMvCandidate：官方 MV 各维度都对 = 满分且可信", () => {
    const score = scoreMvCandidate(song, {
        title: "Because I Love You (官方MV)",
        artist: "Shakin' Stevens",
        duration: 216,
        isOfficialMv: true,
    });
    assert.equal(score.titleScore, 1);
    assert.equal(score.artistScore, 1);
    assert.equal(score.durationScore, 1);
    assert.equal(score.officialBonus, MV_MATCH_WEIGHTS.official);
    assert.equal(score.penalty, 0);
    assert.equal(score.score, 1);
    assert.equal(score.confident, true);
});

test("scoreMvCandidate：名字对但现场版 / 时长差太多 / 名字不对都不可信", () => {
    const live = scoreMvCandidate(song, {
        title: "Because I Love You (Live 现场版)",
        artist: "Shakin' Stevens",
        duration: 213,
    });
    assert.equal(live.confident, false);

    const longMv = scoreMvCandidate(song, {
        title: "Because I Love You (官方MV)",
        artist: "Shakin' Stevens",
        duration: 300,
        isOfficialMv: true,
    });
    assert.equal(longMv.durationScore, 0);
    assert.equal(longMv.confident, false);

    const wrongSong = scoreMvCandidate(song, {
        title: "Yesterday Once More",
        artist: "Carpenters",
        duration: 210,
        isOfficialMv: true,
    });
    assert.ok(wrongSong.titleScore < MIN_TITLE_SCORE);
    assert.equal(wrongSong.confident, false);
});

test("scoreMvCandidate：候选缺时长时靠名字/歌手/官方标记仍可自动匹配", () => {
    const score = scoreMvCandidate(song, {
        title: "Because I Love You (官方MV)",
        artist: "Shakin' Stevens",
        isOfficialMv: true,
    });
    assert.equal(score.durationScore, 0.5);
    assert.equal(score.confident, true);
    assert.ok(score.score >= MV_MATCH_THRESHOLD);
});

test("rankMvCandidates：按分数降序且同分按名字稳定排序", () => {
    const ranked = rankMvCandidates(song, [
        { title: "Yesterday Once More", artist: "Carpenters", duration: 210 },
        { title: "Because I Love You (官方MV)", artist: "Shakin' Stevens", duration: 216, isOfficialMv: true },
        { title: "Because I Love You (Live 现场版)", artist: "Shakin' Stevens", duration: 213 },
    ]);
    assert.equal(ranked.length, 3);
    assert.equal(ranked[0].item.isOfficialMv, true);
    assert.ok(ranked[0].score.score > ranked[1].score.score);
    assert.ok(ranked[1].score.score > ranked[2].score.score);
    assert.equal(rankMvCandidates(song, null).length, 0);
    const stable = rankMvCandidates(song, [
        { title: "B 歌", artist: "A", duration: 210 },
        { title: "A 歌", artist: "A", duration: 210 },
    ]);
    assert.equal(stable[0].item.title, "A 歌");
});

test("pickBestMv：最高分不可信时不自动选", () => {
    const good = rankMvCandidates(song, [
        { title: "Because I Love You (官方MV)", artist: "Shakin' Stevens", duration: 216, isOfficialMv: true },
    ]);
    assert.equal(pickBestMv(good)?.item.title, "Because I Love You (官方MV)");

    const bad = rankMvCandidates(song, [
        { title: "Yesterday Once More", artist: "Carpenters", duration: 210 },
    ]);
    assert.equal(pickBestMv(bad), null);
    assert.equal(pickBestMv([]), null);
});
