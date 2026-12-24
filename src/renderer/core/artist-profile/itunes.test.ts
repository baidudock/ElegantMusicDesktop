import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildItunesUrl,
    searchArtist,
    searchTrack,
    ITUNES_SEARCH_BASE,
    ITUNES_DEFAULT_COUNTRY,
    type ItunesGet,
} from "./itunes.ts";

function makeGet(map: Record<string, unknown>): {
    get: ItunesGet;
    urls: string[];
} {
    const urls: string[] = [];
    const get: ItunesGet = async (url) => {
        urls.push(url);
        for (const [pattern, value] of Object.entries(map)) {
            if (url.includes(pattern)) {
                return value;
            }
        }
        throw new Error("no match");
    };
    return { get, urls };
}

describe("buildItunesUrl", () => {
    it("拼接搜索地址，默认用台湾 storefront（中文条目命中最好）", () => {
        const url = buildItunesUrl("周杰伦", "musicArtist", 5);
        assert.ok(url.startsWith(ITUNES_SEARCH_BASE));
        assert.ok(url.includes("term=%E5%91%A8%E6%9D%B0%E4%BC%A6"));
        assert.ok(url.includes("entity=musicArtist"));
        assert.ok(url.includes("limit=5"));
        assert.ok(url.includes(`country=${ITUNES_DEFAULT_COUNTRY}`));
    });

    it("limit 被夹在 1..50 之间", () => {
        assert.ok(buildItunesUrl("x", "song", 0).includes("limit=1"));
        assert.ok(buildItunesUrl("x", "song", 999).includes("limit=50"));
    });

    it("可指定其它 storefront", () => {
        assert.ok(buildItunesUrl("x", "album", 3, "jp").includes("country=jp"));
    });
});

describe("searchArtist", () => {
    it("按名称搜索歌手并返回首个结果", async () => {
        const { get, urls } = makeGet({
            "search?": {
                results: [
                    {
                        artistId: 300117743,
                        artistName: "周杰倫",
                        primaryGenreName: "華語流行樂",
                    },
                ],
            },
        });
        const artist = await searchArtist(get, "周杰伦");
        assert.equal(artist?.artistName, "周杰倫");
        assert.equal(artist?.primaryGenreName, "華語流行樂");
        assert.ok(urls[0].includes("entity=musicArtist"));
    });

    it("★ 拦下 iTunes 的模糊误匹配（2026-12-20 缺陷本体）", async () => {
        // 实测：查「同学们的音乐君」返回「蚂蚁同学们」—— 必须被拦下
        const { get } = makeGet({
            "search?": {
                results: [
                    {
                        artistId: 1785272500,
                        artistName: "蚂蚁同学们",
                        primaryGenreName: "Mandopop",
                    },
                ],
            },
        });
        assert.equal(await searchArtist(get, "同学们的音乐君"), null);
    });

    it("候选里第 2 个才匹配时也能取到（不只认第一个）", async () => {
        const { get } = makeGet({
            "search?": {
                results: [
                    {
                        artistId: 1785272500,
                        artistName: "蚂蚁同学们",
                        primaryGenreName: "Mandopop",
                    },
                    {
                        artistId: 3297504,
                        artistName: "Idina Menzel",
                        primaryGenreName: "Pop",
                    },
                ],
            },
        });
        const artist = await searchArtist(get, "Idina Menzel");
        assert.equal(artist?.artistName, "Idina Menzel");
    });

    it("空名称不发请求返回 null", async () => {
        const { get, urls } = makeGet({});
        assert.equal(await searchArtist(get, "  "), null);
        assert.equal(urls.length, 0);
    });

    it("无结果或失败返回 null（降级）", async () => {
        const { get } = makeGet({ "search?": { results: null } });
        assert.equal(await searchArtist(get, "Nobody"), null);
        const failing: ItunesGet = async () => {
            throw new Error("x");
        };
        assert.equal(await searchArtist(failing, "Nobody"), null);
    });
});

describe("searchTrack", () => {
    it("按名称搜索曲目并返回首个结果", async () => {
        const { get, urls } = makeGet({
            "search?": {
                results: [
                    {
                        trackId: 535824738,
                        trackName: "晴天",
                        artistName: "周杰倫",
                        primaryGenreName: "華語流行樂",
                        releaseDate: "2003-07-31T12:00:00Z",
                    },
                ],
            },
        });
        const track = await searchTrack(get, "晴天");
        assert.equal(track?.trackName, "晴天");
        assert.equal(track?.artistName, "周杰倫");
        assert.ok(urls[0].includes("entity=song"));
    });

    it("空名称与失败返回 null", async () => {
        const { get } = makeGet({});
        assert.equal(await searchTrack(get, ""), null);
        const failing: ItunesGet = async () => {
            throw new Error("x");
        };
        assert.equal(await searchTrack(failing, "x"), null);
    });

    it("跳过模糊错配，取首个通过歌名+歌手校验的曲目", async () => {
        const { get } = makeGet({
            "search?": {
                results: [
                    { trackName: "Fix You", artistName: "Some Other Singer" },
                    { trackName: "Fix You", artistName: "Coldplay" },
                ],
            },
        });
        const track = await searchTrack(get, "Fix You", { artist: "Coldplay" });
        assert.equal(track?.artistName, "Coldplay");
    });

    it("全部错配时返回 null，不采纳首个模糊结果", async () => {
        const { get } = makeGet({
            "search?": {
                results: [
                    { trackName: "Fix You", artistName: "Some Other Singer" },
                    { trackName: "Yellow", artistName: "Coldplay" },
                ],
            },
        });
        assert.equal(
            await searchTrack(get, "Fix You", { artist: "Coldplay" }),
            null,
        );
    });
});
