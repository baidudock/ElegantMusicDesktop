import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { searchItunesTrackByCandidates } from "./itunes-fallback.pure.ts";
import type { IItunesTrackRaw } from "./profile-merge.pure.ts";

function makeSearch(
    table: Record<string, IItunesTrackRaw>,
): {
        search: (
            candidate: string,
            artistInTerm: boolean,
        ) => Promise<IItunesTrackRaw | null>;
        calls: { candidate: string; artistInTerm: boolean }[];
    } {
    const calls: { candidate: string; artistInTerm: boolean }[] = [];
    return {
        calls,
        search: async (candidate, artistInTerm) => {
            calls.push({ candidate, artistInTerm });
            return table[`${candidate}|${artistInTerm}`] ?? null;
        },
    };
}

describe("searchItunesTrackByCandidates", () => {
    it("第一轮命中就返回，不再跑第二轮", async () => {
        const { search, calls } = makeSearch({
            "晴天|false": {
                trackName: "晴天",
                artistName: "周杰倫",
            } as IItunesTrackRaw,
        });
        const hit = await searchItunesTrackByCandidates(
            search,
            ["晴天"],
            "周杰伦",
        );
        assert.equal(hit?.artistName, "周杰倫");
        assert.equal(calls.length, 1);
        assert.equal(calls[0].artistInTerm, false);
    });

    it("★ 纯歌名搜不到时，第二轮带歌手命中目标作品", async () => {
        // 实测：term=Team 前排全是别人的同名歌；term=Team Natania 第一条即命中
        const { search, calls } = makeSearch({
            "Team|true": {
                trackName: "Team",
                artistName: "Natania",
            } as IItunesTrackRaw,
        });
        const hit = await searchItunesTrackByCandidates(
            search,
            ["Team"],
            "Natania",
        );
        assert.equal(hit?.artistName, "Natania");
        assert.equal(calls.length, 2);
        assert.equal(calls[0].artistInTerm, false);
        assert.equal(calls[1].artistInTerm, true);
    });

    it("无歌手时只跑第一轮", async () => {
        const { search, calls } = makeSearch({});
        const hit = await searchItunesTrackByCandidates(search, ["Team"]);
        assert.equal(hit, undefined);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].artistInTerm, false);
    });

    it("多个候选名：先逐个试纯歌名，全部落空再逐个试带歌手", async () => {
        const { search, calls } = makeSearch({
            "B|true": {
                trackName: "B",
                artistName: "X",
            } as IItunesTrackRaw,
        });
        const hit = await searchItunesTrackByCandidates(
            search,
            ["A", "B"],
            "X",
        );
        assert.equal(hit?.trackName, "B");
        assert.deepEqual(
            calls.map((c) => `${c.candidate}:${c.artistInTerm}`),
            ["A:false", "B:false", "A:true", "B:true"],
        );
    });

    it("两轮都没命中时返回 undefined", async () => {
        const { search } = makeSearch({});
        assert.equal(
            await searchItunesTrackByCandidates(search, ["Team"], "Natania"),
            undefined,
        );
    });
});
