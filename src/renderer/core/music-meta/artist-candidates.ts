/**
 * 候选歌手装配层：本地线索 + 在线音源搜索。
 *
 * 纯逻辑在 artist-candidates.pure.ts；这里负责取数：
 * - 本地：原始文本线索 + 当前歌单语料库同歌名的可信歌手；
 * - 在线：并发调用已启用的音源插件 `search`，按歌名匹配聚合歌手投票。
 *   每个插件单独超时（复用「找完整版」的同一套额度），慢插件不拖累其它插件；
 *   失败/无插件时自然退化为仅本地候选。
 */

import PluginManager from "@shared/plugin-manager/renderer";
import { getPluginSearchTimeout } from "@renderer/core/music-full-version";
import { searchWithPerPluginTimeout } from "@renderer/core/music-full-version/search";
import { getTitleCorpus } from "@renderer/core/track-title";
import {
    extractTrackTitle,
    listCorpusArtistCandidates,
    normalizeTrackKey,
} from "@renderer/core/track-title/pure.ts";
import {
    aggregateOnlineArtistCandidates,
    extractLocalArtistCandidates,
    mergeArtistCandidates,
    type ISearchResultItem,
} from "./artist-candidates.pure.ts";

/** 本地候选：原始标题/歌手文本线索 + 本地歌单语料库同歌名的可信歌手 */
export function getLocalArtistCandidates(
    rawTitle: unknown,
    rawArtist: unknown,
    resolvedTitle: unknown,
): string[] {
    const title = String(resolvedTitle ?? rawTitle ?? "").trim();
    if (!title) {
        return [];
    }
    const textCandidates = extractLocalArtistCandidates(
        rawTitle,
        rawArtist,
        title,
    );
    const corpusCandidates = listCorpusArtistCandidates(
        getTitleCorpus(),
        title,
    ).map((item) => item.name);
    return mergeArtistCandidates(textCandidates, corpusCandidates);
}

/** 同一条歌名在本次会话内只在线搜索一次；无结果/失败不缓存，允许重试 */
const onlineSearchCache = new Map<string, Promise<string[]>>();

/** 在线候选：并发问已启用的音源插件，按歌名匹配聚合歌手投票 */
export function searchOnlineArtistCandidates(
    resolvedTitle: unknown,
): Promise<string[]> {
    const query = extractTrackTitle(String(resolvedTitle ?? "")).title.trim();
    const cacheKey = normalizeTrackKey(query);
    if (!query || !cacheKey) {
        return Promise.resolve([]);
    }
    const cached = onlineSearchCache.get(cacheKey);
    if (cached) {
        return cached;
    }
    const task = (async () => {
        try {
            const plugins = PluginManager.getSearchablePlugins("music");
            if (!plugins.length) {
                return [];
            }
            const requests = plugins.map((plugin) => () =>
                PluginManager.callPluginDelegateMethod(
                    plugin,
                    "search",
                    query,
                    1,
                    "music",
                ),
            ) as Array<() => Promise<{ data?: ISearchResultItem[] } | null>>;
            const outcomes = await searchWithPerPluginTimeout<ISearchResultItem>(
                requests,
                getPluginSearchTimeout(),
            );
            const items: ISearchResultItem[] = [];
            for (const outcome of outcomes) {
                items.push(...outcome.data);
            }
            const names = aggregateOnlineArtistCandidates(query, items);
            if (!names.length) {
                onlineSearchCache.delete(cacheKey);
            }
            return names;
        } catch (e) {
            console.log("[artist-candidates] 在线搜索候选歌手失败", e);
            onlineSearchCache.delete(cacheKey);
            return [];
        }
    })();
    onlineSearchCache.set(cacheKey, task);
    return task;
}
