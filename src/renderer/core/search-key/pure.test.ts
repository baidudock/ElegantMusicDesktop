import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    applyCorpusArtist,
    buildFreeTextQuery,
    buildSearchKey,
    buildSearchItem,
    hasEmbeddedArtist,
    stripArtistFromTitle,
    type ISearchKey,
} from "./pure.ts";
import { buildTitleCorpus } from "../track-title/pure.ts";

/** 构造一个最小条目 */
function item(platform: string, id: string, title?: string, artist?: string) {
    return { platform, id, title, artist } as IMusic.IMusicItem;
}

describe("buildSearchKey", () => {
    it("原样返回无修饰词的普通标题", () => {
        const key = buildSearchKey({ title: "晴天", artist: "周杰伦" });
        assert.equal(key.title, "晴天");
        assert.equal(key.artist, "周杰伦");
        assert.equal(key.keyword, "晴天 周杰伦");
    });

    it("剥掉画质标注但保留歌手", () => {
        const key = buildSearchKey({
            title: "【无损高音质】夜曲",
            artist: "周杰伦",
        });
        assert.equal(key.title, "夜曲");
        assert.equal(key.artist, "周杰伦");
        assert.equal(key.keyword, "夜曲 周杰伦");
        assert.ok(["extract", "clean"].includes(key.source));
    });

    it("剥掉版本标注", () => {
        const key = buildSearchKey({
            title: "稻香（Live版）",
            artist: "周杰伦",
        });
        assert.equal(key.title, "稻香");
    });

    it("剥掉影视综艺出处", () => {
        const key = buildSearchKey({
            title: "夏至未至（电视剧《夏至未至》插曲）",
            artist: "陈学冬",
        });
        assert.ok(!key.title.includes("电视剧"));
    });

    it("英文歌名里的词不当噪音处理", () => {
        const key = buildSearchKey({
            title: "Crying in the Rain",
            artist: "Everyman",
        });
        assert.equal(key.title, "Crying in the Rain");
    });

    it("meta 优先于一切", () => {
        const key = buildSearchKey({
            title: "【无损高音质】夜曲",
            artist: "错误的歌手",
            metaTitle: "夜曲",
            metaArtist: "周杰伦",
        });
        assert.equal(key.source, "meta");
        assert.equal(key.title, "夜曲");
        assert.equal(key.artist, "周杰伦");
        assert.equal(key.confidence, 1);
    });

    it("meta 只给了歌手时歌名仍用原样", () => {
        const key = buildSearchKey({
            title: "夜曲",
            artist: "错误的歌手",
            metaArtist: "周杰伦",
        });
        assert.equal(key.source, "meta");
        assert.equal(key.title, "夜曲");
        assert.equal(key.artist, "周杰伦");
    });

    it("meta 显式清空歌手：不回退到原始噪声歌手（自动矫正场景）", () => {
        // 自动矫正把「全球典藏音乐」这种噪声歌手清空为 "" 写进 meta。
        // 若用 `metaArtist || originalArtist`，空串会被当成没设置，
        // 回退成噪声歌手 → 搜索词变成「Hung Up 全球典藏音乐」。
        const key = buildSearchKey({
            title: "Hung Up- 全球典藏音乐",
            artist: "全球典藏音乐",
            metaTitle: "Hung Up",
            metaArtist: "",
        });
        assert.equal(key.source, "meta");
        assert.equal(key.title, "Hung Up");
        assert.equal(key.artist, "", "显式清空的歌手必须保持为空");
        assert.equal(key.keyword, "Hung Up", "搜索词不得带上噪声歌手");
    });

    it("meta 只清空歌手、歌名字段未设置：歌名用原样，歌手保持为空", () => {
        const key = buildSearchKey({
            title: "夜曲",
            artist: "全球典藏音乐",
            metaArtist: "",
        });
        assert.equal(key.title, "夜曲");
        assert.equal(key.artist, "");
        assert.equal(key.keyword, "夜曲");
    });

    it("meta 字段未设置（undefined）：仍回退原值（与显式清空区分）", () => {
        const key = buildSearchKey({
            title: "夜曲",
            artist: "周杰伦",
            metaTitle: undefined,
            metaArtist: undefined,
        });
        assert.notEqual(key.source, "meta");
        assert.equal(key.artist, "周杰伦", "未设置时才回退原值");
    });

    it("空标题退化为只有歌手", () => {
        const key = buildSearchKey({ title: "", artist: "周杰伦" });
        assert.equal(key.title, "");
        assert.equal(key.keyword, "周杰伦");
    });

    it("歌手与歌名相同时只保留歌名", () => {
        const key = buildSearchKey({ title: "晴天", artist: "晴天" });
        assert.equal(key.keyword, "晴天");
    });

    it("语料库命中时用规范写法", () => {
        // 语料库由 track-title 构造，这里只验证「语料库有命中时走 corpus 分支」
        const corpus = buildTitleCorpus([
            { title: "因为爱", artist: "陈晓东" },
            { title: "因为爱", artist: "陈晓东" },
            { title: "【无损高音质】因为爱", artist: "全球典藏音乐" },
        ]);
        const key = buildSearchKey({
            title: "【无损高音质】因为爱",
            artist: "全球典藏音乐",
            corpus,
        });
        assert.equal(key.source, "corpus");
        assert.equal(key.title, "因为爱");
        assert.equal(key.artist, "陈晓东");
    });

    it("歌名里夹带歌手时摘掉重复的那一份", () => {
        const key = buildSearchKey({
            title: "Hung Up- Madonna",
            artist: "Madonna",
        });
        assert.equal(key.artist, "Madonna");
        assert.ok(!key.title.includes("Madonna"));
        assert.equal(key.keyword, "Hung Up Madonna");
    });

    it("记录原始标题与原始歌手供对照", () => {
        const key = buildSearchKey({
            title: "【无损高音质】夜曲",
            artist: "周杰伦",
        });
        assert.equal(key.originalTitle, "【无损高音质】夜曲");
        assert.equal(key.originalArtist, "周杰伦");
    });
});

describe("stripArtistFromTitle", () => {
    it("摘掉尾部连字符分隔的歌手", () => {
        assert.equal(
            stripArtistFromTitle("Hung Up- Madonna", "Madonna"),
            "Hung Up",
        );
    });

    it("摘掉括号里的 feat 歌手", () => {
        assert.equal(
            stripArtistFromTitle("All I Want (feat. Bo Bruce)", "Bo Bruce"),
            "All I Want",
        );
    });

    it("歌手后面还有实质内容时不动", () => {
        assert.equal(
            stripArtistFromTitle("Hung Up- Madonna Remix", "Madonna"),
            null,
        );
    });

    it("歌名里没有歌手时返回 null", () => {
        assert.equal(stripArtistFromTitle("晴天", "周杰伦"), null);
    });

    it("摘完太短则放弃", () => {
        assert.equal(stripArtistFromTitle("A- Madonna", "Madonna"), null);
    });

    it("空输入返回 null", () => {
        assert.equal(stripArtistFromTitle("", "Madonna"), null);
        assert.equal(stripArtistFromTitle("晴天", ""), null);
    });
});

describe("hasEmbeddedArtist", () => {
    it("识别尾部连字符形态", () => {
        assert.equal(hasEmbeddedArtist("Hung Up- Madonna", "Madonna"), true);
    });

    it("识别括号 feat 形态", () => {
        assert.equal(
            hasEmbeddedArtist("All I Want (feat. Bo Bruce)", "Bo Bruce"),
            true,
        );
    });

    it("没有分隔符时不算", () => {
        assert.equal(hasEmbeddedArtist("Madonna", "Madonna"), false);
        assert.equal(hasEmbeddedArtist("晴天", "周杰伦"), false);
    });

    it("空输入不算", () => {
        assert.equal(hasEmbeddedArtist("", "Madonna"), false);
        assert.equal(hasEmbeddedArtist("晴天", ""), false);
    });
});

describe("buildFreeTextQuery", () => {
    it("剥掉画质标注", () => {
        assert.equal(
            buildFreeTextQuery("【无损高音质】夜曲"),
            "夜曲",
        );
    });

    it("剥掉版本标注", () => {
        assert.equal(buildFreeTextQuery("起风了 (钢琴版)"), "起风了");
    });

    it("普通词原样保留", () => {
        assert.equal(buildFreeTextQuery("晴天 周杰伦"), "晴天 周杰伦");
    });

    it("空输入返回空串", () => {
        assert.equal(buildFreeTextQuery(""), "");
        assert.equal(buildFreeTextQuery("   "), "");
    });

    it("剥光时回退原词", () => {
        assert.equal(buildFreeTextQuery("【无损高音质】"), "【无损高音质】");
    });

    it("语料库佐证时拆出歌名与歌手", () => {
        const corpus = buildTitleCorpus([
            { title: "Hung Up", artist: "Madonna" },
            { title: "Hung Up", artist: "Madonna" },
            { title: "Hung Up", artist: "Madonna" },
        ]);
        const result = buildFreeTextQuery("Hung Up- Madonna", corpus);
        assert.equal(result, "Hung Up Madonna");
    });

    it("语料库里没有这个歌手时不拆", () => {
        const corpus = buildTitleCorpus([
            { title: "晴天", artist: "周杰伦" },
            { title: "晴天", artist: "周杰伦" },
        ]);
        const result = buildFreeTextQuery("Some Song- Unknown Artist", corpus);
        assert.equal(result, "Some Song- Unknown Artist");
    });
});

describe("buildSearchItem", () => {
    it("换掉标题并补上歌手", () => {
        const original = item("163", "1", "【无损高音质】夜曲", "错误的歌手");
        const key: ISearchKey = {
            title: "夜曲",
            artist: "周杰伦",
            keyword: "夜曲 周杰伦",
            source: "corpus",
            confidence: 0.9,
            originalTitle: "【无损高音质】夜曲",
            originalArtist: "错误的歌手",
        };
        const cleaned = buildSearchItem(original, key);
        assert.equal(cleaned.title, "夜曲");
        assert.equal(cleaned.artist, "周杰伦");
        assert.equal(cleaned.platform, "163");
        assert.equal(cleaned.id, "1");
    });

    it("标题没变时原样返回同一个对象", () => {
        const original = item("163", "1", "夜曲", "周杰伦");
        const key: ISearchKey = {
            title: "夜曲",
            artist: "周杰伦",
            keyword: "夜曲 周杰伦",
            source: "raw",
            confidence: 0,
            originalTitle: "夜曲",
            originalArtist: "周杰伦",
        };
        assert.equal(buildSearchItem(original, key), original);
    });

    it("没有标题时不改", () => {
        const original = item("163", "1", "夜曲", "周杰伦");
        const key: ISearchKey = {
            title: "",
            artist: "周杰伦",
            keyword: "周杰伦",
            source: "raw",
            confidence: 0,
            originalTitle: "夜曲",
            originalArtist: "周杰伦",
        };
        assert.equal(buildSearchItem(original, key), original);
    });
});

describe("applyCorpusArtist —— 语料库补歌手（用户 12-17 澄清）", () => {
    it("噪声歌手被清空后，用语料库真实歌手重建搜索词", () => {
        const key: ISearchKey = {
            title: "Hung Up",
            artist: "", // 自动矫正清空了噪声歌手
            keyword: "Hung Up",
            source: "meta",
            confidence: 1,
            originalTitle: "Hung Up- 全球典藏音乐",
            originalArtist: "全球典藏音乐",
        };
        const result = applyCorpusArtist(key, "Madonna");
        assert.equal(result.artist, "Madonna");
        assert.equal(result.keyword, "Hung Up Madonna");
        // 原始信息保留供对照
        assert.equal(result.originalArtist, "全球典藏音乐");
    });

    it("歌手仍是噪声（未清空）时也补", () => {
        const key = buildSearchKey({
            title: "Hung Up",
            artist: "全球典藏音乐",
        });
        const result = applyCorpusArtist(key, "Madonna");
        assert.equal(result.artist, "Madonna");
        assert.equal(result.keyword, "Hung Up Madonna");
    });

    it("歌手已可信（周杰伦）时不覆盖", () => {
        const key = buildSearchKey({
            title: "夜曲",
            artist: "周杰伦",
        });
        const result = applyCorpusArtist(key, "其他歌手");
        assert.equal(result.artist, "周杰伦");
        assert.equal(result.keyword, "夜曲 周杰伦");
    });

    it("语料库候选为空时不补（保持原样）", () => {
        const key = buildSearchKey({ title: "Hung Up", artist: "" });
        const result = applyCorpusArtist(key, "");
        assert.equal(result, key, "没有候选时原样返回同一个对象");
    });

    it("语料库候选本身是噪声时不补", () => {
        const key = buildSearchKey({
            title: "Hung Up",
            artist: "",
        });
        const result = applyCorpusArtist(key, "全球典藏音乐");
        assert.equal(result.artist, "", "噪声候选不得写入");
    });

    it("只有歌手没有歌名时，keyword 就是歌手", () => {
        const key = buildSearchKey({ title: "", artist: "" });
        const result = applyCorpusArtist(key, "Madonna");
        assert.equal(result.keyword, "Madonna");
    });
});

describe("端到端：自动矫正 → 搜索词补真实歌手（用户 12-17 澄清）", () => {
    it("矫正清空噪声歌手后，搜索词 = 干净歌名 + 语料库真实歌手", () => {
        // 场景：库里有干净的《Hung Up》- Madonna；用户条目是脏的
        const corpus = buildTitleCorpus([
            { title: "Hung Up", artist: "Madonna" },
            { title: "Hung Up", artist: "Madonna" },
        ]);

        // 第一步：自动矫正结果 —— 歌名已清洗，噪声歌手被显式清空
        const key = buildSearchKey({
            title: "Hung Up- 全球典藏音乐",
            artist: "全球典藏音乐",
            metaTitle: "Hung Up",
            metaArtist: "", // 自动矫正写入的空串
            corpus,
        });
        // 矫正后：歌手保持为空，不再回退到噪声（本轮修复点 1）
        assert.equal(key.artist, "");
        assert.equal(key.title, "Hung Up");

        // 第二步：装配层用语料库补歌手（本轮修复点 2）
        // 这里直接验证纯函数 applyCorpusArtist；装配层只负责查 corpusArtistFor
        const finalKey = applyCorpusArtist(key, "Madonna");
        assert.equal(finalKey.artist, "Madonna");
        assert.equal(finalKey.keyword, "Hung Up Madonna",
            "搜索词必须是「歌名 + 真实歌手」，不是噪声歌手也不是只有歌名");
    });

    it("语料库也没有歌手时，退化为只用干净歌名（不编造）", () => {
        const key = buildSearchKey({
            title: "冷门歌曲- 全球典藏音乐",
            artist: "全球典藏音乐",
            metaTitle: "冷门歌曲",
            metaArtist: "",
        });
        assert.equal(key.artist, "");
        // 没有语料候选 → applyCorpusArtist 原样返回
        const finalKey = applyCorpusArtist(key, "");
        assert.equal(finalKey.keyword, "冷门歌曲",
            "查不到真实歌手时用干净歌名，绝不拼噪声歌手");
    });
});

describe("噪声歌手不进检索词（2026-12-19 P1）", () => {
    it("UP 主名被清空，检索词只剩干净歌名", () => {
        for (const [title, artist] of [
            ["Autumn Leaves", "飞翔的石头s"],
            ["Moonlight Shadow", "scot-1988"],
            ["Going Home", "音乐You选"],
            ["你给我听好", "Nunu王子尹 / - 翻自张碧晨"],
        ] as const) {
            const key = buildSearchKey({ title, artist });
            assert.equal(key.artist, "", artist);
            assert.equal(key.keyword, title, artist);
        }
    });

    it("真实歌手不受影响", () => {
        const key = buildSearchKey({ title: "夜曲", artist: "周杰伦" });
        assert.equal(key.keyword, "夜曲 周杰伦");
        // artistScore 会因「过长」「多歌手合写」降级，但形态不是噪声，不得清空
        assert.equal(
            buildSearchKey({ title: "Little Wing", artist: "The Jimi Hendrix Experience" })
                .keyword,
            "Little Wing The Jimi Hendrix Experience",
        );
        assert.equal(
            buildSearchKey({ title: "Cry on My Shoulder", artist: "Deutschland Sucht Den Superstar" })
                .keyword,
            "Cry on My Shoulder Deutschland Sucht Den Superstar",
        );
    });

    it("绿色版实测：两个 UP 主名噪声端到端治掉", () => {
        // ① meta.artist 被填成视频标题前缀；语料库里该歌名下只有 UP 主名
        const corpus = buildTitleCorpus([
            {
                title: "【B站最高音质·附场景】Eric Clapton -《Autumn Leaves》",
                artist: "飞翔的石头s",
            },
        ]);
        const autumn = applyCorpusArtist(
            buildSearchKey({
                title: "【B站最高音质·附场景】Eric Clapton -《Autumn Leaves》",
                artist: "飞翔的石头s",
                metaTitle: "Autumn Leaves",
                metaArtist: "【B站最高音质·附场景】Eric Clapton -《",
                corpus,
            }),
            "", // pickArtist 已排除 UP 主名 → 语料库给不出可信歌手
        );
        assert.equal(autumn.keyword, "Autumn Leaves");

        // ② meta 只覆盖标题，artist 仍是 B 站 ID 式 UP 主名
        const moonlight = buildSearchKey({
            title: "Moonlight Shadow（月光之影）--Dana Winner演唱--动态简谱",
            artist: "scot-1988",
            metaTitle: "Moonlight Shadow --Dana Winner演唱",
            corpus,
        });
        assert.equal(moonlight.keyword, "Moonlight Shadow");
    });
});
