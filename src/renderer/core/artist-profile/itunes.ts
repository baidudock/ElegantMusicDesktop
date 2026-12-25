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
import {
    isArtistNameMatch,
    isExactArtistNameMatch,
    isItunesTrackMatch,
} from "./match-quality.pure.ts";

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
 *
 * ⚠️ **iTunes 的搜索是模糊匹配**，会返回与查询词只是「有点像」的歌手。
 * 实测（2026-12-20）：查「同学们的音乐君」（B 站 UP 主名）返回
 * **「蚂蚁同学们」**（Mandopop 艺人，artistId 1785272500）——
 * 原实现直接取 `results[0]` 且不做任何校验，于是这个无关歌手
 * 被当成查询对象展示在歌手档案里。
 *
 * 现在取回候选后逐个做**名字匹配校验**（见 match-quality.pure.ts），
 * 只有确实是同一个歌手的才采用；全部不匹配则返回 null（降级，不展示错人）。
 *
 * ⚠️ **先找完全相等的候选，再退回宽松匹配**。iTunes 的模糊搜索会把
 * 另一个同名实体排在前面：实测（2026-12-25）查「Natania」时第一个候选是
 * 「Natania Lalwani」（Hip-Hop/Rap，《Four More Shots Please!》原声带艺人），
 * 与唱《Team》的「Natania」（Pop）是两个人。若只按「包含关系」取第一个匹配，
 * 就会展示错的那个。
 *
 * @param options.limit 取回多少候选参与校验（默认 5，避免误伤合法写法）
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
            options?.limit ?? 5,
            options?.country,
        );
        const data = (await get(url)) as { results?: IItunesArtistRaw[] };
        const results = data?.results;
        if (!Array.isArray(results) || !results.length) {
            return null;
        }
        const candidates = results.filter(
            (item) => item && typeof item === "object",
        );
        // 第一轮：完全相等 —— 精确命中优先，避免被同名实体顶替
        for (const item of candidates) {
            if (isExactArtistNameMatch(item.artistName, name)) {
                return item;
            }
        }
        // 第二轮：宽松匹配 —— 取第一个确实对得上的
        for (const item of candidates) {
            if (isArtistNameMatch(item.artistName, name)) {
                return item;
            }
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * 按名称搜索曲目。
 *
 * 与 `searchArtist` 一样，iTunes 曲目搜索也是模糊匹配，不能只取 `results[0]`：
 * 取回多个候选后逐个做「歌名 + 歌手」相似度校验（见 `isItunesTrackMatch`），
 * 返回首个确实对得上的曲目；全部不匹配则返回 null（降级，不展示错歌）。
 *
 * @param options.artistInTerm 把歌手名也拼进搜索词。
 *   歌名过于常见时（如《Team》《Hello》），只搜歌名会被同名歌刷屏 ——
 *   实测（2026-12-25）iTunes 对 `term=Team` 的前 20 条全是别人的同名歌，
 *   唱《Team》的 Natania 根本不在里面；`term=Team Natania` 则第一条即命中。
 *   此时应带上歌手再搜一轮。
 */
export async function searchTrack(
    get: ItunesGet,
    term: string,
    options?: {
        limit?: number;
        country?: string;
        artist?: string;
        artistInTerm?: boolean;
    },
): Promise<IItunesTrackRaw | null> {
    const title = String(term ?? "").trim();
    if (!title) {
        return null;
    }
    const artist = String(options?.artist ?? "").trim();
    // 校验始终用原始歌名，拼接只影响「搜什么」，不影响「算不算匹配」
    const searchTerm =
        options?.artistInTerm && artist ? `${title} ${artist}` : title;
    try {
        const url = buildItunesUrl(
            searchTerm,
            "song",
            options?.limit ?? 5,
            options?.country,
        );
        const data = (await get(url)) as { results?: IItunesTrackRaw[] };
        const results = Array.isArray(data?.results) ? data.results : [];
        const matched = results.filter((item) =>
            isItunesTrackMatch(title, options?.artist, item),
        );
        if (!matched.length) {
            return null;
        }
        /**
         * 歌手完全相等的候选优先。
         *
         * 曲目侧的歌手校验用的是宽松的 `isArtistNameMatch`（要放行
         * 「Idina Menzel (Idina Menzel)」这类合法全称写法），代价是
         * 「Natania」也会匹配上「Natania Lalwani」—— 那可能是另一个人。
         * 与 `searchArtist` 同口径：先找完全相等的。
         */
        if (artist) {
            const exact = matched.find((item) =>
                isExactArtistNameMatch(item.artistName, artist),
            );
            if (exact) {
                return exact;
            }
        }
        return matched[0];
    } catch {
        return null;
    }
}
