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
    isNoiseArtistLike,
    isStaleArtistSuffixMeta,
    listCorpusArtistCandidates,
    normalizeTrackKey,
    resolveEffectiveMusic,
    resolveTitleCorpus,
    splitTrailingArtist,
    stripTailTag,
    stripTrailingVersionSegment,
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

    it("尾部「已知信号 + 未知词」标注也剥离（2026-12-19 P0-2）", () => {
        // 括号内夹带未知内容，但含已知版本 / 影视信号时，整段标注不是歌名主体
        assert.equal(stripTailTag("虫儿飞 (DJ小白版)"), "虫儿飞");
        assert.equal(
            stripTailTag("事情是这样的 (《大话西游》片段)"),
            "事情是这样的",
        );
        assert.equal(stripTailTag("人家是小甜甜 (《大话西游》片段)"), "人家是小甜甜");
    });

    it("中间位置的括号仍不动", () => {
        assert.equal(stripTailTag("歌名 (影视片段) 副标题"), null);
    });

    it("没有已知信号的括号不剥（不误伤真实歌名）", () => {
        assert.equal(stripTailTag("Song Name (Fragment)"), null);
        assert.equal(stripTailTag("《完整的我》"), null);
        // `ost` 必须有词边界，不能匹配 `Lost` 里的子串
        assert.equal(stripTailTag("Counting Stars (Lost Frequencies Bootleg)"), null);
        assert.equal(stripTailTag("Endless night (梦消失　〜 Lost Dream)"), null);
        assert.equal(stripTailTag("Song Name (OST)"), "Song Name");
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

    it("无语料库也直接拆（2026-12-17 用户确认：两段式也放宽）", () => {
        const r = splitTrailingArtist("Hung Up- Madonna");
        assert.ok(r, "两段式不再要求语料库佐证");
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "Madonna");
        assert.ok(splitTrailingArtist("Hung Up- Madonna", null));
    });

    it("尾部不是已知歌手时也拆（语料库不再是准入门槛）", () => {
        const r = splitTrailingArtist("Hung Up- 某路人甲", corpus);
        assert.ok(r);
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "某路人甲");
    });

    it("歌手是噪声名时不拆（形态护栏仍在）", () => {
        assert.equal(splitTrailingArtist("Hung Up- Various Artists", corpus), null);
        assert.equal(splitTrailingArtist("歌名 - 全球典藏音乐", corpus), null);
    });

    it("歌名段太短时不拆（形态护栏仍在）", () => {
        assert.equal(splitTrailingArtist("A - Madonna", corpus), null);
    });

    it("歌名段含多个连字符时不拆（形态护栏仍在）", () => {
        assert.equal(
            splitTrailingArtist("A - B - C", corpus),
            null,
        );
    });

    it("已知取舍：「歌手 - 歌名」写法会拆反", () => {
        // 放宽语料库门控的必然结果 —— 默认「左=歌名，右=歌手」
        const r = splitTrailingArtist("Justin Timberlake - Cry Me A River", corpus);
        assert.ok(r);
        assert.equal(r.title, "Justin Timberlake");
        assert.equal(r.artist, "Cry Me A River");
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

    it("多出来的部分不是已知歌手时也直拆（2026-12-17 放宽）", () => {
        const r = resolveEffectiveMusic("Hung Up- 某路人甲", "", { corpus });
        assert.equal(r.title, "Hung Up");
        // 语料库优先命中 → 用库里的规范歌手 Madonna（比保留未知歌手更好）
        assert.equal(r.artist, "Madonna");
        assert.equal(r.source, "corpus");
    });

    it("无语料库时未知歌手原样保留", () => {
        const r = resolveEffectiveMusic("Hung Up- 某路人甲", "", {
            corpus: buildTitleCorpus([]),
        });
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "某路人甲");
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

    it("尾部《》影视标注被剥离，歌名主体保留（2026-12-19 P0-2）", () => {
        const cases = [
            ["事情是这样的 (《大话西游》片段)", "事情是这样的"],
            ["人家是小甜甜 (《大话西游》片段)", "人家是小甜甜"],
            ["悟空出现！ (《大话西游》片段)", "悟空出现!"],
        ] as const;
        for (const [title, expected] of cases) {
            const r = extractTrackTitle(title);
            assert.equal(r.title, expected, title);
            assert.equal(r.strategy, "tailTag", title);
            assert.equal(r.changed, true, title);
        }
        assert.equal(extractTrackTitle("虫儿飞 (DJ小白版)").title, "虫儿飞");
        // 书名号包裹的真实歌名走 quoted，不受尾部括号规则影响
        assert.equal(extractTrackTitle("《完整的我》").title, "完整的我");
        assert.equal(extractTrackTitle("Song Name (Fragment)").strategy, "none");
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

    it("含括号的正常歌名不做任何改写", () => {
        for (const title of [
            "When I Fall In Love (From \"Sleepless In Seattle\")",
        ]) {
            assert.equal(extractTrackTitle(title).strategy, "none", title);
            assert.equal(extractTrackTitle(title).title, title, title);
        }
    });

    it("「歌名 - 歌手」现在会拆开（2026-12-17 放宽语料库门控）", () => {
        const cases: Array<[string, string, string]> = [
            ["Happy - Oh Wonder", "Happy", "Oh Wonder"],
            ["Wish You Were Here - Pink Floyd", "Wish You Were Here", "Pink Floyd"],
        ];
        for (const [title, expectTitle, expectArtist] of cases) {
            const r = extractTrackTitle(title);
            assert.equal(r.title, expectTitle, title);
            assert.equal(r.artist, expectArtist, title);
        }
    });

    it("尾部连字符包裹的版本标注不当成歌手拆", () => {
        const title = "Get Over The Barrier! -Roaring Version-";
        const r = extractTrackTitle(title);
        assert.notEqual(r.artist, "Roaring Version");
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

    it("UP 主名 / 翻唱说明形态降级，真歌手不受影响（2026-12-19 P1）", () => {
        // 这两个是绿色版实测里混进检索词的 UP 主名
        assert.equal(artistScore("飞翔的石头s", "Autumn Leaves") < 0.8, true);
        assert.equal(artistScore("scot-1988", "Moonlight Shadow") < 0.8, true);
        assert.equal(artistScore("音乐You选", "Going Home") < 0.8, true);
        assert.equal(
            artistScore("Nunu王子尹 / - 翻自张碧晨", "你给我听好") < 0.8,
            true,
        );
        // 形态相近但确实是歌手名的不能误伤
        assert.equal(artistScore("Blink-182", "All The Small Things"), 1);
        assert.equal(artistScore("Jay-Z", "Empire State Of Mind"), 1);
        assert.equal(artistScore("Timbaland / OneRepublic", "Apologize"), 0.85);
        assert.equal(artistScore("周杰伦", "夜曲"), 1);
    });

    it("isNoiseArtistLike 只判形态，不因「过长」「多歌手合写」误判", () => {
        // 形态明确的噪声
        assert.equal(isNoiseArtistLike("飞翔的石头s"), true);
        assert.equal(isNoiseArtistLike("scot-1988"), true);
        assert.equal(isNoiseArtistLike("音乐You选"), true);
        assert.equal(isNoiseArtistLike("全球典藏音乐"), true);
        assert.equal(isNoiseArtistLike("Various Artists"), true);
        assert.equal(isNoiseArtistLike("Nunu王子尹 / - 翻自张碧晨"), true);
        // 空串不算噪声（表示「没有歌手」）
        assert.equal(isNoiseArtistLike(""), false);
        assert.equal(isNoiseArtistLike(null), false);
        // 真实歌手一律不算噪声
        assert.equal(isNoiseArtistLike("周杰伦"), false);
        assert.equal(isNoiseArtistLike("Blink-182"), false);
        assert.equal(isNoiseArtistLike("Jay-Z"), false);
        assert.equal(isNoiseArtistLike("Madonna"), false);
        assert.equal(isNoiseArtistLike("Timbaland / OneRepublic"), false);
        assert.equal(isNoiseArtistLike("The Jimi Hendrix Experience"), false);
        assert.equal(isNoiseArtistLike("Deutschland Sucht Den Superstar"), false);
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

describe("stripTrailingVersionSegment + 三段式拆分（2026-12-17 用户反馈）", () => {
    const corpus = buildTitleCorpus([
        { title: "Hung Up", artist: "Madonna" },
        { title: "Thats Why You Go Away", artist: "Michael Learns To Rock" },
    ]);

    it("三段式「歌名 - 歌手 - 版本描述」剥掉版本尾段", () => {
        assert.equal(
            stripTrailingVersionSegment(
                "Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice",
                corpus,
            ),
            "Thats Why You Go Away - Michael Learns To Rock",
        );
    });

    it("三段式能拆出歌名与歌手", () => {
        const r = splitTrailingArtist(
            "Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice",
            corpus,
        );
        assert.ok(r);
        assert.equal(r.title, "Thats Why You Go Away");
        assert.equal(r.artist, "Michael Learns To Rock");
    });

    it("extractTrackTitle 用 artistSuffix 策略提取", () => {
        const r = extractTrackTitle(
            "Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice",
            corpus,
        );
        assert.equal(r.title, "Thats Why You Go Away");
        assert.equal(r.strategy, "artistSuffix");
        assert.equal(r.changed, true);
    });

    it("两段式原样不受影响（strip 返回 null）", () => {
        assert.equal(
            stripTrailingVersionSegment(
                "Thats Why You Go Away - Michael Learns To Rock",
                corpus,
            ),
            null,
        );
    });

    it("尾段是已知歌手时不剥（绝不误伤）", () => {
        // `Hung Up - Madonna` 只有两段 → 走原有拆分逻辑
        assert.equal(stripTrailingVersionSegment("Hung Up- Madonna", corpus), null);
        const r = splitTrailingArtist("Hung Up- Madonna", corpus);
        assert.ok(r);
        assert.equal(r.artist, "Madonna");
    });

    it("尾段是歌手名且含版本词时，语料库确认是歌手 → 不剥", () => {
        const corpusWithArtist = buildTitleCorpus([
            { title: "Some Song", artist: "Live" },
        ]);
        assert.equal(
            stripTrailingVersionSegment("Some Song - Another - Live", corpusWithArtist),
            null,
        );
    });

    it("尾段无版本词时不剥版本段（但仍会按两段式直拆）", () => {
        assert.equal(
            stripTrailingVersionSegment(
                "Justin Timberlake - Cry Me A River",
                corpus,
            ),
            null,
            "两段式没有版本尾段可剥",
        );
        // 放宽语料库门控后，两段式直接拆（默认「左=歌名，右=歌手」）
        const r = splitTrailingArtist(
            "Justin Timberlake - Cry Me A River",
            corpus,
        );
        assert.ok(r);
        assert.equal(r.title, "Justin Timberlake");
        assert.equal(r.artist, "Cry Me A River");
    });

    it("尾段含中文（非 ASCII）时不剥", () => {
        assert.equal(
            stripTrailingVersionSegment("歌名 - 歌手 - 完整版混音", corpus),
            null,
        );
    });

    it("只有一段/两段时返回 null", () => {
        assert.equal(stripTrailingVersionSegment("Hung Up", corpus), null);
        assert.equal(stripTrailingVersionSegment("Hung Up - Madonna", corpus), null);
    });

    it("空串返回 null", () => {
        assert.equal(stripTrailingVersionSegment("", corpus), null);
        assert.equal(stripTrailingVersionSegment(null, corpus), null);
    });

    it("中文演出标注（演唱会/巡回）也能剥掉（2026-12-17 用户反馈）", () => {
        const r = stripTailTag("漫步人生路 (1983年15周年香港巡回演唱会)");
        assert.equal(r, "漫步人生路");
        const extracted = extractTrackTitle("漫步人生路 (1983年15周年香港巡回演唱会)", null);
        assert.equal(extracted.title, "漫步人生路");
        assert.equal(extracted.strategy, "tailTag");
    });

});

describe("三段式放宽 + extract.artist 带出（2026-12-17 用户确认）", () => {
    const emptyCorpus = buildTitleCorpus([]);

    it("无语料库时三段式也能拆（用户真实场景）", () => {
        const r = splitTrailingArtist(
            "Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice",
            emptyCorpus,
        );
        assert.ok(r, "三段式剥掉版本尾段后应能拆");
        assert.equal(r.title, "Thats Why You Go Away");
        assert.equal(r.artist, "Michael Learns To Rock");
    });

    it("extractTrackTitle 把拆出的歌手带进 artist 字段", () => {
        const r = extractTrackTitle(
            "Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice",
            emptyCorpus,
        );
        assert.equal(r.title, "Thats Why You Go Away");
        assert.equal(r.strategy, "artistSuffix");
        assert.equal(r.artist, "Michael Learns To Rock");
    });

    it("resolveEffectiveMusic 采信 extracted.artist（不再回落空 artist）", () => {
        const r = resolveEffectiveMusic(
            "Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice",
            "",
            { enabled: true, corpus: emptyCorpus },
        );
        assert.equal(r.title, "Thats Why You Go Away");
        assert.equal(r.artist, "Michael Learns To Rock");
        assert.equal(r.source, "extract");
    });

    it("两段式无语料库时也直接拆（2026-12-17 用户确认全面放宽）", () => {
        const r1 = splitTrailingArtist(
            "Justin Timberlake - Cry Me A River",
            emptyCorpus,
        );
        assert.ok(r1, "两段式不再要求语料库");
        assert.equal(r1.title, "Justin Timberlake");
        const r2 = splitTrailingArtist("Hung Up- Madonna", emptyCorpus);
        assert.ok(r2);
        assert.equal(r2.title, "Hung Up");
        assert.equal(r2.artist, "Madonna");
    });

    it("有语料库时语料库优先（能识别「歌手 - 歌名」方向）", () => {
        const corpus2 = buildTitleCorpus([
            { title: "Hung Up", artist: "Madonna" },
        ]);
        // 语料库双向匹配 → 不受直拆默认方向影响
        const r = resolveEffectiveMusic("Madonna - Hung Up", "", {
            enabled: true,
            corpus: corpus2,
        });
        assert.equal(r.title, "Hung Up");
        assert.equal(r.artist, "Madonna");
        assert.equal(r.source, "corpus");
    });

    it("中文演唱会括号也能提取歌名（第二样本）", () => {
        const r = extractTrackTitle("漫步人生路 (1983年15周年香港巡回演唱会)", null);
        assert.equal(r.title, "漫步人生路");
        assert.equal(r.strategy, "tailTag");
    });
});

describe("2026-12-22 回归：歌名-歌手叠加标签 / 前缀 / 中文译名", () => {
    it("直角引号分类标签前缀 + 歌名-歌手", () => {
        const r = extractTrackTitle("「R&B经典」The Loneliness - Babyface");
        assert.equal(r.title, "The Loneliness");
        assert.equal(r.artist, "Babyface");
        assert.equal(r.strategy, "artistSuffix");
    });

    it("直角引号后接中文时不按标签剥（真实歌名引号）", () => {
        const r = extractTrackTitle("「我怀念的」孙燕姿");
        assert.notEqual(r.title, "孙燕姿");
    });

    it("营销前缀 + 尾部 [Hi-Res] + 歌手中文译名", () => {
        const r = extractTrackTitle(
            "百万级装备试听Fix You- Coldplay 酷玩【Hi-Res】",
        );
        assert.equal(r.title, "Fix You");
        assert.equal(r.artist, "Coldplay");
        assert.equal(r.strategy, "artistSuffix");
    });

    it("尾部标签剥离后仍继续拆「歌名 - 歌手」", () => {
        const r = extractTrackTitle(
            "Leave Out All The Rest - Linkin Park [Hi-Res无损音质]",
        );
        assert.equal(r.title, "Leave Out All The Rest");
        assert.equal(r.artist, "Linkin Park");
        assert.equal(r.strategy, "artistSuffix");
        assert.equal(stripTailTag("Song Name [Hi-Res]"), "Song Name");
    });

    it("游离噪声词在括号后也能先清掉再剥尾部标签", () => {
        const r = extractTrackTitle(
            "...Baby One More Time - Britney Spears 布兰妮【Hi-Res】百万级装备试听",
        );
        assert.equal(r.title, "Baby One More Time");
        assert.equal(r.artist, "Britney Spears");
    });

    it("歌手中文译名（含间隔号）不进 artist 字段", () => {
        const r = splitTrailingArtist(
            "Wish You Were Here - Pink Floyd 平克·弗洛伊德",
        );
        assert.ok(r);
        assert.equal(r.title, "Wish You Were Here");
        assert.equal(r.artist, "Pink Floyd");
    });

    it("歌名自身的无空白连字符不再被当歌手分隔符", () => {
        assert.equal(splitTrailingArtist("Here We Go Loopty-Loo"), null);
        assert.equal(splitTrailingArtist("T-Shirt"), null);
        // 一侧有空白的仍是拆分信号（`Fix You- Coldplay`）
        const r = splitTrailingArtist("Fix You- Coldplay");
        assert.ok(r);
        assert.equal(r.title, "Fix You");
        assert.equal(r.artist, "Coldplay");
    });

    it("ost 拒判必须有词边界，不误伤 Almost Lover", () => {
        assert.equal(
            extractTrackTitle("「开口跪」Almost Lover - A Fine Frenzy 百万级装备试听【Hi-Res】")
                .title,
            "Almost Lover",
        );
        assert.equal(
            extractTrackTitle("奥斯卡金曲！《Almost Lover》百听不厌").title,
            "Almost Lover",
        );
    });

    it("语料库歌手投票优先采信标题里拆出的歌手", () => {
        const corpus = buildTitleCorpus([
            { title: "Fix You- Coldplay", artist: "JLRS日落fm" },
        ]);
        const hit = resolveTitleCorpus(corpus, "Fix You");
        assert.ok(hit);
        assert.equal(hit.artist, "Coldplay");
    });

    it("isStaleArtistSuffixMeta 只认「歌名 - 可信歌手」的旧覆盖", () => {
        const corpus = buildTitleCorpus([
            { title: "Fix You", artist: "Coldplay" },
            { title: "Leave Out All The Rest", artist: "Linkin Park" },
        ]);
        assert.equal(
            isStaleArtistSuffixMeta(
                "Fix You- Coldplay",
                "百万级装备试听Fix You- Coldplay 酷玩【Hi-Res】",
                "JLRS日落fm",
                corpus,
            ),
            true,
        );
        assert.equal(
            isStaleArtistSuffixMeta(
                "Leave Out All The Rest - Linkin Park",
                "Leave Out All The Rest - Linkin Park [Hi-Res无损音质]",
                "海上渐有白云生",
                corpus,
            ),
            true,
        );
        // 用户手改的普通标题 / 歌名自带连字符都不算脏覆盖
        assert.equal(isStaleArtistSuffixMeta("我的备注", "原始标题", "UP主", corpus), false);
        assert.equal(
            isStaleArtistSuffixMeta(
                "Here We Go Loopty-Loo",
                "Here We Go Loopty-Loo (Album Version)",
                "Disney",
                corpus,
            ),
            false,
        );
    });
});

describe("2026-12-23 回归：双连字符 + 演唱后缀 + 曲谱尾注", () => {
    it("B 站「歌名（译名）--歌手演唱--动态简谱」自动拆出歌名与歌手", () => {
        const r = extractTrackTitle(
            "Moonlight Shadow（月光之影）--Dana Winner演唱--动态简谱",
            null,
        );
        assert.equal(r.title, "Moonlight Shadow");
        assert.equal(r.artist, "Dana Winner");
        assert.equal(r.strategy, "artistSuffix");
    });

    it("旧脏覆盖「Moonlight Shadow --Dana Winner演唱」可拆且被识别为陈旧", () => {
        const corpus = buildTitleCorpus([
            { title: "Moonlight Shadow", artist: "Dana Winner" },
        ]);
        assert.deepEqual(
            splitTrailingArtist("Moonlight Shadow --Dana Winner演唱", corpus),
            { title: "Moonlight Shadow", artist: "Dana Winner" },
        );
        assert.equal(
            isStaleArtistSuffixMeta(
                "Moonlight Shadow --Dana Winner演唱",
                "Moonlight Shadow（月光之影）--Dana Winner演唱--动态简谱",
                "scot-1988",
                corpus,
            ),
            true,
        );
    });

    it("【标签】前缀 + 演唱后缀 + 曲谱尾注仍可拆出歌手", () => {
        const r = extractTrackTitle(
            "【欧美金曲】Love to Be Loved by You - Marc Terenzi演唱--动态简谱",
            null,
        );
        assert.equal(r.title, "Love to Be Loved by You");
        assert.equal(r.artist, "Marc Terenzi");
        assert.equal(r.strategy, "artistSuffix");
    });

    it("歌名自带单连字符与「歌手 - 歌名」labeled 契约不受影响", () => {
        assert.equal(splitTrailingArtist("Here We Go Loopty-Loo"), null);
        assert.equal(splitTrailingArtist("T-Shirt"), null);
        const r = extractTrackTitle(
            "【贾斯汀汀布莱克】Justin Timberlake - Cry Me A River 中英字幕",
        );
        assert.equal(r.strategy, "labeled");
        assert.equal(r.title, "Justin Timberlake - Cry Me A River");
    });

    it("原唱后缀与双连字符无空白均支持", () => {
        assert.deepEqual(
            splitTrailingArtist("《阳光总在风雨后》--许美静原唱"),
            { title: "《阳光总在风雨后》", artist: "许美静" },
        );
    });
});

describe("2026-12-28 回归：三字中文歌名 + 空格分隔歌手", () => {
    /**
     * 用户反馈：中文经典歌单里的「虫儿飞 郑伊健」不触发自动搜索。
     *
     * 根因：`findAffixedMatch` 统一要求语料库键长度 >= 4，
     * 把**三字中文歌名**（虫儿飞）整个排除 →
     * 库里明明有「虫儿飞 + 郑伊健」，却匹配不上「虫儿飞 郑伊健」。
     */
    const corpus = buildTitleCorpus([
        { title: "虫儿飞", artist: "郑伊健" },
        { title: "虫儿飞 (DJ小白版)", artist: "郑伊健" },
        { title: "虫儿飞", artist: "儿童歌曲" },
        { title: "忘记你我做不到", artist: "张学友" },
    ]);

    it("三字中文歌名 + 空格分隔歌手：能拆出歌名与歌手", () => {
        const hit = resolveTitleCorpus(corpus, "虫儿飞 郑伊健");
        assert.ok(hit, "三字中文歌名应能被语料库前缀匹配命中");
        assert.equal(hit.title, "虫儿飞");
        assert.equal(hit.artist, "郑伊健");
    });

    it("extractTrackTitle 对三字中文歌名给出 corpus 策略", () => {
        const r = extractTrackTitle("虫儿飞 郑伊健", corpus);
        assert.equal(r.strategy, "corpus");
        assert.equal(r.title, "虫儿飞");
        assert.equal(r.artist, "郑伊健");
    });

    it("resolveEffectiveMusic 能把歌手带出来（自动矫正的前提）", () => {
        const r = resolveEffectiveMusic("虫儿飞 郑伊健", "", {
            enabled: true,
            corpus,
        });
        assert.equal(r.source, "corpus");
        assert.equal(r.title, "虫儿飞");
        assert.equal(r.artist, "郑伊健");
    });

    it("长歌名行为不受影响", () => {
        const hit = resolveTitleCorpus(corpus, "忘记你我做不到 张学友");
        assert.ok(hit);
        assert.equal(hit.title, "忘记你我做不到");
        assert.equal(hit.artist, "张学友");
    });

    it("短英文歌名仍被排除（三字母词不抢匹配）", () => {
        const c = buildTitleCorpus([{ title: "Hey", artist: "Adele" }]);
        assert.equal(resolveTitleCorpus(c, "Hey Adele"), null);
    });

    it("两字歌名仍被排除", () => {
        const c = buildTitleCorpus([{ title: "大海", artist: "陈奕迅" }]);
        assert.equal(resolveTitleCorpus(c, "大海 陈奕迅"), null);
    });

    it("多出来的部分不是已知歌手时不匹配", () => {
        assert.equal(resolveTitleCorpus(corpus, "虫儿飞 不知道谁"), null);
    });

    it("语料库里没有该歌手时不匹配", () => {
        assert.equal(resolveTitleCorpus(corpus, "虫儿飞 周杰伦"), null);
    });
});
