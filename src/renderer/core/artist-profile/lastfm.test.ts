import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildLastFmParams,
    getArtistInfo,
    getSimilarArtists,
    getTrackInfo,
    type LfmGet,
} from "./lastfm.ts";

describe("buildLastFmParams", () => {
    it("带 method / api_key / format=json 与额外参数", () => {
        const params = buildLastFmParams("artist.getinfo", "KEY", { mbid: "a1" });
        assert.equal(params.method, "artist.getinfo");
        assert.equal(params.api_key, "KEY");
        assert.equal(params.format, "json");
        assert.equal(params.mbid, "a1");
    });
});

describe("getArtistInfo", () => {
    it("优先按 mbid，返回 artist", async () => {
        const calls: Array<Record<string, string>> = [];
        const get: LfmGet = async (_url, params) => {
            calls.push(params);
            return { artist: { name: "Coldplay", mbid: "a1" } };
        };
        const info = await getArtistInfo(get, "KEY", { mbid: "a1" });
        assert.equal(info?.name, "Coldplay");
        assert.equal(calls[0].mbid, "a1");
        assert.equal(calls[0].lang, "zh");
    });

    it("无 mbid 时按 artist 名称；都为空返回 null 不发请求", async () => {
        const calls: Array<Record<string, string>> = [];
        const get: LfmGet = async (_url, params) => {
            calls.push(params);
            return { artist: { name: "Coldplay" } };
        };
        await getArtistInfo(get, "KEY", { artist: "Coldplay" });
        assert.equal(calls[0].artist, "Coldplay");

        const empty = await getArtistInfo(get, "KEY", {});
        assert.equal(empty, null);
        assert.equal(calls.length, 1);
    });

    it("响应含 error 或网络失败时返回 null", async () => {
        const errGet: LfmGet = async () => ({ error: 6, message: "not found" });
        assert.equal(await getArtistInfo(errGet, "KEY", { mbid: "a1" }), null);

        const failGet: LfmGet = async () => {
            throw new Error("net");
        };
        assert.equal(await getArtistInfo(failGet, "KEY", { mbid: "a1" }), null);
    });
});

describe("getTrackInfo / getSimilarArtists", () => {
    it("track.getinfo 支持 mbid 与 artist+track 两种查询", async () => {
        const calls: Array<Record<string, string>> = [];
        const get: LfmGet = async (_url, params) => {
            calls.push(params);
            return { track: { name: "Yellow" } };
        };
        const byMbid = await getTrackInfo(get, "KEY", { mbid: "rec-1" });
        assert.equal(byMbid?.name, "Yellow");
        assert.equal(calls[0].mbid, "rec-1");

        const byName = await getTrackInfo(get, "KEY", { artist: "Coldplay", track: "Yellow" });
        assert.equal(byName?.name, "Yellow");
        assert.equal(calls[1].artist, "Coldplay");
        assert.equal(calls[1].track, "Yellow");

        const empty = await getTrackInfo(get, "KEY", { artist: "Coldplay" });
        assert.equal(empty, null);
    });

    it("artist.getsimilar 返回列表，失败返回空", async () => {
        const get: LfmGet = async () => ({
            similarartists: { artist: [{ name: "Oasis", mbid: "o1" }] },
        });
        const similar = await getSimilarArtists(get, "KEY", { mbid: "a1" });
        assert.equal(similar[0].name, "Oasis");

        const failGet: LfmGet = async () => {
            throw new Error("net");
        };
        assert.deepEqual(await getSimilarArtists(failGet, "KEY", { mbid: "a1" }), []);
    });
});
