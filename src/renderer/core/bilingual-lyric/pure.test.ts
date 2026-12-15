import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    alignTranslation,
    decideBilingualMatch,
    parseTimedLrc,
} from "./pure.ts";

const main = [
    "[ti:Blue]",
    "[00:01.00]第一句中文",
    "[00:05.00]第二句中文",
    "[00:09.00]第三句中文",
    "[00:13.00]第四句中文",
].join("\n");

describe("parseTimedLrc", () => {
    it("解析标准 LRC 并排除元信息行", () => {
        assert.deepEqual(parseTimedLrc(main), [
            { time: 1, text: "第一句中文" },
            { time: 5, text: "第二句中文" },
            { time: 9, text: "第三句中文" },
            { time: 13, text: "第四句中文" },
        ]);
    });

    it("同一行多个时间戳会展开并按时间排序", () => {
        const r = parseTimedLrc("[00:10.00][00:02.50]重复的一句");
        assert.deepEqual(r, [
            { time: 2.5, text: "重复的一句" },
            { time: 10, text: "重复的一句" },
        ]);
    });

    it("空输入与非字符串安全", () => {
        assert.deepEqual(parseTimedLrc(""), []);
        assert.deepEqual(parseTimedLrc(null), []);
        assert.deepEqual(parseTimedLrc(undefined), []);
    });
});

describe("alignTranslation", () => {
    it("带时间轴的翻译就近对齐，输出用主歌词的精确时间戳", () => {
        const trans = [
            "[00:01.10]First line",
            "[00:05.20]Second line",
            "[00:09.00]Third line",
        ].join("\n");
        const aligned = alignTranslation(main, trans, 0.4);
        assert.equal(
            aligned,
            [
                "[00:01.00] First line",
                "[00:05.00] Second line",
                "[00:09.00] Third line",
            ].join("\n"),
        );
        assert.equal(parseTimedLrc(aligned).length, 3);
    });

    it("超过容差的翻译行被丢弃", () => {
        const aligned = alignTranslation(main, "[00:02.90]Too late", 0.4);
        assert.equal(aligned, "");
    });

    it("没有时间轴的纯文本翻译按行序对应", () => {
        const aligned = alignTranslation(main, "First line\nSecond line\nThird line");
        assert.equal(parseTimedLrc(aligned).length, 3);
        assert.equal(parseTimedLrc(aligned)[0].time, 1);
        assert.equal(parseTimedLrc(aligned)[1].text, "Second line");
    });

    it("主歌词没有时间轴时返回空串", () => {
        assert.equal(alignTranslation("纯文本", "translation"), "");
    });

    it("容差被限制在 0~2 秒之间", () => {
        const aligned = alignTranslation(main, "[00:01.50]Half second", 99);
        assert.equal(aligned, "[00:01.00] Half second");
    });
});

describe("decideBilingualMatch", () => {
    const translation = [
        "[00:01.00]First line",
        "[00:05.00]Second line",
        "[00:09.00]Third line",
        "[00:13.00]Fourth line",
    ].join("\n");

    it("当前已有独立翻译时不动", () => {
        const d = decideBilingualMatch(main, translation, "", "");
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "already-bilingual");
    });

    it("当前正文就是中英混排时不动", () => {
        const inline = [
            "[00:01.00]第一句中文 First line",
            "[00:05.00]第二句中文 Second line",
            "[00:09.00]第三句中文 Third line",
        ].join("\n");
        const d = decideBilingualMatch(inline, "", "", translation);
        assert.equal(d.reason, "already-bilingual");
    });

    it("候选带独立翻译时补翻译，保留当前原文", () => {
        const d = decideBilingualMatch(main, "", "", translation);
        assert.equal(d.kind, "attach");
        assert.equal(d.reason, "translation-aligned");
        assert.equal(d.alignedCount, 4);
        assert.equal(d.rawLrc, undefined);
        assert.equal(parseTimedLrc(d.translation).length, 4);
    });

    it("对上的翻译行太少时拒绝，避免贴错歌", () => {
        const d = decideBilingualMatch(main, "", "", "[00:01.00]Only one");
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "candidate-not-bilingual");
    });

    it("候选是合并式双语时整份替换", () => {
        const inline = [
            "[00:01.00]第一句中文 First line",
            "[00:05.00]第二句中文 Second line",
            "[00:09.00]第三句中文 Third line",
            "[00:13.00]第四句中文 Fourth line",
        ].join("\n");
        const d = decideBilingualMatch(main, "", inline, "");
        assert.equal(d.kind, "replace");
        assert.equal(d.reason, "inline-bilingual");
        assert.equal(d.rawLrc, inline);
        assert.equal(d.alignedCount, 4);
    });

    it("候选只有单语原文时不匹配", () => {
        const d = decideBilingualMatch(main, "", "[00:01.00]单语", "");
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "candidate-not-bilingual");
    });

    it("主歌词没有时间轴时不匹配", () => {
        const d = decideBilingualMatch("纯文本歌词", "", "", translation);
        assert.equal(d.reason, "no-timed-main");
    });

    it("空输入不抛异常", () => {
        assert.equal(decideBilingualMatch("", "", "", "").kind, "skip");
        assert.equal(decideBilingualMatch(null, null, null, null).kind, "skip");
    });
});
