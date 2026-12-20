/**
 * Last.fm 客户端（装配层）。
 *
 * 只提供档案聚合需要的三个读取方法（只需 api_key，无需用户签名）：
 *   - artist.getinfo   → 简介 / 统计 / 相似艺人 / 标签
 *   - track.getinfo    → 曲目 wiki / 收听数
 *   - artist.getsimilar → 相似艺人
 *
 * 复用 lastfm-scrobbler/pure.ts 的 LASTFM_API_URL 与既有 lastfm.apiKey 配置，
 * 不新增凭据体系。依赖注入（get），单测可离线验证参数与解析。
 *
 * 合规：非商用免费且需 Pro 账号；商用须 partners@last.fm 书面许可，
 * 并署名 "powered by Last.fm" 且回链。项目不内置商用凭据。
 */

import { LASTFM_API_URL } from "../lastfm-scrobbler/pure.ts";

import type {
    ILastFmArtistRaw,
    ILastFmTrackRaw,
} from "./profile-merge.pure.ts";

/** 注入的 HTTP GET */
export type LfmGet = (
    url: string,
    params: Record<string, string>,
) => Promise<unknown>;

/** 构造 Last.fm 请求参数（不含 method 之外的签名） */
export function buildLastFmParams(
    method: string,
    apiKey: string,
    extra: Record<string, string> = {},
): Record<string, string> {
    return {
        method,
        api_key: String(apiKey ?? "").trim(),
        format: "json",
        ...extra,
    };
}

/** artist.getinfo：优先按 MBID，其次按名称 */
export async function getArtistInfo(
    get: LfmGet,
    apiKey: string,
    query: { mbid?: string; artist?: string; lang?: string },
): Promise<ILastFmArtistRaw | null> {
    const extra: Record<string, string> = { lang: query.lang ?? "zh" };
    if (query.mbid) {
        extra.mbid = query.mbid;
    } else if (query.artist) {
        extra.artist = query.artist;
    } else {
        return null;
    }
    try {
        const data = (await get(
            LASTFM_API_URL,
            buildLastFmParams("artist.getinfo", apiKey, extra),
        )) as { artist?: ILastFmArtistRaw; error?: number };
        if (data?.error) {
            return null;
        }
        return data?.artist ?? null;
    } catch {
        return null;
    }
}

/** track.getinfo：优先按 MBID，其次按 artist+track */
export async function getTrackInfo(
    get: LfmGet,
    apiKey: string,
    query: { mbid?: string; artist?: string; track?: string },
): Promise<ILastFmTrackRaw | null> {
    const extra: Record<string, string> = {};
    if (query.mbid) {
        extra.mbid = query.mbid;
    } else if (query.artist && query.track) {
        extra.artist = query.artist;
        extra.track = query.track;
    } else {
        return null;
    }
    try {
        const data = (await get(
            LASTFM_API_URL,
            buildLastFmParams("track.getinfo", apiKey, extra),
        )) as { track?: ILastFmTrackRaw; error?: number };
        if (data?.error) {
            return null;
        }
        return data?.track ?? null;
    } catch {
        return null;
    }
}

/** artist.getsimilar：返回相似艺人列表（可为空） */
export async function getSimilarArtists(
    get: LfmGet,
    apiKey: string,
    query: { mbid?: string; artist?: string; limit?: number },
): Promise<Array<{ name?: string; mbid?: string }>> {
    const extra: Record<string, string> = {
        limit: String(query.limit ?? 10),
    };
    if (query.mbid) {
        extra.mbid = query.mbid;
    } else if (query.artist) {
        extra.artist = query.artist;
    } else {
        return [];
    }
    try {
        const data = (await get(
            LASTFM_API_URL,
            buildLastFmParams("artist.getsimilar", apiKey, extra),
        )) as {
            similarartists?: { artist?: Array<{ name?: string; mbid?: string }> };
        };
        return data?.similarartists?.artist ?? [];
    } catch {
        return [];
    }
}
