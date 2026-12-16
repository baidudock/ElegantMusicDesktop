import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    ARTIST_NOISE_WORDS,
    TITLE_NOISE_PHRASES,
    artistScore,
    buildTitleCorpus,
    cleanArtist,
    extractTrackTitle,
    getEffectiveTitle,
    listCorpusArtistCandidates,
    normalizeTrackKey,
    resolveEffectiveMusic,
    resolveTitleCorpus,
    splitTrailingArtist,
    stripTailTag,
    type ICorpusEntry,
} from "./pure.ts";

describe("stripTailTag：尾部括号标注剥离", () => {
    it("剥离尾部的版本 / 来源 / feat 标注", () => {
        assert.equal(stripTailTag("Floorfiller (网友改编)"), "Floorfiller");
        assert.equal(
            stripTailTag("All I Want (feat. Bo Bruce) (Extended Mix)"),
            "All I Want",
        );
        assert.equal(stripTailTag("Yesterday Once More (Live)"), "Yesterday Once More");
        assert.equal(stripTailTag("Song Name [Remix]"), "Song Name");
    });

    it("尾部没有版本信号时不动", () => {
        assert.equal(stripTailTag("Song Name (Fragment)"), null);
        assert.equal(stripTailTag("Song Name"), null);
        assert.equal(stripTailTag(""), null);
        assert.equal(stripTailTag(null), null);
    });

    it("中间位置的括号不动（可能是影视标注）", () => {
        assert.equal(
            stripTailTag("事情是这样的 (《大话西游》片段)"),
            null,
        );
    });
});

describe("splitTrailingArtist：尾部「- 歌手」拆分", () => {
    const corpus = buildTitleCorpus([
        { title: "Hung Up", artist: "Madonna" },
        { title: "Happy", artist: "Oh Wonder" },
    ]);

    it("语料库确认尾部是歌手时拆出歌名", () => {
        const r = splitTrailingArtist("Hung Up- Madonna", corpus);
        assert.ok(r);
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "Madonna");
    });

    it("没有语料库佐证时一律不拆（宁漏勿错）", () => {
        assert.equal(splitTrailingArtist("Hung Up- Madonna"), null);
        assert.equal(splitTrailingArtist("Hung Up- Madonna", null), null);
    });

    it("尾部不是已知歌手时不拆", () => {
        assert.equal(splitTrailingArtist("Hung Up- 某路人甲", corpus), null);
    });

    it("歌手是噪声名时不拆", () => {
        assert.equal(splitTrailingArtist("Hung Up- Various Artists", corpus), null);
    });

    it("歌名段太短或含多个连字符时不拆", () => {
        assert.equal(splitTrailingArtist("A - Madonna", corpus), null);
        assert.equal(
            splitTrailingArtist("Justin Timberlake - Cry Me A River", corpus),
            null,
        );
    });
});

describe("resolveEffectiveMusic：用户反馈的三类脏歌名", () => {
    const corpus = buildTitleCorpus([
        { title: "Hung Up", artist: "Madonna" },
        { title: "Floorfiller", artist: "Technotronic" },
        { title: "All I Want", artist: "Kodaline" },
    ]);

    it("「歌名- 歌手」能与库里的规范写法并到一起", () => {
        const r = resolveEffectiveMusic("Hung Up- Madonna", "", { corpus });
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "Madonna");
        assert.equal(r.source, "corpus");
    });

    it("「歌手 - 歌名」方向同样能命中（真实歌单里两种写法都存在）", () => {
        const r = resolveEffectiveMusic("Madonna - Hung Up", "nakata-880939", {
            corpus,
        });
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "Madonna");
        assert.equal(r.source, "corpus");
    });

    it("多出来的部分不是已知歌手时不匹配", () => {
        const r = resolveEffectiveMusic("Hung Up- 某路人甲", "", { corpus });
        assert.equal(r.title, "Hung Up- 某路人甲");
        assert.equal(r.source, "raw");
    });

    it("尾部版本标注被剥离并命中库", () => {
        const r = resolveEffectiveMusic("Floorfiller (网友改编)", "", { corpus });
        assert.equal(r.title, "Floorfiller");
        assert.equal(r.artist, "Technotronic");
    });

    it("feat 与 Extended Mix 后缀被剥离并命中库", () => {
        const r = resolveEffectiveMusic(
            "All I Want (feat. Bo Bruce) (Extended Mix)",
            "",
            { corpus },
        );
        assert.equal(r.title, "All I Want");
        assert.equal(r.artist, "Kodaline");
    });

    it("库里没有这首歌时只清洗标题，不编造歌手", () => {
        const r = resolveEffectiveMusic("Unknown Song (网友改编)", "某UP主", {
            corpus,
        });
        assert.equal(r.title, "Unknown Song");
        assert.equal(r.artist, "某UP主");
        assert.equal(r.source, "extract");
    });
});

describe("extractTrackTitle：强信号提取", () => {
    it("用户示例：书名号里的歌名", () => {
        const r = extractTrackTitle(
            "奥斯卡金曲！《Because I Love You》因为我爱你，世界顶级音乐，百听不厌",
        );
        assert.equal(r.title, "Because I Love You");
        assert.equal(r.strategy, "quoted");
        assert.equal(r.changed, true);
        assert.ok(r.confidence >= 0.9);
        assert.match(r.originalTitle, /奥斯卡金曲/);
    });

    it("真实样本：Coldplay-《Viva La Vida》动态歌词排版字幕", () => {
        assert.equal(
            extractTrackTitle("Coldplay-《Viva La Vida》动态歌词排版字幕").title,
            "Viva La Vida",
        );
    });

    it("真实样本：【4K60FPS】Linkin Park林肯公园《In the end》 核能现场！摇滚万岁！", () => {
        assert.equal(
            extractTrackTitle(
                "【4K60FPS】Linkin Park林肯公园《In the end》 核能现场！摇滚万岁！",
            ).title,
            "In the end",
        );
    });

    it("书名号内还有版本标注时一并剥掉", () => {
        assert.equal(
            extractTrackTitle("《阳光总在风雨后（完整版）》许美静原唱").title,
            "阳光总在风雨后",
        );
        assert.equal(
            extractTrackTitle("Jewel的单曲《Stay Here Forever (Acoustic)》").title,
            "Stay Here Forever",
        );
    });

    it("【标签】前缀剥离，但保留歌名 - 歌手里的连字符", () => {
        const r = extractTrackTitle(
            "【贾斯汀汀布莱克】Justin Timberlake - Cry Me A River 中英字幕",
        );
        assert.equal(r.strategy, "labeled");
        assert.equal(r.title, "Justin Timberlake - Cry Me A River");
    });

    it("无书名号但含营销短语时走 noise 策略", () => {
        const r = extractTrackTitle("世界顶级音乐 卡农 百听不厌");
        assert.equal(r.strategy, "noise");
        assert.equal(r.title, "卡农");
    });
});

describe("extractTrackTitle：保守回退（不误伤）", () => {
    it("感叹号属于歌名本身的条目原样保留", () => {
        for (const title of ["RUDE!", "Yeah!", "Clean up!", "Can't Stop the Feeling!"]) {
            const r = extractTrackTitle(title);
            assert.equal(r.title, title, title);
            assert.equal(r.strategy, "none", title);
            assert.equal(r.changed, false, title);
        }
    });

    it("括号里的《》是影视标注，不当歌名", () => {
        for (const title of [
            "事情是这样的 (《大话西游》片段)",
            "人家是小甜甜 (《大话西游》片段)",
            "悟空出现！ (《大话西游》片段)",
        ]) {
            const r = extractTrackTitle(title);
            assert.equal(r.title, title, title);
            assert.equal(r.strategy, "none", title);
        }
    });

    it("含「经典」但不是营销短语的短标题不被切坏", () => {
        for (const title of ["欧美经典", "中文经典", "日韩经典", "卡农（经典钢琴版）"]) {
            assert.equal(extractTrackTitle(title).strategy, "none", title);
        }
    });

    it("多个书名号视为歧义，保守回退", () => {
        const title = "《A》与《B》对比";
        assert.equal(extractTrackTitle(title).strategy, "none");
        assert.equal(extractTrackTitle(title).title, title);
    });

    it("正常歌名不做任何改写", () => {
        for (const title of [
            "Happy - Oh Wonder",
            "Wish You Were Here - Pink Floyd",
            "When I Fall In Love (From \"Sleepless In Seattle\")",
            "Get Over The Barrier! -Roaring Version-",
        ]) {
            assert.equal(extractTrackTitle(title).strategy, "none", title);
            assert.equal(extractTrackTitle(title).title, title, title);
        }
    });

    it("空值 / 非字符串安全", () => {
        for (const value of [null, undefined, "", "   ", 123, {}, []]) {
            const r = extractTrackTitle(value);
            assert.equal(r.strategy, "none");
            assert.equal(r.changed, false);
        }
        assert.equal(extractTrackTitle(null).title, "");
    });

    it("提取后过短或空会回退", () => {
        const r = extractTrackTitle("《》百听不厌");
        assert.equal(r.strategy, "none");
    });
});

describe("常量契约", () => {
    it("TITLE_NOISE_PHRASES 是短语级词表", () => {
        assert.ok(Array.isArray(TITLE_NOISE_PHRASES));
        assert.ok(TITLE_NOISE_PHRASES.length >= 10);
        assert.ok(TITLE_NOISE_PHRASES.includes("奥斯卡金曲"));
        // 不能收录会切坏 `欧美经典` 的单词级噪声
        assert.equal((TITLE_NOISE_PHRASES as readonly string[]).includes("经典"), false);
    });

    it("ARTIST_NOISE_WORDS 覆盖 UP 主 / 歌单名特征", () => {
        assert.ok(Array.isArray(ARTIST_NOISE_WORDS));
        assert.ok(ARTIST_NOISE_WORDS.includes("音乐"));
        assert.ok(ARTIST_NOISE_WORDS.includes("various artists"));
    });
});

describe("getEffectiveTitle", () => {
    it("用户手动改过的标题优先且不再提取", () => {
        assert.equal(
            getEffectiveTitle("奥斯卡金曲！《Because I Love You》百听不厌", "我的备注"),
            "我的备注",
        );
    });

    it("关闭开关时原样返回", () => {
        const raw = "奥斯卡金曲！《Because I Love You》百听不厌";
        assert.equal(getEffectiveTitle(raw, undefined, false), raw);
    });

    it("默认开启时提取", () => {
        assert.equal(
            getEffectiveTitle("奥斯卡金曲！《Because I Love You》百听不厌"),
            "Because I Love You",
        );
        assert.equal(getEffectiveTitle(null), "");
    });
});

describe("cleanArtist / artistScore", () => {
    it("cleanArtist 去首尾装饰与尾随连字符", () => {
        assert.equal(cleanArtist("  Helene Segara -  "), "Helene Segara");
        assert.equal(cleanArtist("  Shakin' Stevens  "), "Shakin' Stevens");
        assert.equal(cleanArtist(null), "");
    });

    it("artistScore 压过 UP 主名，保留真歌手", () => {
        assert.equal(artistScore("全球典藏音乐", "Because I Love You") <= 0.1, true);
        assert.equal(artistScore("Shakin' Stevens", "Because I Love You"), 1);
        assert.equal(artistScore("Hélène Ségara", "Encore une fois"), 1);
    });

    it("artistScore 排除与歌名相同、Various Artists、过长描述", () => {
        assert.equal(artistScore("Wavin Flag", "Wavin Flag"), 0);
        assert.equal(artistScore("Various Artists", "Wavin' Flag"), 0.05);
        assert.equal(artistScore("Various Artists", "Wavin' Flag") < 0.1, true);
        assert.equal(artistScore("", "X"), 0);
        assert.equal(artistScore("这是一段特别特别长的视频标题描述文字用来测试回退逻辑是否正确", "X"), 0.1);
    });

    it("多歌手合写是合法写法", () => {
        assert.equal(artistScore("Timbaland / OneRepublic", "Apologize"), 0.85);
    });
});

describe("buildTitleCorpus / resolveTitleCorpus", () => {
    const entries: ICorpusEntry[] = [
        { title: "Because I Love You", artist: "全球典藏音乐" },
        { title: "Because I Love You", artist: "Shakin' Stevens" },
        { title: "Because I Love You (Live)", artist: "Shakin' Stevens" },
        { title: "Encore une fois", artist: "Helene Segara -" },
        { title: "Encore une Fois", artist: "Hélène Ségara" },
        { title: "Wavin Flag", artist: "Wavin Flag" },
    ];

    it("按归一化歌名聚合，并投票选出规范歌手", () => {
        const corpus = buildTitleCorpus(entries);
        assert.ok(corpus.groups.size >= 2);
        const hit = resolveTitleCorpus(corpus, "Because I Love You");
        assert.ok(hit);
        assert.equal(hit.exact, true);
        assert.equal(hit.title, "Because I Love You");
        assert.equal(hit.artist, "Shakin' Stevens");
        assert.equal(hit.confidence, 1);
    });

    it("与歌名相同的 artist 不会被选成歌手", () => {
        const hit = resolveTitleCorpus(buildTitleCorpus(entries), "Wavin Flag");
        assert.ok(hit);
        assert.equal(hit.artist, "");
    });

    it("只有 UP 主 / 歌单名时宁可留空，也不确认成规范歌手", () => {
        const corpus = buildTitleCorpus([
            { title: "In the end", artist: "音乐私藏馆" },
            { title: "In the end", artist: "音乐私藏馆" },
            { title: "In the end", artist: "音乐私藏馆" },
        ]);
        const hit = resolveTitleCorpus(corpus, "In the end");
        assert.ok(hit);
        assert.equal(hit.artist, "");
    });

    it("精确键命中时忽略大小写与标点差异", () => {
        const hit = resolveTitleCorpus(buildTitleCorpus(entries), "  BECAUSE I LOVE YOU!  ");
        assert.ok(hit);
        assert.equal(hit.title, "Because I Love You");
    });

    it("模糊命中返回 exact=false 且置信度低于 1", () => {
        const hit = resolveTitleCorpus(buildTitleCorpus(entries), "Because I Love Yoou");
        assert.ok(hit);
        assert.equal(hit.exact, false);
        assert.ok(hit.confidence > 0.6 && hit.confidence < 1);
    });

    it("差异过大 / 空语料 / 空标题返回 null", () => {
        const corpus = buildTitleCorpus(entries);
        assert.equal(resolveTitleCorpus(corpus, "完全不相关的另一首歌"), null);
        assert.equal(resolveTitleCorpus(null, "Because I Love You"), null);
        assert.equal(
            resolveTitleCorpus({ groups: new Map(), artistNames: new Set() }, "Because I Love You"),
            null,
        );
        assert.equal(resolveTitleCorpus(corpus, ""), null);
    });

    it("minScore 可调，抬高阈值会拒绝模糊命中", () => {
        const corpus = buildTitleCorpus(entries);
        assert.equal(resolveTitleCorpus(corpus, "Because I Love Yoou", 0.99), null);
    });

    it("构建时标题先经提取清洗", () => {
        const corpus = buildTitleCorpus([
            { title: "奥斯卡金曲！《Because I Love You》百听不厌", artist: "Shakin' Stevens" },
        ]);
        const hit = resolveTitleCorpus(corpus, "Because I Love You");
        assert.ok(hit);
        assert.equal(hit.artist, "Shakin' Stevens");
    });
});

describe("resolveEffectiveMusic：统一出口", () => {
    const corpus = buildTitleCorpus([
        { title: "Because I Love You", artist: "全球典藏音乐" },
        { title: "Because I Love You", artist: "Shakin' Stevens" },
    ]);

    it("meta 优先，且来源标记正确", () => {
        const r = resolveEffectiveMusic("噪声标题", "UP主", {
            metaTitle: "我改的歌名",
            corpus,
        });
        assert.equal(r.source, "meta");
        assert.equal(r.title, "我改的歌名");
        assert.equal(r.artist, "UP主");
        assert.equal(r.originalTitle, "噪声标题");
    });

    it("语料库命中时歌名与歌手一起统一", () => {
        const r = resolveEffectiveMusic(
            "奥斯卡金曲！《Because I Love You》百听不厌",
            "全球典藏音乐",
            { corpus },
        );
        assert.equal(r.source, "corpus");
        assert.equal(r.title, "Because I Love You");
        assert.equal(r.artist, "Shakin' Stevens");
        assert.equal(r.confidence, 1);
    });

    it("查不到的新歌走启发式提取，且不给它编造歌手", () => {
        const r = resolveEffectiveMusic(
            "奥斯卡金曲！《Yesterday Once More》百听不厌",
            "某UP主",
            { corpus },
        );
        assert.equal(r.source, "extract");
        assert.equal(r.title, "Yesterday Once More");
        assert.equal(r.artist, "某UP主");
    });

    it("无信号且关闭开关时原样返回", () => {
        const raw = "RUDE!";
        const r = resolveEffectiveMusic(raw, "Shakin' Stevens", { corpus });
        assert.equal(r.source, "raw");
        assert.equal(r.title, raw);
        assert.equal(
            resolveEffectiveMusic("奥斯卡金曲！《Because I Love You》", "A", {
                corpus,
                enabled: false,
            }).title,
            "奥斯卡金曲！《Because I Love You》",
        );
    });

    it("原始值始终保留，便于 UI 显示 tooltip 与回滚", () => {
        const r = resolveEffectiveMusic("  《Viva La Vida》动态歌词排版字幕  ", "  Coldplay -  ", {
            corpus,
        });
        assert.equal(r.originalTitle, "《Viva La Vida》动态歌词排版字幕");
        assert.equal(r.originalArtist, "Coldplay");
    });

    it("显式清空歌手（metaArtist 为空字符串）时不被原始值覆盖", () => {
        const r = resolveEffectiveMusic("Because I Love You", "全球典藏音乐", {
            metaTitle: "Because I Love You",
            metaArtist: "",
            corpus,
        });
        assert.equal(r.source, "meta");
        assert.equal(r.title, "Because I Love You");
        assert.equal(r.artist, "");
        assert.equal(r.originalArtist, "全球典藏音乐");
    });

    it("未设置 metaArtist（undefined）时仍回退到原始歌手", () => {
        const r = resolveEffectiveMusic("某歌", "某歌手", {
            metaTitle: "我改的歌名",
            corpus,
        });
        assert.equal(r.source, "meta");
        assert.equal(r.artist, "某歌手");
    });
});

describe("normalizeTrackKey：归一化查找键", () => {
    it("忽略大小写、空白与标点", () => {
        assert.equal(
            normalizeTrackKey("  Because I Love You! "),
            normalizeTrackKey("because i love you"),
        );
        assert.notEqual(
            normalizeTrackKey("Because I Love You"),
            normalizeTrackKey("Yesterday Once More"),
        );
    });

    it("空值返回空串", () => {
        assert.equal(normalizeTrackKey(""), "");
        assert.equal(normalizeTrackKey(null), "");
    });
});

describe("listCorpusArtistCandidates：语料候选歌手列表", () => {
    it("返回可信歌手并按票数排序，噪声歌手被过滤", () => {
        const corpus = buildTitleCorpus([
            { title: "Because I Love You", artist: "Shakin' Stevens" },
            { title: "《Because I Love You》", artist: "Carpenters" },
            { title: "Because I Love You", artist: "Carpenters" },
            { title: "Because I Love You", artist: "全球典藏音乐" },
        ]);
        const list = listCorpusArtistCandidates(corpus, "Because I Love You");
        assert.deepEqual(list, [
            { name: "Carpenters", votes: 2 },
            { name: "Shakin' Stevens", votes: 1 },
        ]);
    });

    it("语料为空或歌名未命中时返回空数组", () => {
        assert.deepEqual(listCorpusArtistCandidates(null, "Anything"), []);
        const corpus = buildTitleCorpus([
            { title: "Yesterday Once More", artist: "Carpenters" },
        ]);
        assert.deepEqual(
            listCorpusArtistCandidates(corpus, "完全无关的歌名 XYZ"),
            [],
        );
    });
});
