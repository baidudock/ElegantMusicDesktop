/**
 * 三源档案聚合装配层。
 *
 * 输入一个 MBID（recording 或 artist），并发查 MusicBrainz / TheAudioDB / Last.fm，
 * 交给 profile-merge.pure.ts 合并成统一 IArtistProfile / ISongProfile。
 *
 * 任何一源失败都自然降级（该源字段留空），绝不抛错打断调用方。
 * 字段来源标注由纯模块统一附上，本层不丢失来源信息。
 */

import axios from "axios";
import AppConfig from "@shared/app-config/renderer";
import { appUtil } from "@shared/utils/renderer";

import {
    mergeArtistProfile,
    mergeSongProfile,
    type IArtistProfile,
    type IMbArtistRaw,
    type IMbRecordingRaw,
    type ISongProfile,
    type ILastFmArtistRaw,
    type ILastFmTrackRaw,
    type ITheAudioDbArtistRaw,
    type ITheAudioDbTrackRaw,
    type IItunesArtistRaw,
    type IItunesTrackRaw,
    type IEncyclopediaRaw,
} from "./profile-merge.pure.ts";
import {
    getArtistByMbid,
    getRecordingByMbid,
    type MbGet,
} from "./musicbrainz.ts";
import {
    lookupArtistByMbid,
    lookupArtistByName,
    lookupTrackByMbid,
    type AdbGet,
} from "./theaudiodb.ts";
import {
    getArtistInfo,
    getSimilarArtists,
    getTrackInfo,
    type LfmGet,
} from "./lastfm.ts";
import {
    getCachedArtistProfile,
    getCachedSongProfile,
    putCachedArtistProfile,
    putCachedSongProfile,
} from "./profile-cache.ts";
import { artistCacheKey, songCacheKey } from "./profile-cache.pure.ts";
import { buildQueryNameCandidates } from "./query-name.pure.ts";
import { buildSearchKey } from "@renderer/core/search-key/pure.ts";
import { searchArtist, searchTrack, type ItunesGet } from "./itunes.ts";
import { lookupArtistByBaike, type BaikeGet } from "./baike.ts";
import { lookupWikiSummary, type WikiGet } from "./wikipedia.ts";
import { withMbRetry } from "@renderer/core/music-identify/mb-retry.ts";

/** MusicBrainz 串行限流（与 P1 相同约束：≤1 req/s + User-Agent） */
const MB_MIN_INTERVAL_MS = 1100;
const MB_USER_AGENT =
    "MusicFreeDesktop/1.0 (+https://github.com/baidudock/ElegantMusicFreeDesktop; artist-profile)";

let mbChain: Promise<unknown> = Promise.resolve();
let mbLastAt = 0;

async function mbGet(
    url: string,
    params?: Record<string, string>,
): Promise<unknown> {
    const task = async () =>
        withMbRetry(async () => {
            const wait = MB_MIN_INTERVAL_MS - (Date.now() - mbLastAt);
            if (wait > 0) {
                await new Promise((resolve) => setTimeout(resolve, wait));
            }
            mbLastAt = Date.now();
            const response = await axios.get(url, {
                params,
                headers: { "User-Agent": MB_USER_AGENT },
                timeout: 20_000,
            });
            return response.data;
        });
    const result = mbChain.then(task, task);
    mbChain = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

/** TheAudioDB 的 GET */
const adbGet: AdbGet = async (url: string) => {
    const response = await axios.get(url, { timeout: 20_000 });
    return response.data;
};

/** Last.fm 的 GET */
const lfmGet: LfmGet = async (url, params) => {
    const response = await axios.get(url, { params, timeout: 20_000 });
    return response.data;
};

/** iTunes Search API 的 GET（免费、无需 key） */
const itunesGet: ItunesGet = async (url) => {
    const response = await axios.get(url, { timeout: 20_000 });
    return response.data;
};

/**
 * 百度百科的 GET（移动端端点 + 移动端 UA，避免触发安全验证）。
 *
 * 用标准 fetch 而非 axios：实测 axios 的 Node adapter 请求百度百科会被
 * ECONNRESET，同环境下原生 fetch 正常返回 200。
 */
const baikeGet: BaikeGet = async (url, headers) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
        const response = await fetch(url, {
            headers,
            signal: controller.signal,
        });
        return await response.text();
    } finally {
        clearTimeout(timer);
    }
};

/**
 * 维基百科的 GET。
 *
 * 代理说明：Electron 渲染进程的 axios 不会自动读取环境变量代理，
 * 必须显式传 proxy。代理地址按优先级取：
 *   1. 配置项 wikipedia.proxyUrl（用户手填）
 *   2. 应用全局代理状态（设置页开启代理后由主进程提供）
 *   3. 不走代理直连（维基可达时）
 */
const wikiGet: WikiGet = async (url, headers) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
        const response = await fetch(url, {
            headers,
            signal: controller.signal,
        });
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
};

/**
 * 当前是否已有生效的代理。
 *
 * fetch 走 Chromium 网络栈，会自动使用 session 的代理设置
 * （由主进程 proxy-config 模块通过 session.setProxy 下发）。
 */
async function hasActiveProxy(): Promise<boolean> {
    try {
        const status = await appUtil.getProxyStatus();
        return Boolean(status?.enabled && status.proxyUrl);
    } catch {
        return false;
    }
}

/**
 * 请求失败后自动检测并应用本机代理。
 *
 * 用户开了代理软件（Veee / Clash 等）却没在设置页填端口时，
 * 这里可以自动发现并下发到 Chromium session，随后重试即可走通。
 * 手动配置的代理不会被覆盖。
 *
 * @returns 是否成功启用了代理
 */
async function autoDetectProxy(): Promise<boolean> {
    try {
        const result = await appUtil.autoDetectProxy();
        return Boolean(result?.enabled && result.proxyUrl);
    } catch {
        return false;
    }
}

/**
 * 带「失败后自动走代理重试」的候选名尝试。
 *
 * 流程：
 *   1. 先用当前网络（直连或已配置的代理）依次尝试候选名；
 *   2. 全部失败且当前无生效代理时，自动检测本机代理并应用；
 *   3. 应用成功则重新尝试一次。
 *
 * 这样既保证「用户开了代理软件就能用」，又不会在每次请求时都做检测。
 */
async function fetchWithProxyFallback<T>(
    fetchOne: (name: string) => Promise<T | null>,
    candidates: string[],
): Promise<T | undefined> {
    const attempt = async () => {
        for (const candidate of candidates) {
            const hit = await safe(fetchOne(candidate));
            if (hit) {
                return hit;
            }
        }
        return undefined;
    };

    const first = await attempt();
    if (first) {
        return first;
    }

    // 已经配了代理还失败，说明是真的取不到，不再重复检测
    if (await hasActiveProxy()) {
        return undefined;
    }

    // 未配代理 → 自动检测本机代理软件，成功后重试一次
    if (!(await autoDetectProxy())) {
        return undefined;
    }
    return attempt();
}

/** 百度百科是否启用 */
function readBaikeEnabled(): boolean {
    return AppConfig.getConfig("baike.enabled") !== false;
}

/** 维基百科是否启用 */
function readWikipediaEnabled(): boolean {
    return AppConfig.getConfig("wikipedia.enabled") === true;
}

function readAdbKey(): string {
    return String(AppConfig.getConfig("theaudiodb.apiKey") ?? "").trim();
}

function readLastFmKey(): string {
    return String(AppConfig.getConfig("lastfm.apiKey") ?? "").trim();
}

/** 三源并发的通用包装：各自失败都吞掉并返回 undefined */
async function safe<T>(promise: Promise<T | null>): Promise<T | undefined> {
    try {
        return (await promise) ?? undefined;
    } catch {
        return undefined;
    }
}

/**
 * 构建歌曲档案。
 * @param input 至少要给 recordingMbid 或（title + artist）
 */
export async function buildSongProfile(input: {
    recordingMbid?: string;
    title?: string;
    artist?: string;
    /** 强制刷新：跳过读缓存（取数后仍写回缓存） */
    force?: boolean;
}): Promise<ISongProfile> {
    const recordingMbid = String(input.recordingMbid ?? "").trim();
    const cacheKey = songCacheKey(input);
    if (!input.force) {
        const cached = await getCachedSongProfile(cacheKey);
        if (cached) {
            return cached;
        }
    }
    const adbKey = readAdbKey();
    const lfmKey = readLastFmKey();

    // 先走统一搜索键清洗：标题带「(Live版)」「--动态简谱」「歌名 - 歌手」时，
    // 原样拿去 iTunes 搜基本 0 条；清洗后再拆括号生成候选名。
    const cleanTitle =
        buildSearchKey({ title: input.title, artist: input.artist }).title ||
        input.title;
    const songNameCandidates = buildQueryNameCandidates(cleanTitle);

    /** 按候选名依次尝试，命中即停 */
    const tryByCandidates = async <T>(
        fetchOne: (name: string) => Promise<T | null>,
    ): Promise<T | undefined> => {
        for (const candidate of songNameCandidates) {
            const hit = await safe(fetchOne(candidate));
            if (hit) {
                return hit;
            }
        }
        return undefined;
    };

    // iTunes 曲目搜索：中文歌曲的兜底（实测 MB / ADB 对中文曲目覆盖差）
    // 同时带上歌手供相似度校验，避免模糊匹配采纳错歌。
    const itunesTask = cleanTitle
        ? tryByCandidates<IItunesTrackRaw>((candidate) =>
            searchTrack(itunesGet, candidate, { artist: input.artist }),
        )
        : Promise.resolve(undefined);

    const [mb, adb, lfm, itunes] = await Promise.all([
        recordingMbid
            ? safe<IMbRecordingRaw>(getRecordingByMbid(mbGet as MbGet, recordingMbid))
            : Promise.resolve(undefined),
        recordingMbid && adbKey
            ? safe<ITheAudioDbTrackRaw>(
                lookupTrackByMbid(adbGet, adbKey, recordingMbid),
            )
            : Promise.resolve(undefined),
        lfmKey
            ? safe<ILastFmTrackRaw>(
                getTrackInfo(lfmGet, lfmKey, {
                    mbid: recordingMbid || undefined,
                    artist: input.artist,
                    track: cleanTitle || input.title,
                }),
            )
            : Promise.resolve(undefined),
        itunesTask,
    ]);

    const merged = mergeSongProfile({
        mb,
        theaudiodb: adb,
        lastfm: lfm,
        itunes,
    });
    await putCachedSongProfile(cacheKey, merged);
    return merged;
}

/**
 * 构建歌手档案。
 * @param input 至少要给 artistMbid 或 artistName
 */
export async function buildArtistProfile(input: {
    artistMbid?: string;
    artistName?: string;
    /** 是否额外拉取 artist.getsimilar（会多一次 Last.fm 请求） */
    includeSimilar?: boolean;
    /** 强制刷新：跳过读缓存（取数后仍写回缓存） */
    force?: boolean;
}): Promise<IArtistProfile> {
    const artistMbid = String(input.artistMbid ?? "").trim();
    const artistName = String(input.artistName ?? "").trim();
    const cacheKey = artistCacheKey({
        artistMbid,
        artistName,
        includeSimilar: input.includeSimilar,
    });
    if (!input.force) {
        // 传入查询名，读缓存时校验「缓存里的歌手名」与查询名是否对得上
        // （拦下修复前落盘的 iTunes 模糊匹配错配记录）
        const cached = await getCachedArtistProfile(cacheKey, artistName);
        if (cached) {
            return cached;
        }
    }
    const adbKey = readAdbKey();
    const lfmKey = readLastFmKey();

    /**
     * 走线（歌手）：
     * - MusicBrainz：有 MBID 才查（按 MBID 精确）
     * - TheAudioDB：有 MBID 用 artist-mb.php，否则按候选名 search.php?s=
     * - Last.fm：有 key 才查
     * - iTunes：免费无 key，按候选名查（中文歌手的最后兜底）
     *
     * 候选名来自 query-name.pure.ts：把「伊莲（Hélène Rollès）」拆成
     * 全名 / 括号内正名 / 括号外中文名 / 去重音拉丁名，依次尝试、命中即停。
     */
    // 与 buildSongProfile 同口径：按名检索前先过统一搜索键清洗，
    // 清掉 UP 主名 / 占位值 / 翻唱说明等噪声，避免 iTunes、百科拿噪声名模糊错配。
    // 缓存键与缓存防错配校验仍用原始 artistName，不因清洗升级误放行旧错配记录。
    const queryArtist = buildSearchKey({ title: "", artist: artistName }).artist;
    const nameCandidates = queryArtist
        ? buildQueryNameCandidates(queryArtist)
        : [];
    // 百科条目名不带括号，用拆分后的干净名优先，避免浪费请求
    const cleanNameCandidates = queryArtist
        ? buildQueryNameCandidates(queryArtist, "clean")
        : [];

    /** 按候选名依次尝试某个取数函数，命中即停 */
    const tryByCandidates = async <T>(
        fetchOne: (name: string) => Promise<T | null>,
        candidates: string[] = nameCandidates,
    ): Promise<T | undefined> => {
        for (const candidate of candidates) {
            const hit = await safe(fetchOne(candidate));
            if (hit) {
                return hit;
            }
        }
        return undefined;
    };

    const adbTask = !adbKey
        ? Promise.resolve(undefined)
        : artistMbid
            ? safe<ITheAudioDbArtistRaw>(
                lookupArtistByMbid(adbGet, adbKey, artistMbid),
            )
            : tryByCandidates<ITheAudioDbArtistRaw>((candidate) =>
                lookupArtistByName(adbGet, adbKey, candidate),
            );

    const itunesTask = queryArtist
        ? tryByCandidates<IItunesArtistRaw>((candidate) =>
            searchArtist(itunesGet, candidate),
        )
        : Promise.resolve(undefined);

    // 百度百科：中文传记主源（默认开启，可在设置页关闭）。
    // 直连不通时也能靠自动代理回退走通（用户开了代理软件即可）。
    const baikeTask =
        queryArtist && readBaikeEnabled()
            ? fetchWithProxyFallback<IEncyclopediaRaw>(
                (candidate) => lookupArtistByBaike(baikeGet, candidate),
                cleanNameCandidates,
            )
            : Promise.resolve(undefined);

    // 维基百科：内容最佳，但需网络可达（默认关闭，用户可在设置页开启）。
    // 维基条目名通常也是干净名（实测「周杰伦」重定向到「周杰倫」）
    const wikiTask =
        queryArtist && readWikipediaEnabled()
            ? fetchWithProxyFallback<IEncyclopediaRaw>(
                async (candidate) => lookupWikiSummary(wikiGet, candidate, "zh"),
                cleanNameCandidates,
            )
            : Promise.resolve(undefined);

    const [mb, adb, lfm, itunes, baike, wiki] = await Promise.all([
        artistMbid
            ? safe<IMbArtistRaw>(getArtistByMbid(mbGet as MbGet, artistMbid))
            : Promise.resolve(undefined),
        adbTask,
        lfmKey
            ? safe<ILastFmArtistRaw>(
                getArtistInfo(lfmGet, lfmKey, {
                    mbid: artistMbid || undefined,
                    artist: queryArtist || undefined,
                }),
            )
            : Promise.resolve(undefined),
        itunesTask,
        baikeTask,
        wikiTask,
    ]);

    // 若 getinfo 未带相似艺人，且要求补全，再单独取一次
    let merged = mergeArtistProfile({
        mb,
        theaudiodb: adb,
        lastfm: lfm,
        itunes,
        baike,
        wikipedia: wiki,
    });
    if (
        input.includeSimilar &&
        lfmKey &&
        merged.similar.length === 0 &&
        (artistMbid || queryArtist)
    ) {
        const similar = await safe(
            getSimilarArtists(lfmGet, lfmKey, {
                mbid: artistMbid || undefined,
                artist: queryArtist || undefined,
            }),
        );
        if (similar?.length) {
            merged = mergeArtistProfile({
                mb,
                theaudiodb: adb,
                lastfm: {
                    ...(lfm ?? {}),
                    similar: { artist: similar },
                },
            });
        }
    }
    await putCachedArtistProfile(cacheKey, merged);
    return merged;
}

export {
    mergeArtistProfile,
    mergeSongProfile,
    cleanWikiText,
    earliestDate,
    yearFromDate,
    parseYear,
    parseCount,
} from "./profile-merge.pure.ts";
export type {
    IArtistProfile,
    ISongProfile,
    ITextField,
    INumberField,
    FieldSource,
} from "./profile-merge.pure.ts";
export {
    lookupArtistByMbid,
    lookupArtistByName,
    lookupTrackByMbid,
    buildAdbUrl,
    THEAUDIODB_V1_BASE,
} from "./theaudiodb.ts";
export {
    getArtistInfo,
    getTrackInfo,
    getSimilarArtists,
    buildLastFmParams,
} from "./lastfm.ts";
export { getArtistByMbid, getRecordingByMbid, extractWriters } from "./musicbrainz.ts";
export {
    clearProfileCache,
    getCachedArtistProfile,
    getCachedSongProfile,
    pruneExpiredProfiles,
} from "./profile-cache.ts";
export {
    PROFILE_TTL_MS,
    artistCacheKey,
    songCacheKey,
} from "./profile-cache.pure.ts";
