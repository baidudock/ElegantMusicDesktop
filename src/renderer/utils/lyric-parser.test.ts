import assert from "node:assert/strict";
import { describe, it } from "node:test";

import LyricParser from "./lyric-parser.ts";

const raw = [
    "[00:01.00]故事的小黄花",
    "[00:05.00]从出生那年就飘着",
    "[00:10.00]童年的荡秋千",
].join("\n");

/**
 * 网易云对**没有翻译**的歌也会返回 tlyric —— 里面只有时间戳、没有文字。
 * 真实样本：网易云「晴天」id=186016 的 tlyric。
 */
const stampOnlyTranslation = [
    "[00:00.950]",
    "[00:01.950]",
    "[00:02.950]",
    "[00:03.950]",
    "[00:04.950]",
    "[00:05.950]",
    "[00:28.950]",
    "[00:32.380]",
].join("\n");

const realTranslation = [
    "[00:01.00]The little yellow flower",
    "[00:05.00]Floating since the year I was born",
    "[00:10.00]The swing of childhood",
].join("\n");

describe("LyricParser 的翻译判定", () => {
    it("有真正的译文时 hasTranslation 为真", () => {
        const parser = new LyricParser(raw, { translation: realTranslation });
        assert.equal(parser.hasTranslation, true);
    });

    it("伪翻译（只有时间戳没有文字）不算有翻译", () => {
        const parser = new LyricParser(raw, {
            translation: stampOnlyTranslation,
        });
        assert.equal(parser.hasTranslation, false);
    });

    it("没有传译文时不算有翻译", () => {
        const parser = new LyricParser(raw);
        assert.equal(parser.hasTranslation, false);
    });

    it("译文时间戳与原文对不上时不算有翻译", () => {
        const parser = new LyricParser(raw, {
            translation: "[00:30.00]Totally different time",
        });
        assert.equal(parser.hasTranslation, false);
    });

    it("译文时间戳对得上时能取到每行的译文", () => {
        const parser = new LyricParser(raw, { translation: realTranslation });
        const items = parser.getLyricItems();
        assert.equal(items.length, 3);
        assert.equal(items[0].translation, "The little yellow flower");
        assert.equal(items[1].translation, "Floating since the year I was born");
    });

    it("伪翻译不会给任何一行挂上译文", () => {
        const parser = new LyricParser(raw, {
            translation: stampOnlyTranslation,
        });
        const items = parser.getLyricItems();
        assert.equal(
            items.every((item) => !item.translation?.trim()),
            true,
        );
    });

    it("只有译文没有原文时把译文当正文用", () => {
        const parser = new LyricParser("", { translation: realTranslation });
        assert.equal(parser.hasTranslation, false);
        assert.equal(parser.getLyricItems().length, 3);
    });
});
