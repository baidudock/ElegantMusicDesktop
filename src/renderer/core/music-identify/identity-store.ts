/**
 * 身份缓存读写（桌面端 Dexie 的 musicIdentity 表）。
 *
 * 与 songStore 的集合不同，musicIdentity 以字符串 localKey 为主键，
 * 且仅用于本地曲库，因此单独封装，不污染 ISongStore（Web 版没有这张表）。
 */

import musicSheetDB from "@renderer/core/db/music-sheet-db";

export type IIdentityRecord = IMusic.IMusicIdentityItem;

/** 读一条缓存；表不可用（如 Web 版 / 数据库异常）时返回 null */
export async function getIdentity(
    localKey: string,
): Promise<IIdentityRecord | null> {
    try {
        const item = await musicSheetDB.musicIdentity.get(localKey);
        return item ?? null;
    } catch {
        return null;
    }
}

/** 写一条缓存（覆盖旧值） */
export async function putIdentity(record: IIdentityRecord): Promise<void> {
    try {
        await musicSheetDB.musicIdentity.put({ ...record, at: Date.now() });
    } catch {
        // 写缓存失败不影响主流程
    }
}

/** 删除一条缓存（重新识别前调用） */
export async function removeIdentity(localKey: string): Promise<void> {
    try {
        await musicSheetDB.musicIdentity.delete(localKey);
    } catch {
        // ignore
    }
}

/** 清空全部身份缓存（设置页「清除识别缓存」用） */
export async function clearIdentities(): Promise<void> {
    try {
        await musicSheetDB.musicIdentity.clear();
    } catch {
        // ignore
    }
}
