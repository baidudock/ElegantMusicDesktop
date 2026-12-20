/**
 * song-store 的 Dexie 实现（桌面版）。
 *
 * 桌面版继续用浏览器的 IndexedDB —— 离线可用、不依赖服务端。
 * Web 版用 `song-store-http.ts`，由 webpack alias 切换。
 */

import musicSheetDB from "@renderer/core/db/music-sheet-db";

import type {
    ISongCollection,
    ISongMusicStore,
    ISongStore,
} from "./song-store-types";

function dexieCollection<T extends { platform: string; id: string }>(
    table: {
        toArray(): Promise<T[]>;
        put(item: T): Promise<unknown>;
        delete(key: [string, string]): Promise<void>;
        bulkDelete?(keys: [string, string][]): Promise<void>;
    },
): ISongCollection<T> {
    return {
        async getAll() {
            return await table.toArray();
        },
        async put(item: T) {
            await table.put(item);
        },
        async remove(platform: string, id: string) {
            await table.delete([platform, id]);
        },
        async removeMany(refs) {
            if (!refs?.length) {
                return;
            }
            const keys = refs.map((ref) => [ref.platform, ref.id]);
            if (typeof table.bulkDelete === "function") {
                await table.bulkDelete(keys as [string, string][]);
                return;
            }
            // 表不支持 bulkDelete 时逐条删
            for (const key of keys) {
                await table.delete(key as [string, string]);
            }
        },
    };
}

const musicStore: ISongMusicStore = {
    async get(platform: string, id: string) {
        return await musicSheetDB.musicStore.get([platform, id]);
    },
    async getMany(refs) {
        if (!refs.length) {
            return [];
        }
        const result = await musicSheetDB.musicStore.bulkGet(
            refs.map((it) => [it.platform, it.id]),
        );
        return result as (IMusic.IMusicItem | undefined)[];
    },
    async getAll() {
        return (await musicSheetDB.musicStore.toArray()) as IMusic.IMusicItem[];
    },
    async put(item: IMusic.IMusicItem) {
        // 表的类型要求带引用计数，实际存进去的条目可能没有（那个字段是 Symbol 键，不落盘）
        await musicSheetDB.musicStore.put(item as any);
    },
    async remove(platform: string, id: string) {
        await musicSheetDB.musicStore.delete([platform, id]);
    },
};

const songStore: ISongStore = {
    meta: dexieCollection<IMusic.IMusicMetaItem>(musicSheetDB.musicMeta),
    mv: dexieCollection<IMusic.IMusicMvItem>(musicSheetDB.musicMv),
    duration: dexieCollection<IMusic.IMusicDurationItem>(
        musicSheetDB.musicDuration,
    ),
    sourceMap: dexieCollection<IMusic.IMusicSourceMapItem>(
        musicSheetDB.musicSourceMap,
    ),
    music: musicStore,
};

export default songStore;
