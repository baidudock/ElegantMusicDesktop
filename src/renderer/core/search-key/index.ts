/**
 * 搜索键的装配层：把纯逻辑接到真实的语料库、用户覆盖信息与设置开关上。
 *
 * 判定逻辑在 `pure.ts`；这里只负责取数（语料库 / meta / 开关），不写盘、不碰音频链路。
 *
 * 所有「拿歌名去检索」的链路都从这里取检索词 —— 见
 * `docs/architecture/search-key-extraction.md`。
 */

import AppConfig from "@shared/app-config/renderer";
import { getMusicMeta } from "@renderer/core/music-meta";
import { corpusArtistFor, getTitleCorpus } from "@renderer/core/track-title";

import {
    applyCorpusArtist,
    buildSearchKey,
    buildSearchItem,
    type ISearchKey,
} from "./pure.ts";
import { buildFreeTextQuery } from "./pure.ts";

export {
    applyCorpusArtist,
    buildSearchKey,
    buildSearchItem,
    buildFreeTextQuery,
};
export type { ISearchKey };

/**
 * 语料库补歌手：搜索词必须是「歌名 + 真实歌手」，不能带噪声歌手。
 *
 * 背景（用户 12-17 澄清）：自动矫正会把明显的噪声歌手
 * （如「全球典藏音乐」「UP主名字」）清空为 `""`，但搜索时若只用干净歌名，
 * 结果会偏多；应补回语料库里的可信歌手（如 Madonna），
 * 用「Hung Up Madonna」去搜，命中率最高。
 *
 * 判定逻辑下沉在 pure.ts 的 applyCorpusArtist（零依赖、可单测），
 * 这里只负责查语料库并把候选歌手传进去。
 */
function withCorpusArtist(key: ISearchKey): ISearchKey {
    const corpusArtist = corpusArtistFor(key.title || key.originalTitle);
    return applyCorpusArtist(key, corpusArtist);
}

/**
 * 取一个条目该用的检索键。
 *
 * 口径（用户选定的「语料库投票优先」）：
 *
 * ```
 * 用户手动改过的 meta  >  语料库投票  >  启发式提取  >  只剥标签  >  原样
 * ```
 *
 * 搜索前会再补一次语料库歌手 —— 见 {@link withCorpusArtist}。
 *
 * @param musicItem 歌曲条目
 * @param options.ignoreMeta 忽略用户改过的信息（少数场景要按插件原样检索）
 */
export function getSearchKeyFor(
    musicItem?: IMusic.IMusicItem | null,
    options: { ignoreMeta?: boolean } = {},
): ISearchKey {
    if (!musicItem) {
        return buildSearchKey({ title: "", artist: "" });
    }
    const meta = options.ignoreMeta ? null : getMusicMeta(musicItem);
    const key = buildSearchKey({
        title: musicItem.title,
        artist: musicItem.artist,
        metaTitle: meta?.title,
        metaArtist: meta?.artist,
        corpus: getTitleCorpus(),
        enabled: AppConfig.getConfig("playMusic.smartTrackTitle") !== false,
    });
    return withCorpusArtist(key);
}

/**
 * 取检索词（最常用的一次调用）。
 *
 * 歌名和歌手都取不到时返回空串 —— 调用方据此判断「这个条目没法搜」。
 */
export function getSearchKeywordFor(
    musicItem?: IMusic.IMusicItem | null,
    options: { ignoreMeta?: boolean } = {},
): string {
    return getSearchKeyFor(musicItem, options).keyword;
}

/**
 * 取「标题已清洗」的条目副本，交给插件。
 *
 * 插件的关键词矩阵是从 `musicItem.title` 拼的 ——
 * 只传 keyword 而不改 title，矩阵里的每一项都还是脏的。
 */
export function getSearchableItem(
    musicItem?: IMusic.IMusicItem | null,
    options: { ignoreMeta?: boolean } = {},
): IMusic.IMusicItem | null {
    if (!musicItem) {
        return null;
    }
    const key = getSearchKeyFor(musicItem, options);
    return buildSearchItem(musicItem, key);
}

/**
 * 主搜索框的检索词：用户手打的自由文本。
 *
 * 与 `getSearchKeyFor` 的区别：输入不是某首歌的元数据，
 * 而是用户敲的字 —— 可能搜歌名、可能搜歌单名、可能搜 UP 主名。
 */
export function getFreeTextQuery(input: string): string {
    return buildFreeTextQuery(input, getTitleCorpus());
}

/**
 * 只有歌名与歌手、没有 platform/id 的场景（如听歌识曲的结果）。
 *
 * 这类目标查不了 meta（没有主键），所以只用语料库 + 启发式。
 */
export function getSearchKeyForTarget(target: {
    title?: string | null;
    artist?: string | null;
}): ISearchKey {
    const key = buildSearchKey({
        title: target?.title,
        artist: target?.artist,
        corpus: getTitleCorpus(),
        enabled: AppConfig.getConfig("playMusic.smartTrackTitle") !== false,
    });
    return withCorpusArtist(key);
}
