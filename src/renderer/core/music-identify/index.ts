/**
 * 本地歌曲 → MusicBrainz 身份识别（装配层）。
 *
 * 纯决策在 identity.pure.ts（分级短路、择优、缓存键），
 * 网络客户端在 musicbrainz.ts / acoustid.ts；
 * 这里只负责把「配置 / 指纹 / HTTP / Dexie 缓存 / 纯决策」串成一次调用。
 *
 * 对外主入口：identifyLocalTrack(filePath, tags?)。
 * 设计原则：任何一级失败都自然降级，绝不抛错打断调用方 ——
 * 最终至少返回 L4（仅本地标签，degraded=true）。
 */

import axios from "axios";
import AppConfig from "@shared/app-config/renderer";
import { fingerprintUtil, statFileUtil } from "@shared/utils/renderer";

import {
    identityCacheKey,
    pickIsrc,
    resolveIdentity,
    type ICachedIdentity,
    type IIdentityResolution,
    type ILocalTrackTags,
} from "./identity.pure.ts";
import { lookupAcoustId, type IFingerprint } from "./acoustid.ts";
import { searchByIsrc, searchRecordings } from "./musicbrainz.ts";
import { getIdentity, putIdentity } from "./identity-store.ts";
import { withMbRetry } from "./mb-retry.ts";

/** MusicBrainz 要求的有意义 User-Agent（官方文档要求） */
const USER_AGENT =
    "MusicFreeDesktop/1.0 (+https://github.com/baidudock/ElegantMusicFreeDesktop; identity-match)";

/**
 * MusicBrainz 串行限流：官方要求每个客户端每秒最多 1 次调用。
 * 用一个全局 Promise 链 + 最小间隔，避免并发打爆被封 IP。
 */
const MB_MIN_INTERVAL_MS = 1100;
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
                headers: { "User-Agent": USER_AGENT },
                timeout: 20_000,
            });
            return response.data;
        });
    const result = mbChain.then(task, task);
    // 无论成功失败都继续链（不让一次失败卡死后序请求）
    mbChain = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

/** AcoustID 查询的 POST 适配器 */
async function acoustidPost(
    url: string,
    form: Record<string, string>,
    headers: Record<string, string>,
): Promise<unknown> {
    const body = new URLSearchParams();
    Object.entries(form).forEach(([key, value]) => body.append(key, value));
    const response = await axios.post(url, body.toString(), {
        headers: {
            ...headers,
            "Content-Type": "application/x-www-form-urlencoded",
        },
        timeout: 20_000,
    });
    return response.data;
}

/** 指纹适配器：走主进程 fpcalc（preload 暴露的 fingerprintUtil） */
async function fingerprint(filePath: string): Promise<IFingerprint> {
    const result = await fingerprintUtil(filePath);
    if (!result) {
        throw new Error("fpcalc unavailable");
    }
    return result;
}

export interface IIdentifyOptions {
    /**
     * 是否允许发起文本搜索（L3）。默认 true；
     * 设置页可关闭以避免额外的 MusicBrainz 请求。
     */
    allowTextSearch?: boolean;
    /** 跳过缓存强制重新识别 */
    force?: boolean;
}

/**
 * 识别一首本地歌曲的 MusicBrainz 身份。
 *
 * @param filePath 本地音频文件路径
 * @param tags     已解析的本地标签（title/artist/album/isrc）；缺省时尝试从文件读
 */
export async function identifyLocalTrack(
    filePath: string,
    tags?: ILocalTrackTags,
    options?: IIdentifyOptions,
): Promise<IIdentityResolution> {
    const localTags = { ...(tags ?? {}) };

    let cacheKey = identityCacheKey(filePath, 0, 0);
    try {
        const stat = await statFileUtil(filePath);
        if (stat) {
            cacheKey = identityCacheKey(filePath, stat.size, stat.mtimeMs);
        }
    } catch {
        // 拿不到 stat 时退化为 path-only 键
    }

    // L0：读缓存
    if (cacheKey && !options?.force) {
        const cached = await getIdentity(cacheKey);
        if (cached?.recordingMbid) {
            const cachedIdentity: ICachedIdentity = {
                recordingMbid: cached.recordingMbid,
                artistMbid: cached.artistMbid,
                releaseGroupMbid: cached.releaseGroupMbid,
                method: cached.method,
                confidence: cached.confidence,
            };
            const resolution = resolveIdentity({
                tags: localTags,
                cached: cachedIdentity,
            });
            if (resolution.recordingMbid) {
                return resolution;
            }
        }
    }

    // 是否启用 AcoustID 指纹
    const acoustidEnabled =
        (AppConfig.getConfig("acoustid.enabled") ?? false) === true;
    const acoustidKey = String(
        AppConfig.getConfig("acoustid.clientKey") ?? "",
    ).trim();

    // L1：ISRC 直查（标签里带 ISRC 时才发起；先于指纹，省一次指纹开销）
    let isrcRecordings: any[] | undefined;
    const isrc = pickIsrc(localTags.isrc);
    if (isrc) {
        const found = await searchByIsrc(mbGet, isrc);
        if (found.length) {
            isrcRecordings = found;
        }
    }

    // 先做 AcoustID（L2，主力）；若关闭或失败则继续向下
    let acoustidResults: any[] | undefined;
    if (acoustidEnabled && acoustidKey) {
        try {
            const match = await lookupAcoustId(
                { fingerprint, post: acoustidPost },
                filePath,
                acoustidKey,
            );
            if (match) {
                acoustidResults = [
                    {
                        score: match.score,
                        recordings: [
                            {
                                id: match.recordingMbid,
                                title: match.title,
                                artists: match.artistMbid
                                    ? [
                                        {
                                            id: match.artistMbid,
                                            name: match.artist,
                                        },
                                    ]
                                    : undefined,
                                releasegroups: match.releaseGroupMbid
                                    ? [
                                        {
                                            id: match.releaseGroupMbid,
                                            title: undefined,
                                        },
                                    ]
                                    : undefined,
                            },
                        ],
                    },
                ];
            }
        } catch {
            // 指纹工具缺失/网络失败 → 跳过 L2，继续后续级别
        }
    }

    // L3：文本搜索（可选），仅在 ISRC 与 AcoustID 都未命中时
    let textCandidates: any[] | undefined;
    const allowText = options?.allowTextSearch !== false;
    if (!isrcRecordings && !acoustidResults && allowText) {
        const title = String(localTags.title ?? "").trim();
        const artist = String(localTags.artist ?? "").trim();
        if (title || artist) {
            textCandidates = await searchRecordings(mbGet, title, artist);
        }
    }

    // 汇总到纯模块做最终决策
    const resolution = resolveIdentity({
        tags: localTags,
        isrcRecordings,
        acoustidResults,
        textCandidates,
    });

    // 写回缓存（L2/L3 有 recordingMbid 时才写）
    if (cacheKey && resolution.recordingMbid) {
        await putIdentity({
            localKey: cacheKey,
            recordingMbid: resolution.recordingMbid,
            artistMbid: resolution.artistMbid,
            releaseGroupMbid: resolution.releaseGroupMbid,
            method: resolution.method,
            confidence: resolution.confidence,
            filePath,
        });
    }

    return resolution;
}

export {
    identityCacheKey,
    needsUserConfirmation,
    resolveIdentity,
} from "./identity.pure.ts";
export type { IIdentityResolution, ILocalTrackTags } from "./identity.pure.ts";
export { lookupAcoustId, AcoustIdError } from "./acoustid.ts";
export {
    searchByIsrc,
    searchRecordings,
    buildIsrcLookup,
    buildRecordingSearch,
    MUSICBRAINZ_WS_BASE,
} from "./musicbrainz.ts";
export { getIdentity, putIdentity, removeIdentity, clearIdentities } from "./identity-store.ts";
