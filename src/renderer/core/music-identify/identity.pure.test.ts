import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    IDENTITY_LEVELS,
    MIN_ACOUSTID_SCORE,
    MIN_TEXT_ARTIST_SIMILARITY,
    MIN_TEXT_TITLE_SIMILARITY,
    identityCacheKey,
    needsUserConfirmation,
    normalizeIdentityKey,
    normalizeIsrc,
    pickAcoustIdIdentity,
    pickIsrc,
    pickIsrcRecording,
    pickRecordingCandidate,
    readArtistCredit,
    resolveIdentity,
    similarity,
} from "./identity.pure.ts";

describe("常量契约", () => {
    it("IDENTITY_LEVELS 按优先级排列，共 5 级", () => {
        assert.deepEqual([...IDENTITY_LEVELS], ["L0", "L1", "L2", "L3", "L4"]);
    });

    it("各阈值处于合理区间", () => {
        assert.equal(MIN_ACOUSTID_SCORE, 0.5);
        assert.equal(MIN_TEXT_TITLE_SIMILARITY, 0.7);
        assert.equal(MIN_TEXT_ARTIST_SIMILARITY, 0.6);
        assert.ok(MIN_ACOUSTID_SCORE > 0 && MIN_ACOUSTID_SCORE < 1);
    });
});

describe("normalizeIdentityKey / similarity", () => {
    it("去标点、转小写、NFKC", () => {
        assert.equal(normalizeIdentityKey("  Hey, Jude! "), "heyjude");
        assert.equal(normalizeIdentityKey("《晴天》"), "晴天");
    });

    it("包含关系记 1，否则 Dice 系数", () => {
        assert.equal(similarity("Yesterday", "yesterday"), 1);
        assert.equal(similarity("Hey Jude", "Hey, Jude!"), 1);
        assert.equal(similarity("晴天", "晴 天"), 1);
        assert.ok(similarity("Hello", "Hola") < 0.5);
        assert.equal(similarity("", "anything"), 0);
    });
});

describe("normalizeIsrc / pickIsrc", () => {
    it("接受 12 位与 11 位，去连字符转大写", () => {
        assert.equal(normalizeIsrc("US-RC1-76-12345"), "USRC17612345");
        assert.equal(normalizeIsrc("us-rc1-76-12345"), "USRC17612345");
        assert.equal(normalizeIsrc("GBUM71029604"), "GBUM71029604");
        assert.equal(normalizeIsrc("USRC1761234"), "USRC1761234");
    });

    it("非法 ISRC 返回 null", () => {
        assert.equal(normalizeIsrc(""), null);
        assert.equal(normalizeIsrc("123"), null);
        assert.equal(normalizeIsrc("ABCDEFGHIJKLM"), null);
        assert.equal(normalizeIsrc("USRC1761234!"), null);
    });

    it("pickIsrc 支持字符串、数组与空值", () => {
        assert.equal(pickIsrc("US-RC1-76-12345"), "USRC17612345");
        assert.equal(pickIsrc(["", "GBUM71029604"]), "GBUM71029604");
        assert.equal(pickIsrc([]), null);
        assert.equal(pickIsrc(undefined), null);
    });
});

describe("readArtistCredit", () => {
    it("兼容字符串数组与对象数组", () => {
        assert.deepEqual(readArtistCredit(["A", "B"]), { name: "A B" });
        assert.deepEqual(
            readArtistCredit([
                { name: "Coldplay", artist: { id: "mbid-artist", name: "Coldplay" } },
            ]),
            { name: "Coldplay", artistId: "mbid-artist" },
        );
    });

    it("空值返回空名", () => {
        assert.deepEqual(readArtistCredit(undefined), { name: "" });
        assert.deepEqual(readArtistCredit([]), { name: "" });
    });
});

describe("pickRecordingCandidate（L3 文本）", () => {
    it("歌名与歌手都过线时选中 score 最高者", () => {
        const picked = pickRecordingCandidate(
            [
                {
                    id: "low",
                    score: 60,
                    title: "晴天",
                    "artist-credit": [{ name: "周杰伦" }],
                },
                {
                    id: "high",
                    score: 100,
                    title: "晴天",
                    "artist-credit": [{ name: "周杰伦" }],
                },
            ],
            "晴天",
            "周杰伦",
        );
        assert.equal(picked?.candidate.id, "high");
        assert.equal(picked?.titleSimilarity, 1);
        assert.equal(picked?.artistSimilarity, 1);
    });

    it("歌名对不上时拒绝（防同名误配）", () => {
        const picked = pickRecordingCandidate(
            [
                {
                    id: "x",
                    score: 100,
                    title: "完全不同的歌名",
                    "artist-credit": [{ name: "周杰伦" }],
                },
            ],
            "晴天",
            "周杰伦",
        );
        assert.equal(picked, null);
    });

    it("空候选返回 null", () => {
        assert.equal(pickRecordingCandidate([], "晴天", "周杰伦"), null);
        assert.equal(pickRecordingCandidate(undefined, "晴天", "周杰伦"), null);
    });
});

describe("pickIsrcRecording（L1 ISRC 直查）", () => {
    it("多条 recording 时取综合分最高者", () => {
        const picked = pickIsrcRecording(
            [
                {
                    id: "wrong",
                    score: 50,
                    title: "别的歌",
                    "artist-credit": [{ name: "别人" }],
                },
                {
                    id: "right",
                    score: 100,
                    title: "晴天",
                    "artist-credit": [{ name: "周杰伦" }],
                },
            ],
            { title: "晴天", artist: "周杰伦" },
        );
        assert.equal(picked?.id, "right");
    });

    it("空列表返回 null", () => {
        assert.equal(pickIsrcRecording([], { title: "晴天" }), null);
    });
});

describe("pickAcoustIdIdentity（L2 指纹）", () => {
    it("取分数最高且带 recording 的 result", () => {
        const identity = pickAcoustIdIdentity([
            {
                score: 0.4,
                recordings: [{ id: "low" }],
            },
            {
                score: 0.95,
                recordings: [
                    {
                        id: "rec-1",
                        title: "晴天",
                        artists: [{ id: "art-1", name: "周杰伦" }],
                        releasegroups: [{ id: "rg-1", title: "叶惠美" }],
                    },
                ],
            },
        ]);
        assert.deepEqual(identity, {
            recordingMbid: "rec-1",
            artistMbid: "art-1",
            releaseGroupMbid: "rg-1",
            title: "晴天",
            artist: "周杰伦",
            score: 0.95,
        });
    });

    it("低分（低于 MIN_ACOUSTID_SCORE）或没有 recording 时返回 null", () => {
        assert.equal(
            pickAcoustIdIdentity([{ score: 0.2, recordings: [{ id: "r" }] }]),
            null,
        );
        assert.equal(
            pickAcoustIdIdentity([{ score: 0.99, recordings: [] }]),
            null,
        );
        assert.equal(pickAcoustIdIdentity([]), null);
    });
});

describe("resolveIdentity：分级短路", () => {
    it("L0 缓存命中即短路，不再看后面的输入", () => {
        const res = resolveIdentity({
            tags: { title: "晴天", artist: "周杰伦" },
            cached: {
                recordingMbid: "cached-rec",
                artistMbid: "cached-art",
                method: "acoustid",
                confidence: 0.9,
            },
            acoustidResults: [
                { score: 0.99, recordings: [{ id: "should-not-be-used" }] },
            ],
        });
        assert.equal(res.level, "L0");
        assert.equal(res.method, "cache");
        assert.equal(res.recordingMbid, "cached-rec");
        assert.equal(res.degraded, false);
        assert.equal(res.needsConfirmation, false);
    });

    it("L1 ISRC 直查命中", () => {
        const res = resolveIdentity({
            tags: { title: "晴天", artist: "周杰伦", isrc: "US-RC1-76-12345" },
            isrcRecordings: [
                {
                    id: "isrc-rec",
                    score: 100,
                    title: "晴天",
                    "artist-credit": [{ name: "周杰伦" }],
                },
            ],
        });
        assert.equal(res.level, "L1");
        assert.equal(res.method, "isrc");
        assert.equal(res.recordingMbid, "isrc-rec");
        assert.ok(res.confidence >= 0.9);
    });

    it("L2 AcoustID 指纹命中，置信度取指纹分数", () => {
        const res = resolveIdentity({
            tags: { title: "晴天", artist: "周杰伦" },
            acoustidResults: [
                {
                    score: 0.88,
                    recordings: [
                        {
                            id: "rec-a",
                            title: "晴天",
                            artists: [{ id: "art-a", name: "周杰伦" }],
                            releasegroups: [{ id: "rg-a", title: "叶惠美" }],
                        },
                    ],
                },
            ],
        });
        assert.equal(res.level, "L2");
        assert.equal(res.method, "acoustid");
        assert.equal(res.recordingMbid, "rec-a");
        assert.equal(res.artistMbid, "art-a");
        assert.equal(res.releaseGroupMbid, "rg-a");
        assert.equal(res.confidence, 0.88);
    });

    it("L3 文本命中且未确认时标记 needsConfirmation", () => {
        const res = resolveIdentity({
            tags: { title: "晴天", artist: "周杰伦" },
            textCandidates: [
                {
                    id: "text-rec",
                    score: 100,
                    title: "晴天",
                    "artist-credit": [{ name: "周杰伦" }],
                },
            ],
        });
        assert.equal(res.level, "L3");
        assert.equal(res.method, "text");
        assert.equal(res.needsConfirmation, true);
        assert.equal(needsUserConfirmation(res), true);
    });

    it("L3 用户已确认（confirmedMbid 匹配）后 needsConfirmation 变 false", () => {
        const res = resolveIdentity({
            tags: { title: "晴天", artist: "周杰伦" },
            textCandidates: [
                {
                    id: "text-rec",
                    score: 100,
                    title: "晴天",
                    "artist-credit": [{ name: "周杰伦" }],
                },
            ],
            confirmedMbid: "text-rec",
        });
        assert.equal(res.level, "L3");
        assert.equal(res.needsConfirmation, false);
        assert.equal(needsUserConfirmation(res), false);
    });

    it("L4 全部失败时降级为仅本地标签", () => {
        const res = resolveIdentity({
            tags: { title: "晴天", artist: "周杰伦" },
        });
        assert.equal(res.level, "L4");
        assert.equal(res.method, "none");
        assert.equal(res.degraded, true);
        assert.equal(res.confidence, 0);
        assert.equal(res.title, "晴天");
        assert.equal(res.artist, "周杰伦");
        assert.equal(res.needsConfirmation, false);
    });
});

describe("identityCacheKey", () => {
    it("相同输入恒得相同键；文件大小或 mtime 变化则键变化", () => {
        const a = identityCacheKey("/music/qingtian.flac", 30_000_000, 1_700_000_000_000);
        const b = identityCacheKey("/music/qingtian.flac", 30_000_000, 1_700_000_000_000);
        const sizeChanged = identityCacheKey("/music/qingtian.flac", 30_000_001, 1_700_000_000_000);
        const mtimeChanged = identityCacheKey("/music/qingtian.flac", 30_000_000, 1_700_000_000_001);
        assert.equal(a, b);
        assert.notEqual(a, sizeChanged);
        assert.notEqual(a, mtimeChanged);
        assert.ok(a.startsWith("id_"));
    });

    it("mtime 的小数部分不影响键（trunc）", () => {
        const a = identityCacheKey("/music/a.flac", 100, 1_700_000_000_000);
        const b = identityCacheKey("/music/a.flac", 100, 1_700_000_000_000.9);
        assert.equal(a, b);
    });
});
