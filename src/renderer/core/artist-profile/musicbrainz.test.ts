import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    extractWriters,
    getArtistByMbid,
    getRecordingByMbid,
    type MbGet,
} from "./musicbrainz.ts";

describe("extractWriters", () => {
    it("从 relations 展开 artist 名字", () => {
        const writers = extractWriters({
            relations: [
                { type: "lyricist", artist: { name: "Chris Martin" } },
                { type: "composer", artist: { name: "Jonny Buckland" } },
                { type: "composer" },
                null,
            ],
        });
        assert.deepEqual(writers, ["Chris Martin", "Jonny Buckland"]);
    });

    it("无 relations 返回空数组", () => {
        assert.deepEqual(extractWriters({}), []);
        assert.deepEqual(extractWriters(null), []);
    });
});

describe("getRecordingByMbid", () => {
    it("按 MBID 取 recording 并展开 writers", async () => {
        const calls: Array<{ url: string; params: Record<string, string> }> = [];
        const get: MbGet = async (url, params) => {
            calls.push({ url, params });
            return {
                id: "rec-1",
                title: "Yellow",
                "artist-credit": [{ name: "Coldplay", artist: { id: "a1" } }],
                releases: [{ date: "2000-07-10" }],
                annotation: "notes",
                genres: [{ name: "Rock" }],
                relations: [{ artist: { name: "Chris Martin" } }],
            };
        };
        const rec = await getRecordingByMbid(get, "rec-1");
        assert.equal(rec?.id, "rec-1");
        assert.equal(rec?.writers?.[0], "Chris Martin");
        assert.ok(calls[0].url.includes("/recording/rec-1"));
        assert.ok(calls[0].params.inc.includes("annotation"));
    });

    it("空 MBID 返回 null；失败返回 null", async () => {
        const get: MbGet = async () => {
            throw new Error("x");
        };
        assert.equal(await getRecordingByMbid(get, " "), null);
        assert.equal(await getRecordingByMbid(get, "rec-1"), null);
    });
});

describe("getArtistByMbid", () => {
    it("取 artist 的 formedYear（从 life-span.begin 解析）", async () => {
        const get: MbGet = async () => ({
            id: "a1",
            name: "Coldplay",
            country: "GB",
            genres: [{ name: "Rock" }],
            "life-span": { begin: "1996-09-01" },
        });
        const artist = await getArtistByMbid(get, "a1");
        assert.equal(artist?.formedYear, 1996);
        assert.equal(artist?.country, "GB");
    });

    it("无 life-span 时 formedYear 为 undefined", async () => {
        const get: MbGet = async () => ({ id: "a1", name: "X" });
        const artist = await getArtistByMbid(get, "a1");
        assert.equal(artist?.formedYear, undefined);
    });
});
