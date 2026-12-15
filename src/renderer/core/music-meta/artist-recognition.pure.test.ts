import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    RECOGNITION_TITLE_THRESHOLD,
    cleanRecognizedArtist,
    decideArtistRecognition,
    isWeakArtist,
    summarizeArtistRecognition,
    titleSimilarity,
} from "./artist-recognition.pure.ts";

describe("声音识别歌手：常量", () => {
    it("歌名相似度阈值为 0.3", () => {
        assert.equal(RECOGNITION_TITLE_THRESHOLD, 0.3);
        assert.ok(RECOGNITION_TITLE_THRESHOLD > 0 && RECOGNITION_TITLE_THRESHOLD < 1);
    });
});

describe("cleanRecognizedArtist", () => {
    it("NFKC 归一化并压缩空白", () => {
        assert.equal(cleanRecognizedArtist("  Ｓｈａｋｉｎ＇   Ｓｔｅｖｅｎｓ  "), "Shakin' Stevens");
    });

    it("去掉 YouTube 自动生成的 - Topic 后缀", () => {
        assert.equal(cleanRecognizedArtist("Shakin' Stevens - Topic"), "Shakin' Stevens");
    });

    it("去掉括号里的官方标注", () => {
        assert.equal(cleanRecognizedArtist("Carpenters (Official Audio)"), "Carpenters");
        assert.equal(cleanRecognizedArtist("周杰伦【官方 MV】"), "周杰伦");
    });

    it("通用占位名返回空串", () => {
        for (const value of ["Various Artists", "Unknown Artist", "群星", "未知", "N/A", "-", "123456"]) {
            assert.equal(cleanRecognizedArtist(value), "", value);
        }
    });

    it("异常长文本返回空串", () => {
        assert.equal(cleanRecognizedArtist("x".repeat(60)), "");
    });

    it("正常歌手名原样保留", () => {
        assert.equal(cleanRecognizedArtist("Shakin' Stevens"), "Shakin' Stevens");
        assert.equal(cleanRecognizedArtist("周杰伦"), "周杰伦");
    });

    it("非字符串输入安全降级", () => {
        assert.equal(cleanRecognizedArtist(null), "");
        assert.equal(cleanRecognizedArtist(undefined), "");
        assert.equal(cleanRecognizedArtist(42), "");
    });
});

describe("isWeakArtist", () => {
    it("空值 / 过长文本是弱歌手", () => {
        assert.equal(isWeakArtist(""), true);
        assert.equal(isWeakArtist(null), true);
        assert.equal(isWeakArtist("x".repeat(30)), true);
    });

    it("通用占位名与歌单/UP主名是弱歌手", () => {
        for (const value of [
            "Various Artists", "群星", "Unknown", "音乐私藏馆", "全球典藏音乐",
            "某UP主", "官方频道", "欧美金曲", "【4K】精选合集",
        ]) {
            assert.equal(isWeakArtist(value), true, value);
        }
    });

    it("链接、括号营销文本不是歌手", () => {
        assert.equal(isWeakArtist("https://example.com"), true);
        assert.equal(isWeakArtist("《Because I Love You》"), true);
    });

    it("正常歌手不是弱歌手", () => {
        for (const value of ["Shakin' Stevens", "周杰伦", "Carpenters", "MAGIC!"]) {
            assert.equal(isWeakArtist(value), false, value);
        }
    });
});

describe("titleSimilarity", () => {
    it("完全相同与包含关系都记 1", () => {
        assert.equal(titleSimilarity("Because I Love You", "Because I Love You"), 1);
        assert.equal(
            titleSimilarity("奥斯卡金曲！《Because I Love You》百听不厌", "Because I Love You"),
            1,
        );
        assert.equal(titleSimilarity("RUDE!", "RUDE! (Remix)"), 1);
    });

    it("大小写 / 全角 / 标点不影响比对", () => {
        assert.equal(titleSimilarity("Ｂｅｃａｕｓｅ　Ｉ　Ｌｏｖｅ　Ｙｏｕ", "because i love you"), 1);
    });

    it("相近歌名给高分，无关歌名给低分", () => {
        assert.ok(titleSimilarity("Yesterday Once More", "Yesterday Once More (Live)") >= 0.8);
        assert.ok(titleSimilarity("Because I Love You", "Completely Different Song") < 0.3);
    });

    it("空值记 0", () => {
        assert.equal(titleSimilarity("", "Because I Love You"), 0);
        assert.equal(titleSimilarity("Because I Love You", null), 0);
    });
});

describe("decideArtistRecognition", () => {
    it("噪声歌手 + 歌名匹配 → 写入完整 override", () => {
        const d = decideArtistRecognition({
            rawTitle: "奥斯卡金曲！《Because I Love You》百听不厌",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            recognizedTitle: "Because I Love You",
            recognizedArtist: "Shakin' Stevens - Topic",
        });
        assert.equal(d.reason, "applied");
        assert.equal(d.artist, "Shakin' Stevens");
        assert.deepEqual(d.override, { artist: "Shakin' Stevens" });
        assert.equal(d.similarity, 1);
    });

    it("保留已有的标题/专辑覆盖，不被批量识别清掉", () => {
        const d = decideArtistRecognition({
            rawTitle: "【4K】Yesterday Once More 中英字幕",
            rawArtist: "某UP主",
            effectiveTitle: "Yesterday Once More",
            recognizedTitle: "Yesterday Once More",
            recognizedArtist: "Carpenters",
            existing: { title: "Yesterday Once More", album: "Now & Then" },
        });
        assert.equal(d.reason, "applied");
        assert.deepEqual(d.override, {
            title: "Yesterday Once More",
            album: "Now & Then",
            artist: "Carpenters",
        });
    });

    it("识别歌手与当前显示值相同 → 幂等不写盘", () => {
        const d = decideArtistRecognition({
            rawTitle: "Because I Love You",
            rawArtist: "Shakin' Stevens",
            effectiveTitle: "Because I Love You",
            recognizedTitle: "Because I Love You",
            recognizedArtist: "Shakin' Stevens",
        });
        assert.equal(d.reason, "unchanged");
        assert.equal(d.override, null);
    });

    it("识别歌名与当前歌名无关 → 拒绝，防止认错歌贴错歌手", () => {
        const d = decideArtistRecognition({
            rawTitle: "《Because I Love You》",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            recognizedTitle: "Completely Different Song",
            recognizedArtist: "Someone Else",
        });
        assert.equal(d.reason, "title_mismatch");
        assert.equal(d.override, null);
        assert.ok(d.similarity < RECOGNITION_TITLE_THRESHOLD);
    });

    it("识别结果没有歌手 → 不写盘", () => {
        const d = decideArtistRecognition({
            rawTitle: "《Yesterday Once More》",
            rawArtist: "某UP主",
            effectiveTitle: "Yesterday Once More",
            recognizedTitle: "Yesterday Once More",
            recognizedArtist: "Various Artists",
        });
        assert.equal(d.reason, "no_artist");
        assert.equal(d.override, null);
    });

    it("用户手动改过的歌手绝不改写", () => {
        const d = decideArtistRecognition({
            rawTitle: "Because I Love You",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            recognizedTitle: "Because I Love You",
            recognizedArtist: "Shakin' Stevens",
            existing: { artist: "我自定义的歌手" },
        });
        assert.equal(d.reason, "manual_override");
        assert.equal(d.override, null);
    });

    it("自动矫正清空成空串的歌手可以被识别结果补上", () => {
        const d = decideArtistRecognition({
            rawTitle: "Because I Love You",
            rawArtist: "全球典藏音乐",
            effectiveTitle: "Because I Love You",
            recognizedTitle: "Because I Love You",
            recognizedArtist: "Shakin' Stevens",
            existing: { title: "Because I Love You", artist: "" },
        });
        assert.equal(d.reason, "applied");
        assert.deepEqual(d.override, {
            title: "Because I Love You",
            artist: "Shakin' Stevens",
        });
    });

    it("已有可信歌手时不覆盖", () => {
        const d = decideArtistRecognition({
            rawTitle: "Because I Love You",
            rawArtist: "周杰伦",
            effectiveTitle: "Because I Love You",
            recognizedTitle: "Because I Love You",
            recognizedArtist: "Shakin' Stevens",
        });
        assert.equal(d.reason, "existing_artist");
        assert.equal(d.override, null);
    });

    it("不传 existing 时也能安全决策", () => {
        const d = decideArtistRecognition({
            rawTitle: "RUDE!",
            rawArtist: "",
            effectiveTitle: "RUDE!",
            recognizedTitle: "RUDE!",
            recognizedArtist: "MAGIC!",
            existing: null,
        });
        assert.equal(d.reason, "applied");
        assert.deepEqual(d.override, { artist: "MAGIC!" });
    });
});

describe("summarizeArtistRecognition", () => {
    it("混合结果按 reason 分类汇总", () => {
        const s = summarizeArtistRecognition([
            { reason: "applied" },
            { reason: "applied" },
            { reason: "unchanged" },
            { reason: "no_artist" },
            { reason: "title_mismatch" },
            { reason: "manual_override" },
            { reason: "existing_artist" },
        ]);
        assert.deepEqual(s, {
            total: 7,
            applied: 2,
            unchanged: 1,
            noArtist: 1,
            titleMismatch: 1,
            manualOverride: 1,
            existingArtist: 1,
            skipped: 5,
        });
    });

    it("空输入给出全零汇总", () => {
        assert.deepEqual(summarizeArtistRecognition([]), {
            total: 0,
            applied: 0,
            unchanged: 0,
            noArtist: 0,
            titleMismatch: 0,
            manualOverride: 0,
            existingArtist: 0,
            skipped: 0,
        });
    });

    it("未知 reason 只计入 total 与 skipped", () => {
        const s = summarizeArtistRecognition([{ reason: "failed" }, {}]);
        assert.equal(s.total, 2);
        assert.equal(s.applied, 0);
        assert.equal(s.skipped, 2);
    });
});
