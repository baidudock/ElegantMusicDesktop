import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    decideMusicMetaCorrection,
    type ICorrectionInput,
} from "./correct.pure.ts";

const decide = (input: ICorrectionInput) => decideMusicMetaCorrection(input);

describe("decideMusicMetaCorrection", () => {
    it("提取出干净歌名并统一歌手", () => {
        const r = decide({
            rawTitle: "奥斯卡金曲！《Because I Love You》因为我爱你，百听不厌",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            effectiveArtist: "Shakin' Stevens",
        });
        assert.equal(r.reason, "corrected");
        assert.deepEqual(r.changedFields, ["title", "artist"]);
        assert.deepEqual(r.override, {
            title: "Because I Love You",
            artist: "Shakin' Stevens",
        });
    });

    it("只改歌名时歌手不编造、不写入", () => {
        const r = decide({
            rawTitle: "【4K】Yesterday Once More 中英字幕",
            rawArtist: "某UP主",
            effectiveTitle: "Yesterday Once More",
            effectiveArtist: "某UP主",
        });
        assert.equal(r.reason, "corrected");
        assert.deepEqual(r.changedFields, ["title"]);
        assert.deepEqual(r.override, { title: "Yesterday Once More" });
    });

    it("只清洗歌手写法时不动歌名", () => {
        const r = decide({
            rawTitle: "Encore une fois",
            rawArtist: "Helene Segara -",
            effectiveTitle: "Encore une fois",
            effectiveArtist: "Helene Segara",
        });
        assert.equal(r.reason, "corrected");
        assert.deepEqual(r.changedFields, ["artist"]);
        assert.deepEqual(r.override, { artist: "Helene Segara" });
    });

    it("建议值与原始值一致时不写盘", () => {
        const r = decide({
            rawTitle: "RUDE!",
            rawArtist: "MAGIC!",
            effectiveTitle: "RUDE!",
            effectiveArtist: "MAGIC!",
        });
        assert.equal(r.reason, "unchanged");
        assert.equal(r.override, null);
        assert.deepEqual(r.changedFields, []);
    });

    it("建议值为空时宁可保留原值", () => {
        const r = decide({
            rawTitle: "某首歌",
            rawArtist: "某位歌手",
            effectiveTitle: "",
            effectiveArtist: "",
        });
        assert.equal(r.reason, "unchanged");
        assert.equal(r.override, null);
    });

    it("尊重用户手动改过的歌名（effective 即 meta 值）", () => {
        const r = decide({
            rawTitle: "脏标题：【4K】Yesterday Once More",
            rawArtist: "某UP主",
            effectiveTitle: "我改的名字",
            effectiveArtist: "某UP主",
            existing: { title: "我改的名字" },
        });
        assert.equal(r.reason, "unchanged");
        assert.equal(r.override, null);
    });

    it("已有覆盖时保留 album，不被批量矫正误清除", () => {
        const r = decide({
            rawTitle: "【4K】Hotel California 中英字幕",
            rawArtist: "Eagles -",
            effectiveTitle: "Hotel California",
            effectiveArtist: "Eagles",
            existing: { album: "The Very Best Of" },
        });
        assert.equal(r.reason, "corrected");
        assert.deepEqual(r.override, {
            title: "Hotel California",
            artist: "Eagles",
            album: "The Very Best Of",
        });
    });

    it("用户只改过歌名时，仍可矫正歌手且完整带回歌名", () => {
        const r = decide({
            rawTitle: "【4K】Hotel California 中英字幕",
            rawArtist: "Eagles -",
            effectiveTitle: "我改的名字",
            effectiveArtist: "Eagles",
            existing: { title: "我改的名字" },
        });
        assert.equal(r.reason, "corrected");
        assert.deepEqual(r.changedFields, ["artist"]);
        assert.deepEqual(r.override, {
            title: "我改的名字",
            artist: "Eagles",
        });
    });

    it("已改过歌手时不会被语料库结果覆盖", () => {
        const r = decide({
            rawTitle: "脏标题",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "脏标题",
            effectiveArtist: "我指定的歌手",
            existing: { artist: "我指定的歌手" },
        });
        assert.equal(r.reason, "unchanged");
        assert.equal(r.override, null);
    });

    it("第一次矫正结果作为新 existing 再决策时幂等", () => {
        const first = decide({
            rawTitle: "奥斯卡金曲！《Because I Love You》百听不厌",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            effectiveArtist: "Shakin' Stevens",
        });
        assert.equal(first.reason, "corrected");
        // 装配层写盘后，resolveEffectiveMusic 会命中 meta，直接返回覆盖值
        const second = decide({
            rawTitle: "奥斯卡金曲！《Because I Love You》百听不厌",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            effectiveArtist: "Shakin' Stevens",
            existing: first.override,
        });
        assert.equal(second.reason, "unchanged");
        assert.equal(second.override, null);
    });

    it("NFKC 归一化后相同的全角写法不产生无意义写入", () => {
        const r = decide({
            rawTitle: "Ｓｏｎｇ",
            rawArtist: "Ａｒｔｉｓｔ",
            effectiveTitle: "Song",
            effectiveArtist: "Artist",
        });
        assert.equal(r.reason, "unchanged");
        assert.equal(r.override, null);
    });

    it("空白与首尾空格安全处理", () => {
        const r = decide({
            rawTitle: "  Song  ",
            rawArtist: "  Artist  ",
            effectiveTitle: "Song",
            effectiveArtist: "Artist",
            existing: { album: "  " },
        });
        assert.equal(r.reason, "unchanged");
        assert.equal(r.override, null);
    });

    it("空输入不抛异常", () => {
        assert.equal(decide({}).reason, "unchanged");
        assert.equal(decide({ existing: null }).override, null);
    });
});
