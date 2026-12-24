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

import AppConfig from "@shared/app-config/renderer";

import {
    buildArtistProfile,
    buildSongProfile,
    type IArtistProfile,
    type ISongProfile,
} from "@renderer/core/artist-profile";
import { identifyLocalTrack } from "@renderer/core/music-identify";
import { searchRecordings } from "@renderer/core/music-identify/musicbrainz";
import { withMbRetry } from "@renderer/core/music-identify/mb-retry";
import { getSearchKeyForTarget } from "@renderer/core/search-key";
import { hasSongProfileData } from "./profile-merge.pure.ts";
import { buildQueryNameCandidates } from "./query-name.pure.ts";
import { isUpOwnerNameLike } from "./match-quality.pure.ts";
import isLocalMusic from "@renderer/utils/is-local-music";

export type ProfileLoadStage = "idle" | "loading" | "done" | "failed";

/**
 * Last.fm API Key 是否缺失。
 *
 * 没有 key 时 Last.fm 这条数据源会被整条跳过（`readLastFmKey()` 返回空串 →
 * `lfmKey ? ... : undefined`），用户看到的只是「Last.fm 没命中」，
 * 根本不知道是自己没配 key。这里显式暴露出来，让 UI 能提示一句。
 *
 * 2026-12-20 实测：用户配置的 `lastfm.apiKey` 是空字符串，
 * 于是「同学们的音乐君」这类查询只剩 iTunes 一个源，
 * 而 iTunes 的模糊匹配恰好返回了「蚂蚁同学们」—— 缺 key 是这次误判的放大器。
 */
export function useLastFmKeyMissing(): boolean {
    const [missing, setMissing] = useState<boolean>(() =>
        isLastFmKeyMissing(),
    );
    useEffect(() => {
        const callback = () => {
            setMissing(isLastFmKeyMissing());
        };
        AppConfig.onConfigUpdate(callback);
        return () => {
            AppConfig.offConfigUpdate(callback);
        };
    }, []);
    return missing;
}

/** 读取当前配置的 Last.fm key 是否为空 */
function isLastFmKeyMissing(): boolean {
    try {
        return !String(AppConfig.getConfig("lastfm.apiKey") ?? "").trim();
    } catch {
        return false;
    }
}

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

    /**
     * 歌手名是 UP 主 / 歌单类噪声名时，不做文本搜索。
     *
     * 实测（2026-12-20）：条目 `Let it go（Idina Menzel）` 的歌手字段其实是
     * B 站 UP 主名「同学们的音乐君」。拿它去查 MusicBrainz 会得到
     * `artist:"同学们的音乐君" AND recording:"Let it go"` → 0 条，
     * 歌曲资料永远空白；歌手档案那边则会被 iTunes 的模糊匹配带偏到
     * 「蚂蚁同学们」。这里提前判定并给出明确的 note，让 UI 提示用户
     * 「这个歌手字段不是歌手名」，而不是显示一个错的结果。
     */
    if (isUpOwnerNameLike(musicItem.artist)) {
        return {
            title: musicItem.title,
            artist: musicItem.artist,
            note: "artist_not_real",
        };
    }

    // 其它来源：按标题/歌手文本搜索。
    // 标题与歌手名都可能是「中文名（外文名）」写法，原样搜匹配不到，
    // 因此用候选名依次尝试（见 query-name.pure.ts），命中即停。
    // 与 index.ts 的 mbGet 一致：MB 偶发 503（实测 4 次里 2 次）必须重试，
    // 否则 searchRecordings 会把异常吞成 []，整首歌被误判「未匹配到」。
    const mbGet = async (url: string, params?: Record<string, string>) => {
        const axios = (await import("axios")).default;
        return withMbRetry(async () => {
            const response = await axios.get(url, {
                params,
                headers: {
                    "User-Agent":
                        "MusicFreeDesktop/1.0 (+https://github.com/baidudock/ElegantMusicFreeDesktop; song-profile)",
                },
                timeout: 20_000,
            });
            return response.data;
        });
    };

    // 走统一搜索键清洗：标题带「(Live版)」「--动态简谱」「歌名 - 歌手」时，
    // 原样组 `artist:"..." AND recording:"..."` 几乎必为 0 条。
    const searchKey = getSearchKeyForTarget({
        title: musicItem.title,
        artist: musicItem.artist,
    });
    const queryTitle = searchKey.title || musicItem.title;
    const queryArtist = searchKey.artist || musicItem.artist;
    const titleCandidates = buildQueryNameCandidates(queryTitle);
    const artistCandidates = buildQueryNameCandidates(queryArtist);
    // 噪声歌手被清洗成空时，只按标题搜，避免内层循环一次都不执行
    const artistQueryList = artistCandidates.length ? artistCandidates : [""];

    let candidates: Awaited<
        ReturnType<typeof searchRecordings>
    > = [];
    for (const title of titleCandidates) {
        // 歌手名也取候选：优先用原名，配对时再试其它歌手候选
        for (const artist of artistQueryList) {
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
            title: queryTitle,
            artist: queryArtist,
        };
    }
    return {
        artistMbid: fromItem.artistMbid,
        title: queryTitle,
        artist: queryArtist,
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
                // UP 主名歌手是保护性拦截：不拿噪声名去兜底检索，防止 iTunes 模糊错配
                if (!ids.recordingMbid && ids.note === "artist_not_real") {
                    setState({
                        stage: "failed",
                        data: null,
                        recordingMbid: undefined,
                        artistMbid: ids.artistMbid,
                        note: "artist_not_real",
                    });
                    return;
                }
                // MB 没拿到身份时仍走 buildSongProfile 的 iTunes / Last.fm 兜底；
                // 只有兜底也没资料才判「未匹配到这首歌」。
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
                if (!ids.recordingMbid && !hasSongProfileData(profile)) {
                    setState({
                        stage: "failed",
                        data: null,
                        recordingMbid: undefined,
                        artistMbid: ids.artistMbid,
                        note: ids.note ?? "not_matched",
                    });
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
            /**
             * 歌手名是 UP 主 / 歌单类噪声名时直接拒绝查询。
             *
             * 实测（2026-12-20）：「同学们的音乐君」这类名字查下去，
             * 各源要么 404 / 0 条，要么被 iTunes 的模糊匹配带到
             * 「蚂蚁同学们」这类无关歌手。与其展示一个错的档案，
             * 不如明确告诉用户「这个字段不是歌手名」。
             *
             * 有 MBID 时仍可查 —— MBID 是精确标识，不受名字噪声影响。
             */
            if (!artistMbid && artistName && isUpOwnerNameLike(artistName)) {
                setState({
                    stage: "failed",
                    data: null,
                    note: "artist_not_real",
                });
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
