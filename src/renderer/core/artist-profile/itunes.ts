/**
 * iTunes Search API 客户端（装配层）。
 *
 * 为什么需要它：实测 MusicBrainz / TheAudioDB 对中文歌手与部分外文歌手
 * 覆盖很差或直接 0 条，而 iTunes 对「周杰伦」「晴天」这类中文条目命中良好，
 * 且免费、无需 key。
 *
 * 它提供的是「身份 + 流派 + 封面 + 正名（常为繁体）」，不是完整传记，
 * 因此只作为档案的补充源，不替代 MusicBrainz / TheAudioDB。
 *
 * 文档：https://performance-partners.apple.com/search-api
 * 注意：中文条目需带 storefront 参数（实测 country=tw 命中，country=cn 对
 * 中文歌名可能 0 条）。
 */

import type {
    IItunesArtistRaw,
    IItunesTrackRaw,
} from "./profile-merge.pure.ts";

/** iTunes Search API 基础地址 */
export const ITUNES_SEARCH_BASE = "https://itunes.apple.com/search";

/** 注入的 HTTP GET */
export type ItunesGet = (url: string) => Promise<unknown>;

/** 默认 storefront：台湾区对中文条目覆盖最好 */
export const ITUNES_DEFAULT_COUNTRY = "tw";

/**
 * 构造 iTunes 搜索 URL。
 * @param term 搜索词
 * @param entity musicArtist | song | album
 * @param limit 条数上限
 * @param country storefront（影响中文条目命中）
 */
export function buildItunesUrl(
    term: string,
    entity: "musicArtist" | "song" | "album" = "musicArtist",
    limit = 5,
    country: string = ITUNES_DEFAULT_COUNTRY,
): string {
    const q = encodeURIComponent(String(term ?? "").trim());
    const n = Math.max(1, Math.min(Math.floor(limit) || 1, 50));
    const c = encodeURIComponent(country);
    return `${ITUNES_SEARCH_BASE}?term=${q}&entity=${entity}&limit=${n}&country=${c}`;
}

/**
 * 按名称搜索歌手。
 * 返回首个结果；无结果返回 null。
 */
export async function searchArtist(
    get: ItunesGet,
    term: string,
    options?: { limit?: number; country?: string },
): Promise<IItunesArtistRaw | null> {
    const name = String(term ?? "").trim();
    if (!name) {
        return null;
    }
    try {
        const url = buildItunesUrl(
            name,
            "musicArtist",
            options?.limit ?? 1,
            options?.country,
        );
        const data = (await get(url)) as { results?: IItunesArtistRaw[] };
        return data?.results?.[0] ?? null;
    } catch {
        return null;
    }
}

/**
 * 按名称搜索曲目。
 * 返回首个结果；无结果返回 null。
 */
export async function searchTrack(
    get: ItunesGet,
    term: string,
    options?: { limit?: number; country?: string },
): Promise<IItunesTrackRaw | null> {
    const title = String(term ?? "").trim();
    if (!title) {
        return null;
    }
    try {
        const url = buildItunesUrl(
            title,
            "song",
            options?.limit ?? 1,
            options?.country,
        );
        const data = (await get(url)) as { results?: IItunesTrackRaw[] };
        return data?.results?.[0] ?? null;
    } catch {
        return null;
    }
}
