/**
 * MusicBrainz Web Service 轻量客户端（装配层）。
 *
 * 只提供 P1 识别层需要的两个查询：
 *   - ISRC 直查：/ws/2/isrc/<ISRC>   → 用于 L1
 *   - 文本搜索：/ws/2/recording?query=... → 用于 L3
 *
 * 依赖注入（get 函数），单测可离线验证参数与解析。
 * 生产环境注入带串行限流（≤1 req/s）与 User-Agent 的 axios 封装（见 index.ts）。
 */

import type {
    IIsrcRecording,
    IMbRecordingCandidate,
} from "./identity.pure.ts";

/** MusicBrainz Web Service 根地址 */
export const MUSICBRAINZ_WS_BASE = "https://musicbrainz.org/ws/2";

/** 注入的 HTTP GET：返回解析后的 JSON */
export type MbGet = (url: string, params?: Record<string, string>) => Promise<unknown>;

/**
 * 构造 ISRC 直查 URL 与参数。
 * 文档：GET /ws/2/isrc/<ISRC>?inc=artist-credits+releases&fmt=json
 */
export function buildIsrcLookup(
    isrc: string,
): { url: string; params: Record<string, string> } {
    return {
        url: `${MUSICBRAINZ_WS_BASE}/isrc/${encodeURIComponent(isrc)}`,
        params: { inc: "artist-credits+releases", fmt: "json" },
    };
}

/**
 * 构造 recording 文本搜索 URL 与参数。
 * 文档：GET /ws/2/recording?query=artist:"..." AND recording:"..."&fmt=json
 */
export function buildRecordingSearch(
    title: string,
    artist: string,
    limit = 5,
): { url: string; params: Record<string, string> } {
    const escaped = (value: string) => value.replace(/"/g, "\\\"");
    const query = [
        artist ? `artist:"${escaped(artist)}"` : "",
        title ? `recording:"${escaped(title)}"` : "",
    ]
        .filter(Boolean)
        .join(" AND ");
    return {
        url: `${MUSICBRAINZ_WS_BASE}/recording`,
        params: { query, limit: String(limit), fmt: "json" },
    };
}

/** ISRC 直查，返回 recordings 数组（可能为空） */
export async function searchByIsrc(
    get: MbGet,
    isrc: string,
): Promise<IIsrcRecording[]> {
    const { url, params } = buildIsrcLookup(isrc);
    try {
        const data = (await get(url, params)) as {
            recordings?: IIsrcRecording[];
        };
        return Array.isArray(data?.recordings) ? data.recordings : [];
    } catch {
        return [];
    }
}

/** 文本搜索，返回 recordings 候选数组（可能为空） */
export async function searchRecordings(
    get: MbGet,
    title: string,
    artist: string,
    limit = 5,
): Promise<IMbRecordingCandidate[]> {
    if (!title && !artist) {
        return [];
    }
    const { url, params } = buildRecordingSearch(title, artist, limit);
    try {
        const data = (await get(url, params)) as {
            recordings?: IMbRecordingCandidate[];
        };
        return Array.isArray(data?.recordings) ? data.recordings : [];
    } catch {
        return [];
    }
}
