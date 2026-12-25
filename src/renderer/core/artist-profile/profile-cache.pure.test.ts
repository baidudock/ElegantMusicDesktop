import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    PROFILE_TTL_MS,
    artistCacheKey,
    hasProfileContent,
    isCachedArtistProfileValid,
    isFresh,
    normalizeCacheText,
    songCacheKey,
} from "./profile-cache.pure.ts";

describe("PROFILE_TTL_MS", () => {
    it("恰好 30 天", () => {
        assert.equal(PROFILE_TTL_MS, 30 * 24 * 60 * 60 * 1000);
    });
});

describe("normalizeCacheText", () => {
    it("去首尾空白、折叠内部空白、转小写", () => {
        assert.equal(normalizeCacheText("  We Are  the World  "), "we are the world");
    });
    it("undefined / 空串归一为空串", () => {
        assert.equal(normalizeCacheText(undefined), "");
        assert.equal(normalizeCacheText("   "), "");
    });
});

describe("songCacheKey", () => {
    it("有 MBID 时优先用 MBID，并转小写", () => {
        const key = songCacheKey({
            recordingMbid: "  ABC-123  ",
            title: "任意标题",
            artist: "任意歌手",
        });
        assert.equal(key, "song:mb:abc-123");
    });
    it("无 MBID 时用归一化的标题 + 歌手", () => {
        const key = songCacheKey({
            title: "  We Are  the World ",
            artist: " Michael Jackson ",
        });
        assert.equal(key, "song:text:we are the world|michael jackson");
    });
    it("空白 / 大小写差异生成同一个键", () => {
        const a = songCacheKey({ title: "Bohemian Rhapsody", artist: "Queen" });
        const b = songCacheKey({ title: "  BOHEMIAN   RHAPSODY  ", artist: "queen" });
        assert.equal(a, b);
    });
    it("无 MBID 且无文本时仍有稳定键（不会崩）", () => {
        assert.equal(songCacheKey({}), "song:text:|");
    });
});

describe("artistCacheKey", () => {
    it("有 MBID 时优先用 MBID", () => {
        assert.equal(
            artistCacheKey({ artistMbid: " MBID-X ", artistName: "x" }),
            "artist:mb:mbid-x:v2",
        );
    });
    it("无 MBID 时用归一化歌手名", () => {
        assert.equal(
            artistCacheKey({ artistName: "  The   Beatles " }),
            "artist:text:the beatles:v2",
        );
    });
    it("includeSimilar 用后缀区分，避免与不含相似艺人的结果混用", () => {
        assert.equal(
            artistCacheKey({ artistName: "Queen", includeSimilar: true }),
            "artist:text:queen:similar:v2",
        );
        assert.notEqual(
            artistCacheKey({ artistName: "Queen" }),
            artistCacheKey({ artistName: "Queen", includeSimilar: true }),
        );
    });
    it("带 v2 版本位：旧口径写入的同名错配缓存必须失效", () => {
        // 旧键（v1）会被 iTunes/ADB 的模糊匹配写入「Natania Lalwani」这类错人记录，
        // 读路径校验分不清它与「Idina Menzel (Idina Menzel)」这类合法写法，
        // 因此靠版本位让旧记录一次性失效。
        assert.ok(artistCacheKey({ artistName: "Natania" }).endsWith(":v2"));
        assert.notEqual(
            artistCacheKey({ artistName: "Natania" }),
            "artist:text:natania",
        );
    });
});

describe("isFresh", () => {
    const now = 1_800_000_000_000;
    it("刚写入是新鲜的", () => {
        assert.equal(isFresh(now, now), true);
    });
    it("29 天是新鲜的", () => {
        assert.equal(isFresh(now - 29 * 24 * 60 * 60 * 1000, now), true);
    });
    it("恰好 30 天边界仍视为新鲜", () => {
        assert.equal(isFresh(now - PROFILE_TTL_MS, now), true);
    });
    it("30 天零 1 毫秒即过期", () => {
        assert.equal(isFresh(now - PROFILE_TTL_MS - 1, now), false);
    });
    it("无效时间戳一律视为不新鲜", () => {
        assert.equal(isFresh(0, now), false);
        assert.equal(isFresh(-1, now), false);
        assert.equal(isFresh(Number.NaN, now), false);
    });
    it("未来时间戳（时钟回拨）视为新鲜", () => {
        assert.equal(isFresh(now + 1000, now), true);
    });
});

describe("hasProfileContent", () => {
    const emptyAvailability = {
        musicbrainz: false,
        theaudiodb: false,
        lastfm: false,
    };

    it("三源全空且字段为空的空壳不缓存", () => {
        const empty = {
            title: "Some Song",
            artist: "Some Artist",
            writers: [] as unknown[],
            genres: [] as unknown[],
            availability: emptyAvailability,
        };
        assert.equal(hasProfileContent(empty, "song"), false);
    });

    it("任一数据源命中即视为有内容", () => {
        const withMb = {
            title: "Some Song",
            availability: { ...emptyAvailability, musicbrainz: true },
        };
        assert.equal(hasProfileContent(withMb, "song"), true);
    });

    it("非空数组字段视为有内容", () => {
        const withGenres = {
            name: "Queen",
            genres: [{ value: "Rock", source: "lastfm" }],
            availability: emptyAvailability,
        };
        assert.equal(hasProfileContent(withGenres, "artist"), true);
    });

    it("有实质数值字段视为有内容", () => {
        const withListeners = {
            name: "Queen",
            listeners: { value: 12345, source: "lastfm" },
            availability: emptyAvailability,
        };
        assert.equal(hasProfileContent(withListeners, "artist"), true);
    });

    it("value 为 0 或空串不算有内容", () => {
        const hollow = {
            name: "Queen",
            bio: { value: "", source: "lastfm" },
            listeners: { value: 0, source: "lastfm" },
            availability: emptyAvailability,
        };
        assert.equal(hasProfileContent(hollow, "artist"), false);
    });

    it("非对象输入一律视为无内容", () => {
        assert.equal(hasProfileContent(null, "song"), false);
        assert.equal(hasProfileContent(undefined, "song"), false);
        assert.equal(hasProfileContent("abc", "song"), false);
        assert.equal(hasProfileContent([], "song"), false);
    });
});

describe("isCachedArtistProfileValid", () => {
    /** 构造一个歌手档案缓存记录 */
    const makeProfile = (name: string) => ({
        name,
        bio: { value: "某个简介", source: "baike" },
        availability: {
            musicbrainz: false,
            theaudiodb: false,
            lastfm: false,
            itunes: true,
            baike: false,
            wikipedia: false,
        },
    });

    it("★ 拦下 iTunes 模糊匹配写坏的旧缓存（本次缺陷本体）", () => {
        // 实测落盘的一条错配记录：
        //   cacheKey = artist:text:同学们的音乐君:similar
        //   profile.name = 蚂蚁同学们
        const stale = makeProfile("蚂蚁同学们");
        assert.equal(
            isCachedArtistProfileValid(stale, "同学们的音乐君"),
            false,
        );
    });

    it("名字与查询名一致 → 放行", () => {
        assert.equal(
            isCachedArtistProfileValid(makeProfile("Idina Menzel"), "Idina Menzel"),
            true,
        );
    });

    it("繁简差异 → 放行", () => {
        assert.equal(
            isCachedArtistProfileValid(makeProfile("周杰倫"), "周杰伦"),
            true,
        );
    });

    it("无查询名（按 MBID 命中）→ 放行，不做比对", () => {
        assert.equal(
            isCachedArtistProfileValid(makeProfile("任意名字"), undefined),
            true,
        );
        assert.equal(isCachedArtistProfileValid(makeProfile("任意名字"), ""), true);
    });

    it("缓存里没有名字 → 视为无效", () => {
        assert.equal(
            isCachedArtistProfileValid({ availability: {} }, "Idina Menzel"),
            false,
        );
        assert.equal(
            isCachedArtistProfileValid({ name: "   " }, "Idina Menzel"),
            false,
        );
    });

    it("非对象输入一律无效", () => {
        assert.equal(isCachedArtistProfileValid(null, "x"), false);
        assert.equal(isCachedArtistProfileValid(undefined, "x"), false);
        assert.equal(isCachedArtistProfileValid("abc", "x"), false);
        assert.equal(isCachedArtistProfileValid([], "x"), false);
    });
});
