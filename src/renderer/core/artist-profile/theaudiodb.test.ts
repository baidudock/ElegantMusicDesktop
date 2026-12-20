import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildAdbUrl,
    lookupArtistByMbid,
    lookupArtistByName,
    lookupTrackByMbid,
    type AdbGet,
} from "./theaudiodb.ts";

function makeGet(map: Record<string, unknown>): { get: AdbGet; urls: string[] } {
    const urls: string[] = [];
    const get: AdbGet = async (url) => {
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

describe("buildAdbUrl", () => {
    it("拼接 v1 基础地址与端点，空 key 回退测试 key 123", () => {
        assert.equal(
            buildAdbUrl("KEY", "artist-mb.php?i=abc"),
            "https://www.theaudiodb.com/api/v1/json/KEY/artist-mb.php?i=abc",
        );
        assert.equal(
            buildAdbUrl("", "artist-mb.php?i=abc"),
            "https://www.theaudiodb.com/api/v1/json/123/artist-mb.php?i=abc",
        );
    });
});

describe("lookupArtistByMbid", () => {
    it("按 MBID 查询歌手并返回首个结果", async () => {
        const { get, urls } = makeGet({
            "artist-mb.php": {
                artists: [{ strArtist: "Coldplay", strBiographyCN: "酷玩" }],
            },
        });
        const artist = await lookupArtistByMbid(get, "KEY", "cc197bad");
        assert.equal(artist?.strArtist, "Coldplay");
        assert.ok(urls[0].includes("artist-mb.php?i=cc197bad"));
    });

    it("空 MBID 不发请求返回 null", async () => {
        const { get, urls } = makeGet({});
        assert.equal(await lookupArtistByMbid(get, "KEY", " "), null);
        assert.equal(urls.length, 0);
    });

    it("网络失败返回 null（降级）", async () => {
        const get: AdbGet = async () => {
            throw new Error("network");
        };
        assert.equal(await lookupArtistByMbid(get, "KEY", "cc197bad"), null);
    });
});

describe("lookupTrackByMbid", () => {
    it("按 MBID 查询曲目", async () => {
        const { get, urls } = makeGet({
            "track-mb.php": { tracks: [{ strTrack: "Yellow", strArtist: "Coldplay" }] },
        });
        const track = await lookupTrackByMbid(get, "KEY", "rec-1");
        assert.equal(track?.strTrack, "Yellow");
        assert.ok(urls[0].includes("track-mb.php?i=rec-1"));
    });

    it("无结果或失败返回 null", async () => {
        const { get } = makeGet({ "track-mb.php": { tracks: [] } });
        assert.equal(await lookupTrackByMbid(get, "KEY", "rec-1"), null);

        const failing: AdbGet = async () => {
            throw new Error("x");
        };
        assert.equal(await lookupTrackByMbid(failing, "KEY", "rec-1"), null);
    });
});

describe("lookupArtistByName", () => {
    it("按歌手名查询（降级通道），URL 编码特殊字符", async () => {
        const { get, urls } = makeGet({
            "search.php": {
                artists: [{ strArtist: "Guns N' Roses", strGenre: "Rock" }],
            },
        });
        const artist = await lookupArtistByName(get, "123", "Guns N' Roses");
        assert.equal(artist?.strArtist, "Guns N' Roses");
        assert.ok(urls[0].includes("search.php?s="));
        assert.ok(urls[0].includes(encodeURIComponent("Guns N' Roses")));
    });

    it("空名称不发请求返回 null", async () => {
        const { get, urls } = makeGet({});
        assert.equal(await lookupArtistByName(get, "123", "  "), null);
        assert.equal(urls.length, 0);
    });

    it("无结果或失败返回 null（降级）", async () => {
        const { get } = makeGet({ "search.php": { artists: null } });
        assert.equal(await lookupArtistByName(get, "123", "Nobody"), null);
        const failing: AdbGet = async () => {
            throw new Error("x");
        };
        assert.equal(await lookupArtistByName(failing, "123", "Nobody"), null);
    });
});
