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

    it("★ 完全相等的候选优先于被排在前面的同名实体", async () => {
        // 实测（2026-12-25）：查「Natania」时 iTunes 第一个候选是
        // 「Natania Lalwani」（Hip-Hop/Rap，另一个艺人实体），
        // 第二个才是「Natania」（Pop，即演唱《Team》的那位）。
        const { get } = makeGet({
            "search?": {
                results: [
                    {
                        artistId: 1049122748,
                        artistName: "Natania Lalwani",
                        primaryGenreName: "Hip-Hop/Rap",
                    },
                    {
                        artistId: 472231994,
                        artistName: "Natania",
                        primaryGenreName: "Pop",
                    },
                ],
            },
        });
        const artist = await searchArtist(get, "Natania");
        assert.equal(artist?.artistName, "Natania");
        assert.equal(artist?.artistId, 472231994);
    });

    it("没有完全相等的候选时仍退回宽松匹配（合法全称形态不被误伤）", async () => {
        const { get } = makeGet({
            "search?": {
                results: [
                    {
                        artistId: 3297504,
                        artistName: "Idina Menzel (Idina Menzel)",
                        primaryGenreName: "Pop",
                    },
                ],
            },
        });
        const artist = await searchArtist(get, "Idina Menzel");
        assert.equal(artist?.artistName, "Idina Menzel (Idina Menzel)");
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

    it("★ artistInTerm：把歌手拼进搜索词，歌名常见时才命中目标", async () => {
        // 实测（2026-12-25）：iTunes 对 `term=Team` 的前 20 条全是别人的同名歌，
        // 唱《Team》的 Natania 不在其中；`term=Team Natania` 第一条即命中。
        const { get, urls } = makeGet({
            "search?": {
                results: [
                    { trackName: "Team", artistName: "Natania" },
                ],
            },
        });
        const track = await searchTrack(get, "Team", {
            artist: "Natania",
            artistInTerm: true,
        });
        assert.equal(track?.artistName, "Natania");
        assert.ok(urls[0].includes("term=Team%20Natania"));
        // 校验仍用原始歌名，不受拼接影响
        assert.ok(!urls[0].includes("entity=musicArtist"));
    });

    it("artistInTerm 不改变匹配校验口径：歌手不符照样拒", async () => {
        const { get } = makeGet({
            "search?": {
                results: [{ trackName: "Team", artistName: "Lorde" }],
            },
        });
        assert.equal(
            await searchTrack(get, "Team", {
                artist: "Natania",
                artistInTerm: true,
            }),
            null,
        );
    });

    it("artistInTerm 无歌手时退化为纯歌名搜索", async () => {
        const { get, urls } = makeGet({
            "search?": { results: [{ trackName: "Team", artistName: "Lorde" }] },
        });
        await searchTrack(get, "Team", { artistInTerm: true });
        assert.ok(urls[0].includes("term=Team"));
        assert.ok(!urls[0].includes("term=Team%20"));
    });

    it("★ 歌手完全相等的候选优先（不被同名实体的作品顶替）", async () => {
        // 「Natania」与「Natania Lalwani」在宽松规则下都算匹配，
        // 必须优先采纳歌手完全相等的那个。
        const { get } = makeGet({
            "search?": {
                results: [
                    { trackName: "Team", artistName: "Natania Lalwani" },
                    { trackName: "Team", artistName: "Natania" },
                ],
            },
        });
        const track = await searchTrack(get, "Team", { artist: "Natania" });
        assert.equal(track?.artistName, "Natania");
    });

    it("只有同名实体时仍可采纳（不因没有完全相等就整条落空）", async () => {
        const { get } = makeGet({
            "search?": {
                results: [
                    { trackName: "Team", artistName: "Natania Lalwani" },
                ],
            },
        });
        const track = await searchTrack(get, "Team", { artist: "Natania" });
        assert.equal(track?.artistName, "Natania Lalwani");
    });
});
