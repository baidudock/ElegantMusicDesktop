import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    toSimplifiedChinese,
    hasTraditionalChinese,
} from "./zh-convert.pure.ts";

describe("toSimplifiedChinese", () => {
    it("转换实测的 TheAudioDB 繁体传记片段", () => {
        const traditional =
            "泰勒·史薇芙特（英语：Taylor Swift，中国大陆譯作泰勒·斯威夫特，台湾譯作泰勒絲），美國鄉村音樂女創作歌手。这使得她成爲最畅销音乐人。";
        const simplified = toSimplifiedChinese(traditional);
        assert.ok(simplified.includes("译作泰勒丝"));
        assert.ok(simplified.includes("美国乡村音乐"));
        assert.ok(simplified.includes("这使得她成为"));
        assert.ok(simplified.includes("Taiwan") === false);
        assert.ok(simplified.includes("台湾译作"));
    });

    it("词级映射优先：台灣 → 台湾，不会因为单字拆散", () => {
        assert.equal(toSimplifiedChinese("台灣樂壇"), "台湾乐坛");
        assert.equal(toSimplifiedChinese("鄉村音樂"), "乡村音乐");
        assert.equal(toSimplifiedChinese("中國大陸"), "中国大陆");
    });

    it("纯英文与非中文文本保持不变", () => {
        assert.equal(toSimplifiedChinese("Coldplay is a rock band."), "Coldplay is a rock band.");
        assert.equal(toSimplifiedChinese("123 - +=/"), "123 - +=/");
    });

    it("已简体文本保持不变", () => {
        assert.equal(toSimplifiedChinese("这是一个简体中文句子"), "这是一个简体中文句子");
    });

    it("空值与非字符串返回空串", () => {
        assert.equal(toSimplifiedChinese(""), "");
        assert.equal(toSimplifiedChinese(null), "");
        assert.equal(toSimplifiedChinese(undefined), "");
        assert.equal(toSimplifiedChinese(123), "");
    });

    it("已收录的繁体字正常转换（如鬱→郁）", () => {
        assert.equal(toSimplifiedChinese("鬱悶"), "郁闷");
    });

    it("未收录的生僻繁体字原样保留", () => {
        assert.equal(toSimplifiedChinese("龘鱻"), "龘鱻");
    });

    it("维基中文摘要常见繁体词能正确转换", () => {
        assert.equal(
            toSimplifiedChinese("臺灣男歌手、詞曲作家、演員及製作人"),
            "台湾男歌手、词曲作家、演员及制作人",
        );
    });
});

describe("hasTraditionalChinese", () => {
    it("识别繁体字", () => {
        assert.equal(hasTraditionalChinese("音樂"), true);
        assert.equal(hasTraditionalChinese("譯作"), true);
        assert.equal(hasTraditionalChinese("這使得她成爲"), true);
    });

    it("简体与英文返回 false", () => {
        assert.equal(hasTraditionalChinese("音乐"), false);
        assert.equal(hasTraditionalChinese("Coldplay"), false);
    });

    it("空值返回 false", () => {
        assert.equal(hasTraditionalChinese(""), false);
        assert.equal(hasTraditionalChinese(null), false);
    });
});
