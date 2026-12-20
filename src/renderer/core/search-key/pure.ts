/**
 * 搜索键的纯逻辑：从歌曲元数据里提取「干净的���名 + 歌手」。
 *
 * 单独成文件是为了让 node:test 能直接加载：
 * 只依赖零依赖的纯模块，不碰 Electron、浏览器全局与运行时依赖。
 *
 * 这个模块解决的问题（见 `docs/architecture/search-key-extraction.md`）：
 * 应用里有八条「拿歌名去检索」的链路 —— 主搜索框、搜歌词弹窗、智能歌词、
 * 听歌识曲、MV 搜索弹窗、MV 自动匹配、找完整版、换源跨平台搜索。
 * 它们过去各自拼检索词，口径不一：有的只剥标签，有的连歌手都没分离。
 * 结果就是同一个首歌在不同链路里搜出完全不同的结果。
 *
 * 这里定一个**统一出口**：所有链路都从这里取检索词。
 *
 * 提取强度按用户选定的口径 —— **语料库投票优先**：
 *
 * | 层级 | 手段 | 拿到的信息 |
 * | --- | --- | --- |
 * | 1 | 用户手动改过的 meta | 用户自己定的歌名/歌手，最可信 |
 * | 2 | 语料库投票（`resolveEffectiveMusic`） | 同一首歌在不同音源下的规范写法 |
 * | 3 | 启发式提取（`extractTrackTitle`） | 剥修饰词、拆尾部歌手 |
 * | 4 | 兜底剥标签（`extractSearchQuery`） | 至少把画质/版本标注去掉 |
 * | 5 | 原样 | 什么都不确定时不动它 |
 *
 * 关键取舍（与 `docs/architecture/search-query-cleaning.md` 一致）：
 * **歌手名永远保留**。平台搜索是联合匹配，「歌名 + 歌手」命中的是
 * 「原唱 / 翻唱 / 演奏版」的聚合条目；剥掉歌手会让正版沉底。
 */

import {
    artistScore,
    extractTrackTitle,
    isNoiseArtistLike,
    resolveEffectiveMusic,
    splitTrailingArtist,
    type IEffectiveMusic,
    type ITitleCorpus,
} from "../track-title/pure.ts";
import { extractSearchQuery } from "../search-query/pure.ts";
import { getSearchKeyword } from "../../../common/lyric-util.ts";

/** 检索键的来源。用于排查「为什么这次搜出来的结果不对」 */
export type SearchKeySource =
    /** 用户手动改过的 meta */
    | "meta"
    /** 语料库投票命中 */
    | "corpus"
    /** 启发式提取（剥修饰词 / 拆尾部歌手） */
    | "extract"
    /** 只剥了标签类噪音 */
    | "clean"
    /** 原样，未做任何处理 */
    | "raw";

/**
 * 一次提取的结果。
 *
 * `keyword` 是**检索词**，「歌名 歌手」拼起来的那个；
 * `title` / `artist` 是**分离出来**的两个部分 ——
 * 插件的关键词矩阵需要分别用这两个值。
 */
export interface ISearchKey {
    /** 干净的歌名 */
    title: string;
    /** 干净的歌手 */
    artist: string;
    /** 检索词：「歌名 歌手」，歌手为空时只有歌名 */
    keyword: string;
    /** 从哪一层提取出来的 */
    source: SearchKeySource;
    /** 置信度 0~1 */
    confidence: number;
    /** 原始标题，供对照 */
    originalTitle: string;
    /** 原始歌手，供对照 */
    originalArtist: string;
    /** 提取过程中被判定为「这一首的歌名」的依据来源 */
    extractedBy?: "meta" | "corpus" | "extract" | "clean" | "raw";
}

/** 提取的输入 */
export interface ISearchKeyInput {
    /** 原始标题 */
    title?: string | null;
    /** 原始歌手 */
    artist?: string | null;
    /** 用户手动改过的标题（优先于一切） */
    metaTitle?: string | null;
    /** 用户手动改过的歌手 */
    metaArtist?: string | null;
    /** 语料库（可为空） */
    corpus?: ITitleCorpus | null;
    /** 歌名提取开关，默认开 */
    enabled?: boolean;
}

/** 只做空白归一化的辅助 */
function text(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return value.trim();
}

/**
 * 歌手名是不是「歌名的一部分」而不是真的歌手。
 *
 * 有些条目把歌名和歌手写在一起：`Hung Up- Madonna`、
 * `All I Want (feat. Bo Bruce) (Extended Mix)`。
 * 语料库能把它们分开；语料库没命中时只能保守处理 ——
 * 宁可歌手留空，也不要把「Madonna」当成歌名的一部分留在歌名里。
 */
function looksLikeTitleWithArtist(title: string, artist: string): boolean {
    if (!title || !artist) {
        return false;
    }
    if (title.includes(artist)) {
        return true;
    }
    return false;
}

/**
 * 把 meta / 语料库 / 启发式的结果合并成最终检索键。
 *
 * 分层逻辑（严格按优先级）：
 *
 * ```
 * meta 命中         → 直接用用户的写法（置信度 1）
 *   ↓
 * 语料库命中        → 用规范歌名 + 规范歌手
 *   ↓
 * 启发式提取        → 剥修饰词、拆尾部歌手
 *   ↓
 * 只剥标签          → 至少去掉画质/版本标注
 *   ↓
 * 原样              → 什么都不确定时不动
 * ```
 */
export function buildSearchKey(input: ISearchKeyInput): ISearchKey {
    const originalTitle = text(input.title);
    const originalArtist = text(input.artist);
    const metaTitle = text(input.metaTitle);
    const metaArtist = text(input.metaArtist);
    const enabled = input.enabled !== false;

    /**
     * 区分「字段没设置」与「显式清空为空字符串」——
     * 与 track-title/pure.ts 的 resolveEffectiveMusic 同一口径。
     *
     * 自动矫正会把明显的噪声歌手（如「全球典藏音乐」）清空为 `""` 并写进 meta。
     * 这里若用 `metaArtist || originalArtist`，空串会被当成"没设置"，
     * 回退到原始噪声歌手 → 搜索词变成「Hung Up 全球典藏音乐」，搜不到正版。
     *
     * 所以：只要 meta 里该字段存在（哪怕值为空串），就以它为准；
     * undefined / null 才算「未设置」，才回退原值。
     */
    const hasMetaTitle =
        input.metaTitle !== undefined && input.metaTitle !== null;
    const hasMetaArtist =
        input.metaArtist !== undefined && input.metaArtist !== null;

    // 1. 用户手动改过的信息最可信（含显式清空的字段）
    if (hasMetaTitle || hasMetaArtist) {
        const title = hasMetaTitle ? metaTitle : originalTitle;
        const artist = hasMetaArtist ? metaArtist : originalArtist;
        return finalize({
            title,
            artist,
            source: "meta",
            confidence: 1,
            originalTitle,
            originalArtist,
        });
    }

    // 2 + 3. 语料库投票优先，失败降级到启发式提取
    const resolved: IEffectiveMusic = resolveEffectiveMusic(
        originalTitle,
        originalArtist,
        {
            enabled,
            corpus: input.corpus ?? null,
        },
    );

    if (resolved.source === "corpus") {
        return finalize({
            title: resolved.title,
            artist: resolved.artist,
            source: "corpus",
            confidence: resolved.confidence,
            originalTitle,
            originalArtist,
        });
    }

    if (resolved.source === "extract") {
        // 启发式提取出了歌名主体，但歌手没定下来：
        // 用原标题里夹带的歌手补上（`resolveEffectiveMusic` 的 artist 已是清理过的）
        return finalize({
            title: resolved.title,
            artist: resolved.artist,
            source: "extract",
            confidence: resolved.confidence,
            originalTitle,
            originalArtist,
        });
    }

    // 4. 只剥了标签类噪音（画质 / 版本 / 影视标注），歌名主体没变
    if (enabled) {
        const stripped = extractTrackTitle(originalTitle, input.corpus ?? null);
        if (stripped.changed) {
            return finalize({
                title: stripped.title,
                artist: originalArtist,
                source: "extract",
                confidence: stripped.confidence,
                originalTitle,
                originalArtist,
            });
        }
        const cleaned = extractSearchQuery(originalTitle);
        if (cleaned.cleaned && cleaned.query) {
            return finalize({
                title: cleaned.query,
                artist: originalArtist,
                source: "clean",
                confidence: 0.5,
                originalTitle,
                originalArtist,
            });
        }
    }

    // 5. 原样
    return finalize({
        title: originalTitle,
        artist: originalArtist,
        source: "raw",
        confidence: 0,
        originalTitle,
        originalArtist,
    });
}

/**
 * 组装最终结果，并处理「歌名里混着歌手」的情况。
 *
 * 语料库与启发式提取都可能把 `Hung Up- Madonna` 里的 `- Madonna` 当成
 * 歌名的一部分留下来。这时如果歌手栏也是 Madonna，就得把它从歌名里摘掉，
 * 否则检索词会变成 `Hung Up- Madonna Madonna`。
 */
function finalize(params: {
    title: string;
    artist: string;
    source: SearchKeySource;
    confidence: number;
    originalTitle: string;
    originalArtist: string;
}): ISearchKey {
    let title = params.title.trim();
    let artist = params.artist.trim();

    // 歌名里带着歌手，且歌手栏也是同一个 —— 摘掉重复的那一份
    if (looksLikeTitleWithArtist(title, artist) && artist) {
        const withoutArtist = stripArtistFromTitle(title, artist);
        if (withoutArtist && withoutArtist !== title) {
            title = withoutArtist;
        }
    }

    // 2026-12-19：形态明确的噪声歌手（UP 主名 / 占位值 / 翻唱说明）不进检索词。
    // 装配层 withCorpusArtist 随后会尝试补回语料库里的可信歌手；
    // 补不到就只用干净歌名 —— 与「绝不拼噪声歌手」的既有口径一致。
    // 注意用 isNoiseArtistLike 而非 artistScore < 0.8：后者还会因
    // 「过长」「多歌手合写」降级，据此清空会误伤真实的长英文乐队名。
    if (artist && isNoiseArtistLike(artist)) {
        artist = "";
    }

    // 歌名与歌手完全相同时只保留歌名（`getSearchKeyword` 的既有口径）
    const keyword = getSearchKeyword(title, artist);

    return {
        title,
        artist,
        keyword,
        source: params.source,
        confidence: params.confidence,
        originalTitle: params.originalTitle,
        originalArtist: params.originalArtist,
        extractedBy: params.source,
    };
}

/**
 * 把歌名里夹带的歌手摘掉。
 *
 * 只处理「歌手出现在歌名尾部且由连字符 / 括号 / feat 标记分隔」的形态 ——
 * `Hung Up- Madonna` → `Hung Up`，
 * `All I Want (feat. Bo Bruce)` → `All I Want`。
 *
 * 摘完如果歌名太短（少于 2 个字符）就放弃 —— 那说明摘错了。
 */
export function stripArtistFromTitle(
    title: string,
    artist: string,
): string | null {
    if (!title || !artist) {
        return null;
    }
    const index = title.toLowerCase().lastIndexOf(artist.toLowerCase());
    if (index < 0) {
        return null;
    }
    const head = title.slice(0, index);
    const tail = title.slice(index + artist.length);
    // 歌名必须以分隔符结尾：连字符 / 破折号 / 括号 / feat 标记
    if (!hasSeparatorBefore(head)) {
        return null;
    }
    // 尾部不能还有实质内容（`Madonna Remix` 这种是版本标注，不是纯歌手）
    if (tail.trim() && !/^[\s)\]】）]*$/.test(tail)) {
        return null;
    }
    const cleaned = head
        .replace(/\b(feat|ft|featuring|with)\.?\s*$/i, "")
        .replace(SeparatorTail, "")
        .trim();
    if (cleaned.length < 2) {
        return null;
    }
    return cleaned;
}

/** 分隔符：连字符、破折号、半角/全角括号 */
const SeparatorTail =
    /[-–—([（【]\s*$/;
/** 分隔符判定：结尾是分隔符本身，或是 `feat.` / `ft.` 这类协作者标记 */
function hasSeparatorBefore(head: string): boolean {
    const trimmed = head.trimEnd();
    if (SeparatorTail.test(trimmed)) {
        return true;
    }
    return /\b(feat|ft|featuring|with)\.?\s*$/i.test(trimmed);
}

/**
 * 判断这个标题是不是「歌名 + 歌手」写在一起的形态。
 *
 * 供调用方决定要不要拆：只有确实带分隔符才算。
 */
export function hasEmbeddedArtist(title: string, artist: string): boolean {
    if (!title || !artist) {
        return false;
    }
    const index = title.toLowerCase().lastIndexOf(artist.toLowerCase());
    if (index <= 0) {
        return false;
    }
    const head = title.slice(0, index);
    return hasSeparatorBefore(head);
}

/**
 * 给插件用的「标题已清洗」条目副本。
 *
 * 插件的关键词矩阵是从 `musicItem.title` 拼的，
 * 只传 keyword 而不改 title 的话，矩阵里的每一项都还是脏的。
 */
export function buildSearchItem<T extends IMusic.IMusicItem>(
    musicItem: T,
    key: ISearchKey,
): T {
    if (!key?.title || key.title === musicItem.title) {
        return musicItem;
    }
    return {
        ...musicItem,
        title: key.title,
        artist: key.artist || musicItem.artist,
    };
}

/**
 * 主搜索框的检索词：用户手打的自由文本。
 *
 * 用户输入的是**自由文本**，不是某首歌的元数据，所以走的是另一条路径：
 *
 * ```
 * 剥标签（画质/版本/影视）
 *   ↓
 * 试「歌名 - 歌手」拆分（语料库佐证歌手确实存在）
 *   ↓
 * 拆不出来就原样用（用户可能搜的是歌单名、专辑名、UP 主名）
 * ```
 *
 * **歌手名永远保留**（与 `buildSearchKey` 同口径）：
 * 平台搜索是联合匹配，「歌名 + 歌手」命中的是「原唱 / 翻唱 / 演奏版」的
 * 聚合条目；剥掉歌手会让正版沉底。
 */
export function buildFreeTextQuery(
    input: string,
    corpus?: ITitleCorpus | null,
): string {
    const original = (input ?? "").trim();
    if (!original) {
        return "";
    }
    // 1. 剥标签类噪音
    const cleaned = extractSearchQuery(original).query;
    if (!cleaned) {
        return original;
    }
    // 2. 试「歌名 - 歌手」拆分
    const split = splitTrailingArtist(cleaned, corpus ?? null);
    if (split?.title && split.artist) {
        const keyword = getSearchKeyword(split.title, split.artist);
        if (keyword) {
            return keyword;
        }
    }
    // 3. 拆不出来就原样用
    return cleaned;
}

/**
 * 用语料库歌手补强检索键（纯逻辑）。
 *
 * 背景（用户 12-17 澄清）：自动矫正会把噪声歌手（「全球典藏音乐」等）
 * 清空为 `""`。但搜索必须用「歌名 + 真实歌手」——只用歌名结果偏多，
 * 用噪声歌手更搜不到。所以从语料库补回可信歌手。
 *
 * 本函数是纯的：调用方负责查语料库并把候选歌手传进来，
 * 这里只做「该不该补」的判定与 keyword 重建。
 *
 * @param key 原始检索键
 * @param corpusArtist 语料库给出的歌手（可能为空）
 * @returns 补强后的检索键；不该补时原样返回
 */
export function applyCorpusArtist(
    key: ISearchKey,
    corpusArtist?: string | null,
): ISearchKey {
    const candidate = text(corpusArtist);
    if (!candidate) {
        return key;
    }
    // 现有歌手已可信就不动（避免覆盖用户明确改过的真实歌手）
    if (artistScore(key.artist, key.title) >= 0.8) {
        return key;
    }
    // 候选歌手本身必须是可信人名，不能是另一个噪声
    if (artistScore(candidate, key.title) < 0.8) {
        return key;
    }
    const keyword = key.title
        ? `${key.title} ${candidate}`
        : candidate;
    return { ...key, artist: candidate, keyword };
}
