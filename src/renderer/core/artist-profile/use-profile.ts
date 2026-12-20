/**
 * 档案数据加载 hook（渲染层）。
 *
 * 流程：条目 → MusicBrainz 身份 → 三源档案。
 * - 本地曲库：先用 music-identify 识别出 recording/artist MBID；
 * - 其它来源：条目本身可能已带 MBID 字段（平台插件可提供），否则只能按
 *   标题/歌手走 MusicBrainz 文本搜索拿候选。
 *
 * 任何一步失败都不抛错，改为返回带 note 的空档案，由 UI 显示「暂无资料」。
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
    buildArtistProfile,
    buildSongProfile,
    type IArtistProfile,
    type ISongProfile,
} from "@renderer/core/artist-profile";
import { identifyLocalTrack } from "@renderer/core/music-identify";
import { searchRecordings } from "@renderer/core/music-identify/musicbrainz";
import { buildQueryNameCandidates } from "./query-name.pure.ts";
import isLocalMusic from "@renderer/utils/is-local-music";

export type ProfileLoadStage = "idle" | "loading" | "done" | "failed";

export interface IProfileState<T> {
    stage: ProfileLoadStage;
    data: T | null;
    /** 识别阶段得到的 MBID，用于「查看歌手档案」跳转 */
    artistMbid?: string;
    recordingMbid?: string;
    /** 诊断信息（识别失败原因等） */
    note?: string;
}

export interface IUseSongProfileOptions {
    /** 强制重新识别（跳过缓存） */
    force?: boolean;
    /**
     * 已解析的身份，传入则跳过识别链（从歌手档案返回歌曲档案时复用）。
     * 使用基础类型字段而非对象，保证 useEffect 依赖稳定。
     */
    resolvedRecordingMbid?: string;
    resolvedArtistMbid?: string;
    resolvedTitle?: string;
    resolvedArtist?: string;
}

/** 从条目里取平台自带的 MBID（若插件提供） */
export function readMbidFromItem(item?: IMusic.IMusicItem | null): {
    recordingMbid?: string;
    artistMbid?: string;
} {
    const raw = (item ?? {}) as unknown as Record<string, unknown>;
    const recording = raw.mbid ?? raw.musicBrainzRecordingId ?? raw.recordingMbid;
    const artist = raw.artistMbid ?? raw.musicBrainzArtistId;
    return {
        recordingMbid: typeof recording === "string" ? recording : undefined,
        artistMbid: typeof artist === "string" ? artist : undefined,
    };
}

/**
 * 解析条目的 MusicBrainz 身份。
 * 本地曲库走指纹/ISRC/文本识别；其它来源优先用平台自带 MBID。
 */
export async function resolveSongMbid(
    musicItem?: IMusic.IMusicItem | null,
    options?: IUseSongProfileOptions,
): Promise<{
        recordingMbid?: string;
        artistMbid?: string;
        title?: string;
        artist?: string;
        note?: string;
    }> {
    if (!musicItem) {
        return { note: "no_item" };
    }
    const fromItem = readMbidFromItem(musicItem);
    if (fromItem.recordingMbid) {
        return {
            ...fromItem,
            title: musicItem.title,
            artist: musicItem.artist,
        };
    }

    // 本地曲库：走识别链
    if (isLocalMusic(musicItem)) {
        const localPath = (musicItem as unknown as { localPath?: string })
            .localPath;
        if (!localPath) {
            return { note: "no_local_path" };
        }
        const resolution = await identifyLocalTrack(
            localPath,
            {
                title: musicItem.title,
                artist: musicItem.artist,
                album: musicItem.album,
            },
            { force: options?.force },
        );
        if (resolution.recordingMbid) {
            return {
                recordingMbid: resolution.recordingMbid,
                artistMbid: resolution.artistMbid,
                title: resolution.title ?? musicItem.title,
                artist: resolution.artist ?? musicItem.artist,
            };
        }
        return {
            title: musicItem.title,
            artist: musicItem.artist,
            note:
                resolution.degraded
                    ? "not_matched"
                    : (resolution.note ?? "identify_failed"),
        };
    }

    // 其它来源：按标题/歌手文本搜索。
    // 标题与歌手名都可能是「中文名（外文名）」写法，原样搜匹配不到，
    // 因此用候选名依次尝试（见 query-name.pure.ts），命中即停。
    const mbGet = async (url: string, params?: Record<string, string>) => {
        const axios = (await import("axios")).default;
        const response = await axios.get(url, {
            params,
            headers: {
                "User-Agent":
                    "MusicFreeDesktop/1.0 (+https://github.com/baidudock/ElegantMusicFreeDesktop; song-profile)",
            },
            timeout: 20_000,
        });
        return response.data;
    };

    const titleCandidates = buildQueryNameCandidates(musicItem.title);
    const artistCandidates = buildQueryNameCandidates(musicItem.artist);

    let candidates: Awaited<
        ReturnType<typeof searchRecordings>
    > = [];
    for (const title of titleCandidates) {
        // 歌手名也取候选：优先用原名，配对时再试其它歌手候选
        for (const artist of artistCandidates) {
            const found = await searchRecordings(
                mbGet,
                title,
                artist,
            ).catch(() => []);
            if (found.length) {
                candidates = found;
                break;
            }
        }
        if (candidates.length) {
            break;
        }
    }
    const first = candidates[0];
    if (first?.id) {
        const credit = Array.isArray(first["artist-credit"])
            ? first["artist-credit"]
            : [];
        let artistMbid: string | undefined;
        for (const c of credit) {
            if (c && typeof c === "object" && c.artist?.id) {
                artistMbid = c.artist.id;
                break;
            }
        }
        return {
            recordingMbid: first.id,
            artistMbid: artistMbid ?? fromItem.artistMbid,
            title: musicItem.title,
            artist: musicItem.artist,
        };
    }
    return {
        artistMbid: fromItem.artistMbid,
        title: musicItem.title,
        artist: musicItem.artist,
        note: "not_matched",
    };
}

/** 加载歌曲档案 */
export function useSongProfile(
    musicItem?: IMusic.IMusicItem | null,
    options?: IUseSongProfileOptions,
): IProfileState<ISongProfile> & { reload: () => void } {
    const [state, setState] = useState<IProfileState<ISongProfile>>({
        stage: "idle",
        data: null,
    });
    const [tick, setTick] = useState(0);
    const aliveRef = useRef(true);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            setState({ stage: "loading", data: null });
            try {
                // 已有解析结果则直接复用，跳过识别链（返回歌曲档案时避免再次触发 MusicBrainz）
                const ids = options?.resolvedRecordingMbid
                    ? {
                        recordingMbid: options.resolvedRecordingMbid,
                        artistMbid: options.resolvedArtistMbid,
                        title: options.resolvedTitle ?? musicItem?.title,
                        artist: options.resolvedArtist ?? musicItem?.artist,
                    }
                    : await resolveSongMbid(musicItem, options);
                if (cancelled) {
                    return;
                }
                if (!ids.recordingMbid) {
                    setState({
                        stage: "failed",
                        data: null,
                        recordingMbid: ids.recordingMbid,
                        artistMbid: ids.artistMbid,
                        note: ids.note ?? "not_matched",
                    });
                    return;
                }
                const profile = await buildSongProfile({
                    recordingMbid: ids.recordingMbid,
                    title: ids.title,
                    artist: ids.artist,
                    // reload() 递增 tick，表示用户主动刷新 —— 跳过缓存读
                    force: options?.force || tick > 0,
                });
                if (cancelled) {
                    return;
                }
                setState({
                    stage: "done",
                    data: profile,
                    recordingMbid: ids.recordingMbid,
                    artistMbid: ids.artistMbid ?? profile.artistMbid,
                });
            } catch (e) {
                if (cancelled) {
                    return;
                }
                setState({
                    stage: "failed",
                    data: null,
                    note: e instanceof Error ? e.message : "load_failed",
                });
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [
        musicItem,
        options?.force,
        options?.resolvedRecordingMbid,
        options?.resolvedArtistMbid,
        options?.resolvedTitle,
        options?.resolvedArtist,
        tick,
    ]);

    const reload = useCallback(() => {
        setTick((v) => v + 1);
    }, []);

    return { ...state, reload };
}

/** 加载歌手档案 */
export function useArtistProfile(
    artistMbid?: string,
    artistName?: string,
    includeSimilar = true,
    force = false,
): IProfileState<IArtistProfile> & { reload: () => void } {
    const [state, setState] = useState<IProfileState<IArtistProfile>>({
        stage: "idle",
        data: null,
    });
    const [tick, setTick] = useState(0);
    const aliveRef = useRef(true);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            if (!artistMbid && !artistName) {
                setState({ stage: "failed", data: null, note: "no_artist" });
                return;
            }
            setState({ stage: "loading", data: null });
            try {
                const profile = await buildArtistProfile({
                    artistMbid,
                    artistName,
                    includeSimilar,
                    force: force || tick > 0,
                });
                if (cancelled) {
                    return;
                }
                setState({
                    stage: "done",
                    data: profile,
                    artistMbid: profile.artistMbid ?? artistMbid,
                });
            } catch (e) {
                if (cancelled) {
                    return;
                }
                setState({
                    stage: "failed",
                    data: null,
                    note: e instanceof Error ? e.message : "load_failed",
                });
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [artistMbid, artistName, includeSimilar, force, tick]);

    const reload = useCallback(() => {
        setTick((v) => v + 1);
    }, []);

    return { ...state, reload };
}
