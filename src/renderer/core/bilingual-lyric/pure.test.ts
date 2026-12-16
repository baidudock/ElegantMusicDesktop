import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    alignTranslation,
    decideBilingualMatch,
    decideNeteaseLyric,
    getLyricSpan,
    hasTranslationText,
    isNeteasePlatform,
    isSpanCompatible,
    parseTimedLrc,
    rankBilingualCandidate,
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

    it("大量中文夹零星英文制作名单不算已双语，仍去找真双语", () => {
        const noisy: string[] = [];
        for (let i = 0; i < 58; ++i) {
            noisy.push(`[00:${String(i).padStart(2, "0")}.00]第${i}句中文歌词`);
        }
        noisy.push("[01:00.00]Guitar: Johnny");
        noisy.push("[01:05.00]Mixed by Studio Y");
        // 当前歌词是「伪双语」，候选给出真正的译文 → 应当补上翻译
        const d = decideBilingualMatch(noisy.join("\n"), "", "", translation);
        assert.notEqual(d.reason, "already-bilingual");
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

describe("hasTranslationText", () => {
    it("只有时间戳没有文字的伪翻译不算有译文", () => {
        assert.equal(hasTranslationText(stampOnlyTranslation), false);
    });

    it("空值与空白不算有译文", () => {
        assert.equal(hasTranslationText(""), false);
        assert.equal(hasTranslationText("   \n  "), false);
        assert.equal(hasTranslationText(null), false);
        assert.equal(hasTranslationText(undefined), false);
    });

    it("有文字的翻译算有译文", () => {
        assert.equal(
            hasTranslationText("[00:01.00]First line\n[00:05.00]Second line"),
            true,
        );
    });

    it("只有元信息行不算有译文", () => {
        assert.equal(hasTranslationText("[ti:晴天]\n[ar:周杰伦]"), false);
    });
});

describe("decideBilingualMatch 与伪翻译", () => {
    it("当前是伪翻译时不当成「已经是双语」，继续去找真正的双语", () => {
        const d = decideBilingualMatch(
            main,
            stampOnlyTranslation,
            "",
            "[00:01.00]First line\n[00:05.00]Second line",
        );
        assert.equal(d.kind, "attach");
        assert.equal(d.reason, "translation-aligned");
    });

    it("候选是伪翻译时不采用它", () => {
        const d = decideBilingualMatch(main, "", "", stampOnlyTranslation);
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "candidate-not-bilingual");
    });
});

describe("isNeteasePlatform", () => {
    it("网易云系的平台名都认", () => {
        assert.equal(isNeteasePlatform("歌词聚合"), true);
        assert.equal(isNeteasePlatform("音乐排行榜"), true);
        assert.equal(isNeteasePlatform("热门歌单"), true);
        assert.equal(isNeteasePlatform("完整版搜索"), true);
        assert.equal(isNeteasePlatform("网易云音乐"), true);
        assert.equal(isNeteasePlatform("netease"), true);
    });

    it("其它平台不认", () => {
        assert.equal(isNeteasePlatform("QQ音乐"), false);
        assert.equal(isNeteasePlatform("酷狗音乐"), false);
        assert.equal(isNeteasePlatform("酷我音乐"), false);
        assert.equal(isNeteasePlatform("哔哩哔哩MV"), false);
        assert.equal(isNeteasePlatform("免费音乐聚合"), false);
    });

    it("名字里恰好带 163 的别的平台不误伤", () => {
        assert.equal(isNeteasePlatform("Hot163电台"), false);
        assert.equal(isNeteasePlatform("Radio 163"), true);
    });

    it("空值不认", () => {
        assert.equal(isNeteasePlatform(""), false);
        assert.equal(isNeteasePlatform(null), false);
        assert.equal(isNeteasePlatform(undefined), false);
    });
});

describe("rankBilingualCandidate", () => {
    const translation = [
        "[00:01.00]First line",
        "[00:05.00]Second line",
        "[00:09.00]Third line",
    ].join("\n");
    const inline = [
        "[00:01.00]第一句中文 First line",
        "[00:05.00]第二句中文 Second line",
        "[00:09.00]第三句中文 Third line",
    ].join("\n");

    it("网易来源且有翻译的优先级最高", () => {
        const r = rankBilingualCandidate({
            platform: "音乐排行榜",
            translation,
            rawLrc: main,
        });
        assert.equal(r.netease, true);
        assert.equal(r.hasTranslation, true);
        assert.equal(r.priority, 6);
    });

    it("网易来源的双语正文优先于其它来源的单语", () => {
        const netease = rankBilingualCandidate({
            platform: "歌词聚合",
            translation: "",
            rawLrc: inline,
        });
        const other = rankBilingualCandidate({
            platform: "QQ音乐",
            translation: "",
            rawLrc: "纯中文",
        });
        assert.ok(netease.priority > other.priority);
    });

    it("其它来源但有翻译的排在没有翻译的前面", () => {
        const withTrans = rankBilingualCandidate({
            platform: "QQ音乐",
            translation,
            rawLrc: main,
        });
        const without = rankBilingualCandidate({
            platform: "QQ音乐",
            translation: "",
            rawLrc: main,
        });
        assert.ok(withTrans.priority > without.priority);
    });

    it("伪翻译不算有译文", () => {
        const r = rankBilingualCandidate({
            platform: "音乐排行榜",
            translation: stampOnlyTranslation,
            rawLrc: main,
        });
        assert.equal(r.hasTranslation, false);
        assert.equal(r.priority, 4);
    });

    it("全空输入不抛异常", () => {
        const r = rankBilingualCandidate({});
        assert.equal(r.priority, 0);
        assert.equal(r.netease, false);
        assert.equal(r.hasTranslation, false);
        assert.equal(r.inlineBilingual, false);
    });
});

describe("保底：整份采用网易歌词 decideNeteaseLyric", () => {
    it("有独立真译文时整份采用原文 + 译文，不做跨音源对齐", () => {
        // 网易原文与译文时间戳完全一致（天生一套时间轴）
        const neteaseRaw = [
            "[00:00.00]晴天",
            "[00:03.20]故事的小黄花",
            "[00:07.50]从出生那年就飘着",
        ].join("\n");
        const neteaseTrans = [
            "[00:00.00]Sunny Day",
            "[00:03.20]The little yellow flower of childhood",
            "[00:07.50]Floating since the year of birth",
        ].join("\n");
        const d = decideNeteaseLyric(neteaseRaw, neteaseTrans);
        assert.equal(d.kind, "replace");
        assert.equal(d.rawLrc, neteaseRaw);
        assert.equal(d.translation, neteaseTrans);
        assert.equal(d.alignedCount, 3);
        assert.equal(d.reason, "netease-with-translation");
    });

    it("译文时间戳与原文不同也不丢行——因为整份采用不再对齐", () => {
        // 旧算法在此场景会因对齐率不足而失败；新算法直接整份采用
        const raw = [
            "[00:01.00]第一句",
            "[00:05.00]第二句",
            "[00:09.00]第三句",
        ].join("\n");
        const trans = [
            "[01:12.30]Line one",
            "[01:19.80]Line two",
            "[01:25.00]Line three",
        ].join("\n");
        const d = decideNeteaseLyric(raw, trans);
        assert.equal(d.kind, "replace");
        assert.equal(d.translation, trans);
        assert.equal(d.alignedCount, 3);
    });

    it("正文是中英混排时整份采用正文", () => {
        const inline = [
            "[00:01.00]第一句中文 First line",
            "[00:05.00]第二句中文 Second line",
            "[00:09.00]第三句中文 Third line",
        ].join("\n");
        const d = decideNeteaseLyric(inline, "");
        assert.equal(d.kind, "replace");
        assert.equal(d.rawLrc, inline);
        assert.equal(d.reason, "netease-inline-bilingual");
        assert.equal(d.alignedCount, 3);
    });

    it("伪翻译（只有时间戳无文字）不算双语，跳过", () => {
        const raw = [
            "[00:01.00]第一句",
            "[00:05.00]第二句",
            "[00:09.00]第三句",
        ].join("\n");
        const d = decideNeteaseLyric(raw, stampOnlyTranslation);
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "netease-not-bilingual");
    });

    it("纯单语、无译文时跳过", () => {
        const raw = [
            "[00:01.00]第一句中文",
            "[00:05.00]第二句中文",
            "[00:09.00]第三句中文",
        ].join("\n");
        const d = decideNeteaseLyric(raw, "");
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "netease-not-bilingual");
    });

    it("歌词时间轴行太少时不采用", () => {
        const d = decideNeteaseLyric("[00:01.00]只有一句", "");
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "netease-no-timed-lyric");
    });

    it("全空输入不抛异常", () => {
        assert.equal(decideNeteaseLyric("", "").kind, "skip");
        assert.equal(decideNeteaseLyric(null, null).kind, "skip");
    });

    it("同曲：候选与当前歌词跨度接近时整份采用", () => {
        const current = [
            "[00:00.00]作词:某人",
            "[00:12.00]第一句",
            "[01:30.00]第二句",
            "[03:45.00]最后一句",
        ].join("\n");
        const candidate = [
            "[00:00.00]作词:某人",
            "[00:12.30]First line",
            "[01:31.00]Second line",
            "[03:44.00]Last line",
        ].join("\n");
        const trans = [
            "[00:12.30]第一句译文",
            "[01:31.00]第二句译文",
            "[03:44.00]最后译文",
        ].join("\n");
        const d = decideNeteaseLyric(candidate, trans, current);
        assert.equal(d.kind, "replace");
        assert.equal(d.reason, "netease-with-translation");
    });

    it("错歌：候选跨度远小于当前歌词时拒绝（同名翻唱/片段）", () => {
        const current = [
            "[00:00.00]作词",
            "[00:12.00]第一句",
            "[01:30.00]第二句",
            "[03:45.00]最后一句",
        ].join("\n");
        const candidate = [
            "[00:00.00]作词",
            "[00:05.00]First line",
            "[00:20.00]Second line",
            "[00:48.00]Last line",
        ].join("\n");
        const trans = [
            "[00:05.00]译文一",
            "[00:20.00]译文二",
            "[00:48.00]译文三",
        ].join("\n");
        const d = decideNeteaseLyric(candidate, trans, current);
        assert.equal(d.kind, "skip");
        assert.equal(d.reason, "netease-span-mismatch");
    });

    it("跨度校验不影响不入参的旧行为", () => {
        const raw = [
            "[00:05.00]First line",
            "[00:20.00]Second line",
            "[00:48.00]Last line",
        ].join("\n");
        const trans = ["[00:05.00]译文一", "[00:20.00]译文二", "[00:48.00]译文三"].join("\n");
        assert.equal(decideNeteaseLyric(raw, trans).kind, "replace");
    });
});

describe("时间跨度 getLyricSpan / isSpanCompatible", () => {
    it("计算首句到末句的跨度，排除元信息行", () => {
        const raw = [
            "[ti:标题]",
            "[00:00.00]作词:某人",
            "[00:10.00]第一句",
            "[01:20.00]中间句",
            "[02:30.00]最后一句",
        ].join("\n");
        const span = getLyricSpan(raw);
        assert.ok(span);
        assert.equal(span.startSec, 0);
        assert.equal(span.endSec, 150);
        assert.equal(span.spanSec, 150);
        assert.equal(span.lineCount, 4);
    });

    it("行数不足或跨度非正时返回 null（信息不足不拦截）", () => {
        assert.equal(getLyricSpan("[00:01.00]只有一句"), null);
        assert.equal(getLyricSpan(""), null);
        assert.equal(getLyricSpan(null), null);
        // 所有行同一时间戳，跨度 0
        const flat = [
            "[00:10.00]第一句",
            "[00:10.00]第二句",
            "[00:10.00]第三句",
            "[00:10.00]第四句",
        ].join("\n");
        assert.equal(getLyricSpan(flat), null);
    });

    it("任一方无有效跨度时视为兼容，避免误杀短歌词", () => {
        assert.equal(isSpanCompatible("", "[00:10.00]只有一句"), true);
        assert.equal(
            isSpanCompatible("[00:01.00]只有一句", "[00:10.00]只有一句"),
            true,
        );
    });

    it("跨度比 >= 0.6 视为同曲，低于则错配", () => {
        const mk = (lastSec: number) =>
            [
                "[00:00.00]作词",
                "[00:10.00]第一句",
                "[01:00.00]第二句",
                `[${String(Math.floor(lastSec / 60)).padStart(2, "0")}:${String(lastSec % 60).padStart(2, "0")}.00]末句`,
            ].join("\n");
        // 当前 200s，候选 150s → ratio 0.75，兼容
        assert.equal(isSpanCompatible(mk(200), mk(150)), true);
        // 当前 200s，候选 50s → ratio 0.25，错配
        assert.equal(isSpanCompatible(mk(200), mk(50)), false);
    });
});
