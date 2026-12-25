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
    mvTitleMentionsArtist,
    mvTitleMentionsSong,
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
    assert.ok(MIN_DURATION_SCORE > 0 && MIN_DURATION_SCORE <= 0.9);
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

test("mvTitleMentionsArtist：认「标题里出现歌曲歌手名」这一路", () => {
    assert.equal(
        mvTitleMentionsArtist(
            "Shakin' Stevens",
            "Because I Love You - Shakin' Stevens",
        ),
        true,
    );
    assert.equal(
        mvTitleMentionsArtist("Shakin' Stevens", "Yesterday Once More"),
        false,
    );
    // 单字歌手/单字标题不做包含判断，避免「王」把一堆标题误判成命中
    assert.equal(mvTitleMentionsArtist("王", "我爱王"), false);
    assert.equal(mvTitleMentionsArtist("王菲", "王"), false);
    // 歌手缺失时无从判断
    assert.equal(mvTitleMentionsArtist("", "Because I Love You"), false);
});

test("mvTitleMentionsSong：歌名要作为一个完整的词出现", () => {
    // B 站 MV 标题普遍带前缀后缀，三字歌名会被 bigram 稀释
    assert.equal(
        mvTitleMentionsSong(
            "孤勇者",
            "「陈奕迅」新歌《孤勇者》Mv",
        ),
        true,
    );
    assert.equal(mvTitleMentionsSong("孤勇者", "陈奕迅-孤勇者"), true);
    assert.equal(mvTitleMentionsSong("孤勇者", "孤勇者 陈奕迅"), true);
    assert.equal(
        mvTitleMentionsSong(
            "孤勇者",
            "【4K/HDR珍藏】陈奕迅《孤勇者》，谁说站在光里的才算英雄？",
        ),
        true,
    );
    // 歌名只是更长词的一部分 → 不算命中
    assert.equal(mvTitleMentionsSong("孤勇者", "孤勇者2 全集"), false);
    assert.equal(
        mvTitleMentionsSong("Because I Love You", "Yesterday Once More"),
        false,
    );
    // 单字歌名不做匹配
    assert.equal(mvTitleMentionsSong("爱", "我爱王菲"), false);
});

test("scoreMvCandidate：候选自称是别的歌手 → 一票否决", () => {
    // 「爱你」很多歌手都唱过：歌名 + 时长 + 官方标记全中，
    // 但候选写明了自己是王心凌，就不能当成 Beyond 的 MV 自动播
    const mismatch = scoreMvCandidate(
        { title: "爱你", artist: "Beyond", duration: 215 },
        {
            title: "【4K修复】王心凌 - 《爱你》MV 超清修补",
            artist: "狸子酒_perry",
            duration: 217,
            isOfficialMv: true,
        },
    );
    assert.equal(mismatch.artistMismatch, true);
    assert.ok(mismatch.score >= MV_MATCH_THRESHOLD);
    assert.equal(mismatch.confident, false);

    // 候选没写歌手 → 中性，不算矛盾
    const anonymous = scoreMvCandidate(
        { title: "孤勇者", artist: "陈奕迅", duration: 284 },
        {
            title: "「陈奕迅」新歌《孤勇者》Mv",
            duration: 274,
            isOfficialMv: true,
        },
    );
    assert.equal(anonymous.artistMismatch, false);
    assert.equal(anonymous.confident, true);
});

test("scoreMvCandidate：时长缺失不否决，时长明显不符则否决", () => {
    // 两边都有时长且差 22s → 时长分 0.4，压到闸门之下
    const wrongLength = scoreMvCandidate(
        { title: "孤勇者", artist: "陈奕迅", duration: 284 },
        {
            title: "【英雄联盟】陈奕迅《孤勇者》全球首唱SHOW",
            artist: "英雄联盟",
            duration: 312,
            isOfficialMv: true,
        },
    );
    assert.equal(wrongLength.durationScore, 0.4);
    assert.equal(wrongLength.confident, false);

    // 时长缺失 → 中性分，但不参与闸门
    const noDuration = scoreMvCandidate(song, {
        title: "Because I Love You (官方MV)",
        artist: "Shakin' Stevens",
        isOfficialMv: true,
    });
    assert.equal(noDuration.durationScore, 0.5);
    assert.equal(noDuration.confident, true);
});

test("scoreMvCandidate：候选 artist 是 UP 主名时靠标题里的歌手名拿分", () => {
    // B 站 MV 插件把 artist 填成 UP 主名，与歌曲歌手不同源；
    // 标题里写着歌手名才是插件自己认过的同一首歌证据。
    const mv = scoreMvCandidate(song, {
        title: "Because I Love You - Shakin' Stevens (Official Music Video)",
        artist: "音乐FM",
        duration: 225,
        isOfficialMv: true,
    });
    assert.equal(mv.artistFromTitle, true);
    assert.equal(mv.artistScore, 1);
    assert.ok(mv.score >= MV_MATCH_THRESHOLD);
    assert.equal(mv.confident, true);

    // 标题里没有歌手名时，仍按候选自带的 artist 比对，不额外加分
    const noArtistInTitle = scoreMvCandidate(song, {
        title: "Because I Love You (Official Music Video)",
        artist: "音乐FM",
        duration: 225,
        isOfficialMv: true,
    });
    assert.equal(noArtistInTitle.artistFromTitle, false);
    assert.ok(noArtistInTitle.artistScore < 1);
    assert.equal(noArtistInTitle.confident, false);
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
