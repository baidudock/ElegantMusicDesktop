/**
 * TheAudioDB 客户端（装配层）。
 *
 * 只提供档案聚合需要的两个查询（均以 MusicBrainz ID 直接查询，三源对齐的关键）：
 *   - artist-mb.php?i=<ArtistMBID>   → 歌手传记 / 风格 / 封面
 *   - track-mb.php?i=<RecordingMBID> → 曲目信息
 *
 * 依赖注入（get 函数），单测可离线验证 URL 与解析。
 * API key 由用户自行申请（免费 key 约 30 次/分；免费 key 不得用于上架商店）。
 */

import type {
    ITheAudioDbArtistRaw,
    ITheAudioDbTrackRaw,
} from "./profile-merge.pure.ts";

/** TheAudioDB v1 基础地址 */
export const THEAUDIODB_V1_BASE = "https://www.theaudiodb.com/api/v1/json";

/** 注入的 HTTP GET */
export type AdbGet = (url: string) => Promise<unknown>;

/** 构造 v1 基础 URL：/json/<KEY>/<endpoint> */
export function buildAdbUrl(key: string, endpoint: string): string {
    const safeKey = encodeURIComponent(String(key ?? "").trim() || "123");
    return `${THEAUDIODB_V1_BASE}/${safeKey}/${endpoint}`;
}

/** 查询歌手（按 MusicBrainz artist MBID） */
export async function lookupArtistByMbid(
    get: AdbGet,
    key: string,
    artistMbid: string,
): Promise<ITheAudioDbArtistRaw | null> {
    const mbid = String(artistMbid ?? "").trim();
    if (!mbid) {
        return null;
    }
    try {
        const url = buildAdbUrl(key, `artist-mb.php?i=${encodeURIComponent(mbid)}`);
        const data = (await get(url)) as { artists?: ITheAudioDbArtistRaw[] };
        const artist = data?.artists?.[0];
        return artist ?? null;
    } catch {
        return null;
    }
}

/**
 * 查询歌手（按歌手名，降级通道）。
 *
 * MBID 由不稳定的 MusicBrainz 提供；当识别失败拿不到 MBID 时，
 * 用 TheAudioDB 自带的 search.php?s=<name> 按名称查询，避免整个档案链路卡死。
 */
export async function lookupArtistByName(
    get: AdbGet,
    key: string,
    artistName: string,
): Promise<ITheAudioDbArtistRaw | null> {
    const name = String(artistName ?? "").trim();
    if (!name) {
        return null;
    }
    try {
        const url = buildAdbUrl(
            key,
            `search.php?s=${encodeURIComponent(name)}`,
        );
        const data = (await get(url)) as { artists?: ITheAudioDbArtistRaw[] };
        const artist = data?.artists?.[0];
        return artist ?? null;
    } catch {
        return null;
    }
}

/** 查询曲目（按 MusicBrainz recording MBID） */
export async function lookupTrackByMbid(
    get: AdbGet,
    key: string,
    recordingMbid: string,
): Promise<ITheAudioDbTrackRaw | null> {
    const mbid = String(recordingMbid ?? "").trim();
    if (!mbid) {
        return null;
    }
    try {
        const url = buildAdbUrl(key, `track-mb.php?i=${encodeURIComponent(mbid)}`);
        const data = (await get(url)) as { tracks?: ITheAudioDbTrackRaw[] };
        const track = data?.tracks?.[0];
        return track ?? null;
    } catch {
        return null;
    }
}
