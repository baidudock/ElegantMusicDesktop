import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    DAY_KEEP_LIMIT,
    MAX_PROGRESS_DELTA,
    MIN_EFFECTIVE_SECONDS,
    PLAY_STATS_VERSION,
    TOP_TRACKS_LIMIT,
    TOP_TRACKS_PAGE_SIZE,
    dayKey,
    emptyStats,
    formatDuration,
    makeTrackKey,
    mergeEquivalentTracks,
    mergePlay,
    normalizeArtist,
    normalizeStats,
    normalizeTrackText,
    normalizeTrackTitle,
    paginate,
    pruneDays,
    rebuildStatsAfterCorrection,
    shouldCountPlay,
    sortTracks,
    summarize,
    topTracks,
    validDelta,
    type IDayStat,
    type IPeriodStat,
    type IPlayStatsData,
    type IStatsSummary,
    type ITrackIdentity,
    type ITrackStat,
} from "./pure.ts";

/** 固定为本地时间 2026-12-06（周日）12:00，避免 UTC 跨日干扰 */
const NOW = new Date(2026, 11, 6, 12, 0, 0).getTime();
const TODAY = "2026-12-06";

function track(overrides: Partial<ITrackIdentity> = {}): ITrackIdentity {
    return {
        platform: "local",
        id: "song-1",
        title: "示例歌曲",
        artist: "示例歌手",
        duration: 200,
        ...overrides,
    };
}

describe("常量契约", () => {
    it("四个常量锁定为设计文档里的值", () => {
        assert.equal(PLAY_STATS_VERSION, 1);
        assert.equal(MIN_EFFECTIVE_SECONDS, 15);
        assert.equal(MAX_PROGRESS_DELTA, 2);
        assert.equal(DAY_KEEP_LIMIT, 400);
        assert.equal(TOP_TRACKS_LIMIT, 200);
        assert.equal(TOP_TRACKS_PAGE_SIZE, 20);
        assert.equal(TOP_TRACKS_LIMIT / TOP_TRACKS_PAGE_SIZE, 10);
    });
});

describe("makeTrackKey", () => {
    it("拼接 platform 与 id", () => {
        assert.equal(makeTrackKey("netease", "123"), "netease:123");
    });

    it("缺失字段用占位符，不产生 undefined", () => {
        assert.equal(makeTrackKey(undefined, undefined), "_:_");
        assert.equal(makeTrackKey("", ""), "_:_");
        assert.equal(makeTrackKey(null, 0), "_:0");
    });
});

describe("dayKey", () => {
    it("按本地日期生成 YYYY-MM-DD", () => {
        assert.equal(dayKey(NOW), TODAY);
        assert.equal(dayKey(new Date(2026, 0, 5, 23, 30).getTime()), "2026-01-05");
    });

    it("跨零点仍是前一天（不转 UTC）", () => {
        assert.equal(dayKey(new Date(2026, 11, 5, 23, 59).getTime()), "2026-12-05");
        assert.equal(dayKey(new Date(2026, 11, 6, 0, 1).getTime()), TODAY);
    });
});

describe("validDelta", () => {
    it("正常前进计入 0 < delta <= 2", () => {
        assert.equal(validDelta(10, 10.5), 0.5);
        assert.equal(validDelta(0, 1), 1);
        assert.equal(validDelta(5, 7), 2);
    });

    it("回退 / 归零 / 大跳跃 / 跨歌曲都不计", () => {
        assert.equal(validDelta(30, 12), 0, "拖回进度条");
        assert.equal(validDelta(30, 30), 0);
        assert.equal(validDelta(30, 0), 0, "切歌归零");
        assert.equal(validDelta(0, 12), 0, "超过 2 秒的大跳跃");
        assert.equal(validDelta(2, 2 + MAX_PROGRESS_DELTA + 0.01), 0);
    });

    it("非法数值安全返回 0", () => {
        assert.equal(validDelta(NaN, 1), 0);
        assert.equal(validDelta(1, Infinity), 0);
        assert.equal(validDelta(-Infinity, 0), 0);
    });
});

describe("shouldCountPlay", () => {
    it("长歌用 min(15, duration/2) 阈值", () => {
        assert.equal(shouldCountPlay(15, 200), true);
        assert.equal(shouldCountPlay(14.9, 200), false);
    });

    it("短歌按一半时长", () => {
        assert.equal(shouldCountPlay(5, 10), true);
        assert.equal(shouldCountPlay(4.9, 10), false);
    });

    it("duration 非法 / 为 0 时回退固定阈值", () => {
        assert.equal(shouldCountPlay(15, 0), true);
        assert.equal(shouldCountPlay(15, NaN), true);
        assert.equal(shouldCountPlay(14, NaN), false);
        assert.equal(shouldCountPlay(15, -3), true);
    });

    it("非法秒数不算一次播放", () => {
        assert.equal(shouldCountPlay(NaN, 200), false);
        assert.equal(shouldCountPlay(-1, 200), false);
    });
});

describe("emptyStats / normalizeStats", () => {
    it("emptyStats 返回干净结构", () => {
        assert.deepEqual(emptyStats(), {
            version: PLAY_STATS_VERSION,
            updatedAt: 0,
            tracks: {},
            days: {},
        });
    });

    it("null / 非对象回退空数据", () => {
        assert.deepEqual(normalizeStats(null), emptyStats());
        assert.deepEqual(normalizeStats("oops"), emptyStats());
        assert.deepEqual(normalizeStats(42), emptyStats());
    });

    it("合法数据被保留并补齐字段", () => {
        const data: IPlayStatsData = {
            version: 1,
            updatedAt: 100,
            tracks: {
                "local:a": {
                    platform: "local",
                    id: "a",
                    title: "A",
                    artist: "",
                    playCount: 3,
                    totalSeconds: 42.5,
                    lastPlayedAt: 90,
                },
            },
            days: { [TODAY]: { playCount: 3, totalSeconds: 42.5 } },
        };
        const result = normalizeStats(data);
        assert.equal(result.tracks["local:a"].playCount, 3);
        assert.equal(result.days[TODAY].totalSeconds, 42.5);
        assert.equal(result.updatedAt, 100);
    });

    it("坏字段被钳制为非负，坏条目被丢弃", () => {
        const result = normalizeStats({
            version: 99,
            updatedAt: -5,
            tracks: {
                ok: { playCount: -3, totalSeconds: "bad", title: 12 },
                broken: null,
            },
            days: {
                [TODAY]: { playCount: 2.9, totalSeconds: -8 },
                broken: "x",
            },
        });
        assert.equal(result.version, PLAY_STATS_VERSION, "版本统一为当前版本");
        assert.equal(result.updatedAt, 0);
        assert.equal(result.tracks.ok.playCount, 0);
        assert.equal(result.tracks.ok.totalSeconds, 0);
        assert.equal(result.tracks.ok.title, "");
        assert.equal(result.tracks.broken, undefined);
        assert.equal(result.days[TODAY].playCount, 2, "向下取整");
        assert.equal(result.days[TODAY].totalSeconds, 0);
        assert.equal(result.days.broken, undefined);
    });
});

describe("mergePlay", () => {
    it("首次结算：达标则曲目与当日各 +1 次", () => {
        const result = mergePlay(emptyStats(), track(), 20, NOW);
        const key = makeTrackKey("local", "song-1");
        const stat: ITrackStat = result.tracks[key];
        assert.equal(stat.playCount, 1);
        assert.equal(stat.totalSeconds, 20);
        assert.equal(stat.title, "示例歌曲");
        assert.equal(stat.lastPlayedAt, NOW);
        const day: IDayStat = result.days[TODAY];
        assert.equal(day.playCount, 1);
        assert.equal(day.totalSeconds, 20);
        assert.equal(result.updatedAt, NOW);
    });

    it("未达阈值只累计时长、不增加次数", () => {
        const result = mergePlay(emptyStats(), track({ duration: 200 }), 5, NOW);
        assert.equal(result.tracks["local:song-1"].playCount, 0);
        assert.equal(result.tracks["local:song-1"].totalSeconds, 5);
        assert.equal(result.days[TODAY].playCount, 0);
        assert.equal(result.days[TODAY].totalSeconds, 5);
    });

    it("同一首歌多次结算累加，且不修改入参（纯函数）", () => {
        const first = mergePlay(emptyStats(), track(), 20, NOW);
        const second = mergePlay(first, track(), 30, NOW + 1000);
        assert.equal(second.tracks["local:song-1"].playCount, 2);
        assert.equal(second.tracks["local:song-1"].totalSeconds, 50);
        assert.equal(second.days[TODAY].playCount, 2);
        assert.equal(first.tracks["local:song-1"].totalSeconds, 20, "原对象未被改动");
        assert.equal(first.days[TODAY].playCount, 1);
    });

    it("不同歌曲 / 不同日期分别聚合", () => {
        const a = mergePlay(emptyStats(), track({ id: "a" }), 20, NOW);
        const b = mergePlay(a, track({ id: "b" }), 20, NOW);
        const yesterday = new Date(2026, 11, 5, 12, 0).getTime();
        const c = mergePlay(b, track({ id: "a" }), 20, yesterday);
        assert.equal(Object.keys(c.tracks).length, 2);
        assert.equal(c.tracks["local:a"].playCount, 2);
        assert.equal(c.days[TODAY].playCount, 2);
        assert.equal(c.days["2026-12-05"].playCount, 1);
    });

    it("非法有效秒数不会污染数据", () => {
        const result = mergePlay(emptyStats(), track(), Number.NaN, NOW);
        assert.equal(result.tracks["local:song-1"].totalSeconds, 0);
        assert.equal(result.tracks["local:song-1"].playCount, 0);
    });

    it("countPlay=false 只累计时长；countedSeconds 支持按总秒数判定", () => {
        const base = emptyStats();
        const onlyTime = mergePlay(base, track(), 5, NOW, false);
        assert.equal(onlyTime.tracks["local:song-1"].playCount, 0);
        assert.equal(onlyTime.tracks["local:song-1"].totalSeconds, 5);
        const counted = mergePlay(base, track(), 5, NOW, true, 20);
        assert.equal(counted.tracks["local:song-1"].playCount, 1, "总秒数 20 达标");
        assert.equal(counted.tracks["local:song-1"].totalSeconds, 5);
    });
});

describe("topTracks", () => {
    it("按次数降序，次数相同按累计时长，再按最近播放", () => {
        const data: IPlayStatsData = {
            ...emptyStats(),
            tracks: {
                a: { platform: "p", id: "a", title: "A", artist: "", playCount: 2, totalSeconds: 100, lastPlayedAt: 1 },
                b: { platform: "p", id: "b", title: "B", artist: "", playCount: 5, totalSeconds: 50, lastPlayedAt: 2 },
                c: { platform: "p", id: "c", title: "C", artist: "", playCount: 2, totalSeconds: 300, lastPlayedAt: 3 },
                d: { platform: "p", id: "d", title: "D", artist: "", playCount: 2, totalSeconds: 100, lastPlayedAt: 9 },
            },
        };
        assert.deepEqual(
            topTracks(data, 4).map((it) => it.id),
            ["b", "c", "d", "a"],
        );
    });

    it("limit 生效且空数据安全", () => {
        const data = mergePlay(emptyStats(), track(), 20, NOW);
        assert.equal(topTracks(data, 1).length, 1);
        assert.equal(topTracks(data, 0).length, 0);
        assert.equal(topTracks(data, -3).length, 0);
        assert.deepEqual(topTracks(emptyStats(), 10), []);
    });
});

describe("paginate", () => {
    const items = Array.from({ length: 45 }, (_, i) => i);

    it("按页切片，page 从 1 起", () => {
        const p1 = paginate(items, 1, 20);
        assert.deepEqual(p1.items, items.slice(0, 20));
        assert.equal(p1.page, 1);
        assert.equal(p1.totalPages, 3);
        assert.equal(p1.total, 45);

        const p3 = paginate(items, 3, 20);
        assert.deepEqual(p3.items, items.slice(40, 45));
        assert.equal(p3.items.length, 5);
    });

    it("page 越界钳制到 [1, totalPages]", () => {
        assert.equal(paginate(items, 0, 20).page, 1);
        assert.equal(paginate(items, -5, 20).page, 1);
        assert.equal(paginate(items, 99, 20).page, 3);
        assert.equal(paginate(items, NaN, 20).page, 1);
    });

    it("空列表仍返回 1 页、空 items", () => {
        const empty = paginate([], 1, 20);
        assert.deepEqual(empty.items, []);
        assert.equal(empty.totalPages, 1);
        assert.equal(empty.total, 0);
    });

    it("pageSize 非法回退到 1，且向上取整页数", () => {
        assert.equal(paginate(items, 1, 0).totalPages, 45);
        assert.equal(paginate(items, 1, NaN).totalPages, 45);
        assert.equal(paginate(items, 2, 20.9).items.length, 20);
    });
});

describe("summarize", () => {
    it("今日 / 本周 / 本月 / 累计 分界正确（2026-12-06 为周日）", () => {
        const data: IPlayStatsData = {
            ...emptyStats(),
            days: {
                "2026-11-29": { playCount: 1, totalSeconds: 10 }, // 上周日
                "2026-11-30": { playCount: 2, totalSeconds: 20 }, // 本周一、但属 11 月
                "2026-12-01": { playCount: 3, totalSeconds: 30 }, // 本月
                [TODAY]: { playCount: 4, totalSeconds: 40 },      // 今天
                "2026-12-07": { playCount: 99, totalSeconds: 990 }, // 未来，不计入周/今日
            },
        };
        const s: IStatsSummary = summarize(data, NOW);
        assert.deepEqual(s.today, { playCount: 4, totalSeconds: 40 } satisfies IPeriodStat);
        assert.deepEqual(s.week, { playCount: 9, totalSeconds: 90 }, "周一 2 + 12/1 3 + 今天 4");
        assert.deepEqual(s.month, { playCount: 7, totalSeconds: 70 }, "12/1 3 + 今天 4");
        assert.deepEqual(s.all, { playCount: 109, totalSeconds: 1090 });
        assert.equal(s.activeDays, 5);
    });

    it("去重曲目数来自 tracks 而非 days", () => {
        const data = mergePlay(
            mergePlay(emptyStats(), track({ id: "a" }), 20, NOW),
            track({ id: "b" }),
            20,
            NOW,
        );
        const s = summarize(data, NOW);
        assert.equal(s.distinctTracks, 2);
        assert.equal(s.activeDays, 1);
    });

    it("空数据概览全零", () => {
        const s = summarize(emptyStats(), NOW);
        assert.deepEqual(s.all, { playCount: 0, totalSeconds: 0 } satisfies IPeriodStat);
        assert.equal(s.distinctTracks, 0);
        assert.equal(s.activeDays, 0);
    });
});

describe("pruneDays", () => {
    it("只保留最近 N 天，字符串比较等价于日期比较", () => {
        const data: IPlayStatsData = {
            ...emptyStats(),
            days: {
                "2020-01-01": { playCount: 1, totalSeconds: 1 },
                "2026-12-05": { playCount: 2, totalSeconds: 2 },
                [TODAY]: { playCount: 3, totalSeconds: 3 },
            },
        };
        const kept = pruneDays(data, NOW, 3);
        assert.equal(kept.days["2020-01-01"], undefined);
        assert.equal(kept.days["2026-12-05"].playCount, 2);
        assert.equal(kept.days[TODAY].playCount, 3);
        assert.equal(data.days["2020-01-01"].playCount, 1, "不改入参");
    });

    it("keepDays 非法时回退默认值", () => {
        // 用近期日期：回退到默认 400 天后应被保留；传入极小值则应被剪掉
        const data = {
            ...emptyStats(),
            days: { "2026-12-01": { playCount: 1, totalSeconds: 1 } },
        };
        assert.deepEqual(pruneDays(data, NOW, NaN).days, data.days);
        assert.deepEqual(pruneDays(data, NOW, -5).days, data.days);
        assert.deepEqual(pruneDays(data, NOW, 1).days, {});
    });
});

describe("formatDuration", () => {
    it("分秒与时钟格式", () => {
        assert.equal(formatDuration(0), "0:00");
        assert.equal(formatDuration(59), "0:59");
        assert.equal(formatDuration(60), "1:00");
        assert.equal(formatDuration(125), "2:05");
        assert.equal(formatDuration(3600), "1:00:00");
        assert.equal(formatDuration(3661), "1:01:01");
    });

    it("非法 / 负数按 0 处理", () => {
        assert.equal(formatDuration(-10), "0:00");
        assert.equal(formatDuration(NaN), "0:00");
        assert.equal(formatDuration(Infinity), "0:00");
    });
});

function stat(overrides: Partial<ITrackStat> = {}): ITrackStat {
    return {
        platform: "local",
        id: "s1",
        title: "Song",
        artist: "Artist",
        playCount: 1,
        totalSeconds: 100,
        lastPlayedAt: NOW,
        ...overrides,
    };
}

describe("normalizeTrackText", () => {
    it("NFKC 全半角 + 小写 + 空白压缩 + 去首尾装饰符", () => {
        assert.equal(normalizeTrackText("  ＡＢＣ　ＤＥＦ  "), "abc def");
        // NFKC 会把 … 折成 ...，再被首尾装饰符规则去掉
        assert.equal(normalizeTrackText("\"Hello…\""), "hello");
        assert.equal(normalizeTrackText("  A   B  "), "a b");
    });

    it("非字符串回退空串", () => {
        assert.equal(normalizeTrackText(null), "");
        assert.equal(normalizeTrackText(123), "");
        assert.equal(normalizeTrackText(undefined), "");
    });
});

describe("normalizeArtist", () => {
    it("统一写法但不拆分多歌手", () => {
        assert.equal(normalizeArtist(" 周杰伦 "), "周杰伦");
        assert.equal(normalizeArtist("ＴＨＥ Beatles"), "the beatles");
        assert.equal(normalizeArtist("A / B"), "a / b");
    });
});

describe("normalizeTrackTitle", () => {
    it("保守档只统一写法，保留括号里的版本信息", () => {
        assert.equal(normalizeTrackTitle("  Ｓｏｎｇ  "), "song");
        assert.equal(
            normalizeTrackTitle("Hotel California (2013 Remaster)"),
            "hotel california (2013 remaster)",
        );
    });

    it("宽松档剥离前缀标签、括号标注与游离版本词", () => {
        assert.equal(
            normalizeTrackTitle("【贾斯汀】Cry Me A River 中英字幕", true),
            "cry me a river",
        );
        assert.equal(
            normalizeTrackTitle("Hotel California (2013 Remaster)", true),
            "hotel california",
        );
        assert.equal(
            normalizeTrackTitle("We Are the World (Demo)", true),
            "we are the world",
        );
        assert.equal(normalizeTrackTitle("Just One Last Dance (自制版伴奏)", true),
            "just one last dance");
    });

    it("宽松档不影响没有标注的普通标题", () => {
        assert.equal(normalizeTrackTitle(" 晴天 ", true), "晴天");
    });

    it("历史视频标题式脏歌名能与新写入的干净歌名归到同一组", () => {
        const dirty =
            "奥斯卡金曲！《Because I Love You》因为我爱你，世界顶级音乐，百听不厌";
        assert.equal(
            normalizeTrackTitle(dirty, true),
            normalizeTrackTitle("Because I Love You", true),
        );
        // 合并分组实际归为一组
        const rows = [
            { platform: "p", id: "a", title: dirty, artist: "", playCount: 1, totalSeconds: 1, lastPlayedAt: 1 },
            { platform: "p", id: "b", title: "Because I Love You", artist: "", playCount: 1, totalSeconds: 1, lastPlayedAt: 1 },
        ];
        assert.equal(mergeEquivalentTracks(rows, "aggressive").length, 1);
    });
});

describe("mergeEquivalentTracks", () => {
    it("off 口径：逐条返回，字段原样、mergedCount 为 1", () => {
        const input = [stat(), stat({ id: "s2", title: "Other" })];
        const result = mergeEquivalentTracks(input, "off");
        assert.equal(result.length, 2);
        assert.equal(result[0].mergedCount, 1);
        assert.deepEqual(result[0].sourceKeys, ["local:s1"]);
        assert.equal(result[0].title, "Song");
        assert.equal(result[0].playCount, 1);
    });

    it("normalize 口径：合并写法差异，求和并保留代表条目的显示名", () => {
        const result = mergeEquivalentTracks(
            [
                stat({ id: "s1", title: "Ｓｏｎｇ", artist: "Ａｒｔｉｓｔ", playCount: 3, totalSeconds: 300, lastPlayedAt: NOW - 1000 }),
                stat({ id: "s2", title: "  song  ", artist: "artist", playCount: 5, totalSeconds: 500, lastPlayedAt: NOW }),
            ],
            "normalize",
        );
        assert.equal(result.length, 1);
        assert.equal(result[0].mergedCount, 2);
        assert.equal(result[0].playCount, 8);
        assert.equal(result[0].totalSeconds, 800);
        assert.equal(result[0].lastPlayedAt, NOW);
        assert.equal(result[0].title, "  song  "); // 播放次数多的作代表
        assert.deepEqual(result[0].sourceKeys, ["local:s1", "local:s2"]);
    });

    it("歌手不同不合并；归一化后无标题的条目不参与合并", () => {
        const result = mergeEquivalentTracks(
            [
                stat({ id: "s1", title: "Song", artist: "A" }),
                stat({ id: "s2", title: "Song", artist: "B" }),
                stat({ id: "s3", title: "", artist: "" }),
                stat({ id: "s4", title: "", artist: "" }),
            ],
            "normalize",
        );
        assert.equal(result.length, 4);
        assert.ok(result.every((item) => item.mergedCount === 1));
    });

    it("aggressive 口径：合并括号版本标注与「歌名 - 歌手」写法", () => {
        const result = mergeEquivalentTracks(
            [
                stat({ id: "s1", title: "We Are the World (Demo)", artist: "Michael Jackson", playCount: 2 }),
                stat({ id: "s2", title: "We Are The World (Demo) - Michael Jackson", artist: "Michael Jackson", playCount: 1 }),
                stat({ id: "s3", title: "Michael Jackson - We Are the World", artist: "Michael Jackson", playCount: 1 }),
            ],
            "aggressive",
        );
        // s1 与 s2 都是「We Are the World」，括号版本标注与「歌名 - 歌手」尾缀都被剥掉 → 合并
        // s3 是「歌手 - 歌名」写法：按 2026-12-17 确认的口径（默认左歌名右歌手），
        // 会被拆成歌名 "Michael Jackson"，与 s1/s2 不同组，故不合并。
        assert.equal(result.length, 2);
        const merged = result.find((item) => item.mergedCount === 2);
        assert.ok(merged);
        assert.equal(merged.playCount, 3);
        const single = result.find((item) => item.mergedCount === 1);
        assert.ok(single);
        assert.equal(single.playCount, 1);
    });

    it("纯函数：不修改入参数组与条目", () => {
        const input = [stat(), stat({ id: "s2", title: "Song" })];
        const snapshot = JSON.stringify(input);
        mergeEquivalentTracks(input, "normalize");
        assert.equal(JSON.stringify(input), snapshot);
    });
});

describe("sortTracks", () => {
    const rows = [
        stat({ id: "a", title: "banana", artist: "Zed", playCount: 5, totalSeconds: 50 }),
        stat({ id: "b", title: "Apple", artist: "amy", playCount: 10, totalSeconds: 20 }),
        stat({ id: "c", title: "", artist: "", playCount: 2, totalSeconds: 90 }),
    ];

    it("数值列升降序", () => {
        assert.deepEqual(
            sortTracks(rows, "playCount", "desc").map((r) => r.id),
            ["b", "a", "c"],
        );
        assert.deepEqual(
            sortTracks(rows, "totalSeconds", "asc").map((r) => r.id),
            ["b", "a", "c"],
        );
    });

    it("文本列升降序，空值恒排最后", () => {
        const asc = sortTracks(rows, "title", "asc");
        assert.deepEqual(asc.map((r) => r.id), ["b", "a", "c"]);
        const desc = sortTracks(rows, "title", "desc");
        assert.deepEqual(desc.map((r) => r.id), ["a", "b", "c"]);
        assert.equal(desc[desc.length - 1].id, "c");
        assert.deepEqual(sortTracks(rows, "artist", "asc").map((r) => r.id),
            ["b", "a", "c"]);
    });

    it("tie-break 稳定且不修改入参数组", () => {
        const tied = [stat({ id: "x" }), stat({ id: "y" })];
        assert.deepEqual(sortTracks(tied, "playCount", "desc").map((r) => r.id),
            ["x", "y"]);
        assert.deepEqual(sortTracks(tied.slice().reverse(), "playCount", "desc").map((r) => r.id),
            ["x", "y"]);
        assert.deepEqual(rows.map((r) => r.id), ["a", "b", "c"]);
    });
});

describe("rebuildStatsAfterCorrection", () => {
    it("按 resolve 刷新歌名/歌手后，把同名同歌手的记录合并求和", () => {
        const base = emptyStats();
        const stats: IPlayStatsData = {
            ...base,
            tracks: {
                "netease:1": stat({
                    platform: "netease",
                    id: "1",
                    title: "奥斯卡金曲！《Because I Love You》百听不厌",
                    artist: "全球典藏音乐",
                    playCount: 2,
                    totalSeconds: 100,
                    lastPlayedAt: NOW - 1000,
                }),
                "kuwo:2": stat({
                    platform: "kuwo",
                    id: "2",
                    title: "Because I Love You",
                    artist: "Shakin' Stevens",
                    playCount: 3,
                    totalSeconds: 200,
                    lastPlayedAt: NOW,
                }),
            },
            days: { [TODAY]: { playCount: 5, totalSeconds: 300 } },
        };
        // 模拟矫正：第一条被刷新成与第二条的干净名字一致
        const result = rebuildStatsAfterCorrection(
            stats,
            (t) =>
                t.id === "1"
                    ? { title: "Because I Love You", artist: "Shakin' Stevens" }
                    : { title: t.title, artist: t.artist },
            NOW,
        );
        assert.equal(result.beforeCount, 2);
        assert.equal(result.afterCount, 1);
        assert.equal(result.renamedCount, 1);
        assert.equal(result.mergedGroups, 1);
        assert.equal(result.mergedAway, 1);
        const merged = Object.values(result.stats.tracks)[0];
        assert.equal(merged.title, "Because I Love You");
        assert.equal(merged.artist, "Shakin' Stevens");
        assert.equal(merged.playCount, 5);
        assert.equal(merged.totalSeconds, 300);
        assert.equal(merged.lastPlayedAt, NOW);
        // days 原样保留，历史趋势不丢
        assert.deepEqual(result.stats.days, stats.days);
    });

    it("resolve 返回空串时回退原值，不把历史名字清掉", () => {
        const stats: IPlayStatsData = {
            ...emptyStats(),
            tracks: {
                "x:1": stat({ platform: "x", id: "1", title: "原名", artist: "原歌手" }),
            },
        };
        const result = rebuildStatsAfterCorrection(
            stats,
            () => ({ title: "", artist: "" }),
            NOW,
        );
        assert.equal(result.renamedCount, 0);
        assert.equal(Object.values(result.stats.tracks)[0].title, "原名");
        assert.equal(Object.values(result.stats.tracks)[0].artist, "原歌手");
    });

    it("幂等：名字已是矫正值时数据不变（仅 updatedAt 更新）", () => {
        const stats: IPlayStatsData = {
            ...emptyStats(),
            updatedAt: 1,
            tracks: {
                "x:1": stat({ platform: "x", id: "1", title: "干净歌名", artist: "歌手" }),
            },
        };
        const result = rebuildStatsAfterCorrection(
            stats,
            (t) => ({ title: t.title, artist: t.artist }),
            NOW,
        );
        assert.equal(result.renamedCount, 0);
        assert.equal(result.mergedAway, 0);
        assert.deepEqual(result.stats.tracks, stats.tracks);
        assert.equal(result.stats.updatedAt, NOW);
    });

    it("无标题记录单独成组，不与其它空标题记录合并", () => {
        const stats: IPlayStatsData = {
            ...emptyStats(),
            tracks: {
                "x:1": stat({ platform: "x", id: "1", title: "", artist: "" }),
                "y:2": stat({ platform: "y", id: "2", title: "", artist: "" }),
            },
        };
        const result = rebuildStatsAfterCorrection(
            stats,
            (t) => ({ title: t.title, artist: t.artist }),
            NOW,
        );
        assert.equal(result.afterCount, 2);
        assert.equal(result.mergedGroups, 0);
    });
});
