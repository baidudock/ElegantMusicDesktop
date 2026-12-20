/**
 * 档案缓存读写（桌面端 Dexie 的 musicProfile 表，30 天 TTL）。
 *
 * 与 identity-store 同样的容错约定：表不可用（Web 版 / 数据库异常）时
 * 读返回 null、写静默跳过，绝不打断档案展示主流程。
 */

import musicSheetDB from "@renderer/core/db/music-sheet-db";

import { PROFILE_TTL_MS, hasProfileContent, isFresh, isCachedArtistProfileValid } from "./profile-cache.pure.ts";
import type { IArtistProfile, ISongProfile } from "./profile-merge.pure.ts";

export async function getCachedSongProfile(
    cacheKey: string,
): Promise<ISongProfile | null> {
    try {
        const record = await musicSheetDB.musicProfile.get(cacheKey);
        if (!record || record.kind !== "song") {
            return null;
        }
        if (!isFresh(record.at, Date.now())) {
            await musicSheetDB.musicProfile.delete(cacheKey).catch(() => undefined);
            return null;
        }
        return record.profile as ISongProfile;
    } catch {
        return null;
    }
}

/**
 * 读歌手档案缓存。
 *
 * @param queryName 查询时用的歌手名 —— 用于校验缓存里的 `profile.name`
 *   是否与查询名匹配（见 {@link isCachedArtistProfileValid}）。
 *   修复 iTunes 模糊匹配错配时，旧的错配记录已落盘，必须靠这道校验拦下，
 *   否则 30 天 TTL 内每次都会命中那条「蚂蚁同学们」。
 */
export async function getCachedArtistProfile(
    cacheKey: string,
    queryName?: string,
): Promise<IArtistProfile | null> {
    try {
        const record = await musicSheetDB.musicProfile.get(cacheKey);
        if (!record || record.kind !== "artist") {
            return null;
        }
        if (!isFresh(record.at, Date.now())) {
            await musicSheetDB.musicProfile.delete(cacheKey).catch(() => undefined);
            return null;
        }
        const profile = record.profile as IArtistProfile;
        // 缓存里的歌手名与查询名对不上 → 这是一条错配记录，直接作废
        if (!isCachedArtistProfileValid(profile, queryName)) {
            await musicSheetDB.musicProfile.delete(cacheKey).catch(() => undefined);
            return null;
        }
        return profile;
    } catch {
        return null;
    }
}

/** 三源全失败产出的空壳不写缓存，避免长期挡住重试 */
export async function putCachedSongProfile(
    cacheKey: string,
    profile: ISongProfile,
): Promise<void> {
    if (!hasProfileContent(profile, "song")) {
        return;
    }
    try {
        await musicSheetDB.musicProfile.put({
            cacheKey,
            kind: "song",
            at: Date.now(),
            profile,
        });
    } catch {
        // 写缓存失败不影响主流程
    }
}

/** 三源全失败产出的空壳不写缓存，避免长期挡住重试 */
export async function putCachedArtistProfile(
    cacheKey: string,
    profile: IArtistProfile,
): Promise<void> {
    if (!hasProfileContent(profile, "artist")) {
        return;
    }
    try {
        await musicSheetDB.musicProfile.put({
            cacheKey,
            kind: "artist",
            at: Date.now(),
            profile,
        });
    } catch {
        // 写缓存失败不影响主流程
    }
}

/** 清空全部档案缓存（设置页可选接入） */
export async function clearProfileCache(): Promise<void> {
    try {
        await musicSheetDB.musicProfile.clear();
    } catch {
        // ignore
    }
}

/** 批量清除过期记录；返回清除条数 */
export async function pruneExpiredProfiles(now = Date.now()): Promise<number> {
    try {
        return await musicSheetDB.musicProfile
            .where("at")
            .below(now - PROFILE_TTL_MS)
            .delete();
    } catch {
        return 0;
    }
}
