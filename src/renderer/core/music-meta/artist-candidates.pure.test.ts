import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    aggregateOnlineArtistCandidates,
    extractLocalArtistCandidates,
    mergeArtistCandidates,
} from "./artist-candidates.pure.ts";

describe("extractLocalArtistCandidates：本地文本线索", () => {
    it("书名号歌名后紧跟短横的歌手", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "《Because I Love You》- Shakin' Stevens",
                "全球典藏音乐",
                "Because I Love You",
            ),
            ["Shakin' Stevens"],
        );
    });

    it("歌手 - 歌名 顺序也能提取", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "Shakin' Stevens - Because I Love You",
                "",
                "Because I Love You",
            ),
            ["Shakin' Stevens"],
        );
    });

    it("原始歌手是合法歌手时直接作为候选", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "《Viva La Vida》动态歌词排版字幕",
                "Coldplay - ",
                "Viva La Vida",
            ),
            ["Coldplay"],
        );
    });

    it("原始歌手是噪声名时不作为候选", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "《Because I Love You》因为我爱你",
                "全球典藏音乐",
                "Because I Love You",
            ),
            [],
        );
    });

    it("多歌手混写噪声名时只保留可信的那部分", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "Because I Love You",
                "Shakin' Stevens / 全球典藏音乐",
                "Because I Love You",
            ),
            ["Shakin' Stevens"],
        );
    });

    it("合作组合（Simon & Garfunkel）不被拆散", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "The Sound of Silence",
                "Simon & Garfunkel",
                "The Sound of Silence",
            ),
            ["Simon & Garfunkel"],
        );
    });

    it("显式「演唱：」标签", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "Because I Love You 演唱：Shakin' Stevens",
                "全球典藏音乐",
                "Because I Love You",
            ),
            ["Shakin' Stevens"],
        );
    });

    it("视频描述型残留不会被当成歌手", () => {
        assert.deepEqual(
            extractLocalArtistCandidates(
                "奥斯卡金曲！《Because I Love You》因为我爱你，世界顶级音乐，百听不厌",
                "全球典藏音乐",
                "Because I Love You",
            ),
            [],
        );
    });

    it("歌手与歌名相同不算候选", () => {
        assert.deepEqual(
            extractLocalArtistCandidates("七里香", "七里香", "七里香"),
            [],
        );
    });

    it("空输入安全返回空数组", () => {
        assert.deepEqual(extractLocalArtistCandidates("", "", ""), []);
        assert.deepEqual(extractLocalArtistCandidates(null, null, null), []);
    });
});

describe("aggregateOnlineArtistCandidates：在线搜索结果聚合", () => {
    it("按歌名匹配聚合投票并过滤噪声歌手", () => {
        const result = aggregateOnlineArtistCandidates("Because I Love You", [
            {
                title: "《Because I Love You》动态歌词",
                artist: "Shakin' Stevens",
            },
            { title: "Because I Love You", artist: "Shakin' Stevens" },
            { title: "Because I Love You", artist: "全球典藏音乐" },
            { title: "Because I Love You", artist: "Carpenters" },
            { title: "Yesterday Once More", artist: "Carpenters" },
        ]);
        assert.deepEqual(result, ["Shakin' Stevens", "Carpenters"]);
    });

    it("歌名不匹配的条目一律不计票", () => {
        assert.deepEqual(
            aggregateOnlineArtistCandidates("Because I Love You", [
                { title: "另一个歌名", artist: "Somebody" },
                { title: "Because I Love You", artist: "" },
            ]),
            [],
        );
    });

    it("空输入安全返回空数组", () => {
        assert.deepEqual(aggregateOnlineArtistCandidates("", [
            { title: "x", artist: "y" },
        ]), []);
        assert.deepEqual(
            aggregateOnlineArtistCandidates("Some Song", []),
            [],
        );
    });
});

describe("mergeArtistCandidates：本地 + 在线合并", () => {
    it("本地在前、按归一化键去重", () => {
        assert.deepEqual(
            mergeArtistCandidates(
                ["Shakin' Stevens"],
                ["SHAKIN' STEVENS", "Carpenters"],
            ),
            ["Shakin' Stevens", "Carpenters"],
        );
    });

    it("非数组输入安全跳过", () => {
        assert.deepEqual(mergeArtistCandidates(null, ["Coldplay"]), ["Coldplay"]);
        assert.deepEqual(mergeArtistCandidates(["Coldplay"], undefined), [
            "Coldplay",
        ]);
    });
});
