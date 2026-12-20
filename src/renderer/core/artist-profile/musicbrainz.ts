/**
 * MusicBrainz 档案读取客户端（装配层）。
 *
 * 与 P1 的 musicbrainz.ts（只做识别搜索）互补：这里按 MBID 取档案原始字段，
 * 供 mergeSongProfile / mergeArtistProfile 使用。
 * 依赖注入（get），由 index.ts 注入带限流的 axios 封装。
 */

import type {
    IMbArtistRaw,
    IMbRecordingRaw,
} from "./profile-merge.pure.ts";

/** MusicBrainz Web Service 根地址（与 P1 保持一致） */
export const MUSICBRAINZ_WS_BASE = "https://musicbrainz.org/ws/2";

/** 注入的 HTTP GET */
export type MbGet = (
    url: string,
    params: Record<string, string>,
) => Promise<unknown>;

/** 从 recording 原始响应的 relations 里展开词曲作者名 */
export function extractWriters(recording: unknown): string[] {
    const relations = (recording as { relations?: unknown })?.relations;
    if (!Array.isArray(relations)) {
        return [];
    }
    const names: string[] = [];
    for (const rel of relations) {
        if (!rel || typeof rel !== "object") {
            continue;
        }
        const r = rel as {
            type?: string;
            artist?: { name?: string };
            work?: { "artist-relations"?: unknown };
        };
        // 直接挂 artist 的关系（如 lyricist / composer 经 work）
        if (r.artist?.name) {
            names.push(String(r.artist.name));
        }
    }
    return names;
}

/** 按 MBID 查 recording（含 releases / annotation / genres / relations） */
export async function getRecordingByMbid(
    get: MbGet,
    recordingMbid: string,
): Promise<IMbRecordingRaw | null> {
    const mbid = String(recordingMbid ?? "").trim();
    if (!mbid) {
        return null;
    }
    try {
        const data = (await get(
            `${MUSICBRAINZ_WS_BASE}/recording/${encodeURIComponent(mbid)}`,
            {
                inc: "artist-credits+releases+annotation+genres+work-rels+artist-rels",
                fmt: "json",
            },
        )) as unknown;
        if (!data || typeof data !== "object") {
            return null;
        }
        const raw = data as IMbRecordingRaw & { relations?: unknown };
        return {
            id: raw.id,
            title: raw.title,
            "artist-credit": raw["artist-credit"],
            releases: raw.releases,
            annotation: raw.annotation,
            genres: raw.genres,
            writers: extractWriters(data),
        };
    } catch {
        return null;
    }
}

/** 按 MBID 查 artist（含 genres / country / life-span） */
export async function getArtistByMbid(
    get: MbGet,
    artistMbid: string,
): Promise<IMbArtistRaw | null> {
    const mbid = String(artistMbid ?? "").trim();
    if (!mbid) {
        return null;
    }
    try {
        const data = (await get(
            `${MUSICBRAINZ_WS_BASE}/artist/${encodeURIComponent(mbid)}`,
            { inc: "genres+aliases", fmt: "json" },
        )) as {
            id?: string;
            name?: string;
            country?: string;
            genres?: Array<{ name?: string }>;
            "life-span"?: { begin?: string };
        };
        if (!data || typeof data !== "object") {
            return null;
        }
        const begin = String(data["life-span"]?.begin ?? "");
        const yearMatch = /^(\d{4})/.exec(begin);
        return {
            id: data.id,
            name: data.name,
            country: data.country,
            genres: data.genres,
            formedYear: yearMatch ? Number(yearMatch[1]) : undefined,
        };
    } catch {
        return null;
    }
}
