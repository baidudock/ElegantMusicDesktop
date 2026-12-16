import { test } from "node:test";
import assert from "node:assert/strict";
import {
    countLyricTextLines,
    getSearchKeyword,
    getSearchTitle,
    hasBilingualText,
    hasTranslationText,
    isBilingualLyric,
} from "./lyric-util.ts";

test("有独立翻译字段的算双语", () => {
    assert.equal(
        isBilingualLyric("[00:00.00]我曾经跨过山和大海", "[00:00.00]I once crossed the sea"),
        true,
    );
});

test("只有原文、纯中文的不算双语", () => {
    assert.equal(
        isBilingualLyric("[00:00.00]我曾经跨过山和大海\n[00:05.00]也穿过人头攒动的海"),
        false,
    );
});

test("只有原文、纯英文的不算双语", () => {
    assert.equal(
        isBilingualLyric("[00:00.00]I once crossed the sea\n[00:05.00]and the mountains"),
        false,
    );
});

test("同一行里中英混排（合并式双语）算双语", () => {
    const raw = [
        "[00:00.00]我曾经跨过山和大海 (I once crossed the sea)",
        "[00:05.00]也穿过人头攒动的海 (and the crowded sea)",
    ].join("\n");
    assert.equal(isBilingualLyric(raw), true);
});

test("中文行与英文行交替（分行式双语）算双语", () => {
    const raw = [
        "[00:00.00]我曾经跨过山和大海",
        "[00:00.00]I once crossed the sea and the mountains",
        "[00:05.00]也穿过人头攒动的海",
        "[00:05.00]I also crossed the crowded sea",
    ].join("\n");
    assert.equal(isBilingualLyric(raw), true);
});

test("元信息里的英文歌手名不算双语", () => {
    const raw = [
        "[ti:晴天]",
        "[ar:周杰伦 Jay Chou]",
        "[00:00.00]故事的小黄花",
        "[00:05.00]从出生那年就飘着",
        "[00:10.00]童年的荡秋千",
        "[00:15.00]随记忆一直晃到现在",
    ].join("\n");
    assert.equal(isBilingualLyric(raw), false);
});

/**
 * 第三个真实缺陷：网易「晴天」id=186016 的原文里，58 行中文夹着
 * 2 行制作团队名单的英文（"Guitar: ..." / "Mixed by ..."）。
 * 旧的「英文行 >=2 且中文行 >=2」规则会把它误判成分行式双语，
 * 令自动匹配以为「已是双语」而提前退出。两种语言行数悬殊时不算双语。
 */
test("大量中文夹零星英文制作名单不算双语（行数悬殊）", () => {
    const lines = ["[ti:晴天]"];
    for (let i = 0; i < 58; ++i) {
        lines.push(`[00:${String(i).padStart(2, "0")}.00]第${i}句中文歌词`);
    }
    lines.push("[01:00.00]Guitar: Johnny");
    lines.push("[01:05.00]Mixed by Studio Y");
    const raw = lines.join("\n");
    assert.equal(hasBilingualText(raw), false);
    assert.equal(isBilingualLyric(raw), false);
});

test("只有一行混排不算（可能是偶然的一个英文缩写）", () => {
    const raw = [
        "[00:00.00]我曾经跨过山和大海 (I once crossed)",
        "[00:05.00]也穿过人头攒动的海",
        "[00:10.00]我曾经拥有着一切",
    ].join("\n");
    assert.equal(isBilingualLyric(raw), false);
});

test("空歌词不算双语", () => {
    assert.equal(isBilingualLyric("", ""), false);
    assert.equal(isBilingualLyric(null, null), false);
    assert.equal(isBilingualLyric(undefined, undefined), false);
});

test("hasBilingualText 与 isBilingualLyric 对同一段文字的判断一致", () => {
    const raw = [
        "[00:00.00]我曾经跨过山和大海",
        "[00:00.00]I once crossed the sea",
        "[00:05.00]也穿过人头攒动的海",
        "[00:05.00]I also crossed the crowded sea",
    ].join("\n");
    assert.equal(hasBilingualText(raw), true);
    assert.equal(isBilingualLyric(raw), true);
    assert.equal(hasBilingualText("[00:00.00]纯中文的一行"), false);
});

test("中英各只有一行时不算双语（零星一两句英文说明不了什么）", () => {
    const raw = [
        "[00:00.00]我曾经跨过山和大海",
        "[00:05.00]Hello",
        "[00:10.00]也穿过人头攒动的海",
    ].join("\n");
    assert.equal(isBilingualLyric(raw), false);
});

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

test("只有时间戳没有文字的伪翻译不算有译文", () => {
    assert.equal(hasTranslationText(stampOnlyTranslation), false);
    assert.equal(hasTranslationText(""), false);
    assert.equal(hasTranslationText(null), false);
    assert.equal(hasTranslationText(undefined), false);
});

test("伪翻译不会把单语歌词误判成双语", () => {
    const raw = [
        "[00:00.00]故事的小黄花",
        "[00:05.00]从出生那年就飘着",
        "[00:10.00]童年的荡秋千",
    ].join("\n");
    assert.equal(isBilingualLyric(raw, stampOnlyTranslation), false);
});

test("真正的译文仍然被认成双语", () => {
    const raw = [
        "[00:00.00]故事的小黄花",
        "[00:05.00]从出生那年就飘着",
        "[00:10.00]童年的荡秋千",
    ].join("\n");
    const translation = [
        "[00:00.95]飘着",
        "[00:01.95]的故事小黄花",
    ].join("\n");
    assert.equal(hasTranslationText(translation), true);
    assert.equal(isBilingualLyric(raw, translation), true);
});

test("译文里只有元信息行时不算有译文", () => {
    assert.equal(hasTranslationText("[ti:晴天]\n[ar:周杰伦]"), false);
});

test("countLyricTextLines 统计剥掉时间轴后的正文行数", () => {
    assert.equal(countLyricTextLines(stampOnlyTranslation), 0);
    assert.equal(
        countLyricTextLines("[00:01.00]第一行\n[00:02.00]第二行\n[ti:meta]"),
        2,
    );
    assert.equal(countLyricTextLines(""), 0);
});

test("getSearchTitle 剥掉修饰词保留歌名主体", () => {
    assert.equal(getSearchTitle("【无损高音质】夜曲"), "夜曲");
    assert.equal(getSearchTitle("稻香（Live版）"), "稻香");
    assert.equal(getSearchTitle("晴天"), "晴天");
});

test("getSearchTitle 不把英文歌名里的词当噪音", () => {
    assert.equal(getSearchTitle("Crying in the Rain"), "Crying in the Rain");
});

test("getSearchKeyword 拼成「歌名 歌手」", () => {
    assert.equal(getSearchKeyword("晴天", "周杰伦"), "晴天 周杰伦");
    assert.equal(getSearchKeyword("【无损音质】晴天", "周杰伦"), "晴天 周杰伦");
});

test("getSearchKeyword 歌手为空或与歌名相同时只返回歌名", () => {
    assert.equal(getSearchKeyword("晴天", ""), "晴天");
    assert.equal(getSearchKeyword("晴天", null), "晴天");
    assert.equal(getSearchKeyword("晴天", "晴天"), "晴天");
});

test("getSearchKeyword 空标题退化到歌手", () => {
    assert.equal(getSearchKeyword("", "周杰伦"), "周杰伦");
});
