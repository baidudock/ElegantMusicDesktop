/**
 * 歌单库的领域操作。
 *
 * 这里的函数都是**纯函数**：只改传进来的 `data`（草稿），不碰磁盘。
 * 落盘由 `LibraryStore.mutate()` 统一负责 —— 这样一次操作里的多个表改动
 * 要么全成、要么全不成，不会出现半截状态。
 *
 * 引用计数（`$ref`）统一用 `rebuildRefCounts()` 重算，而不是手工加减：
 * 手工加减一旦漏了某一条就会算错，而重算永远是自洽的。
 * 数据量小（单用户几千首歌），重算一次也就几毫秒。
 */

import {
    type IWireMusic,
    type IWireSheet,
    refCountKey,
    sortIndexKey,
    timeStampKey,
} from "@/common/library-format";

import {
    findMusic,
    findSheet,
    getMusicKey,
    getRefCount,
    rebuildRefCounts,
    removeSourceMaps as removeSourceMapsPure,
} from "./pure";
import type { ILibraryData } from "./types";

/*#region 工具 ----------------------------------------------*/

export { findSheet, findMusic, rebuildRefCounts };

/** 歌单里是否已经有这首歌 */
function hasRef(sheet: IWireSheet, platform: string, id: string): boolean {
    return (sheet.musicList ?? []).some(
        (it) => it.platform === platform && it.id === id,
    );
}

/*#endregion*/

/*#region 歌单 ----------------------------------------------*/

export function addSheet(
    data: ILibraryData,
    title: string,
    /** 指定 id：默认歌单要跨端稳定，不能每次都生成新的 */
    id?: string,
    /** 指定排序位：默认歌单要排在最前 */
    sortIndex?: number,
): IWireSheet {
    const maxSortIndex = data.sheets.reduce((max, it) => {
        const index = typeof it[sortIndexKey] === "number" ? it[sortIndexKey] : 0;
        return Math.max(max, index);
    }, -1);
    const sheet: IWireSheet = {
        id:
            id ??
            `sheet-${Date.now().toString(36)}-${Math.random()
                .toString(36)
                .slice(2, 8)}`,
        title,
        artist: "",
        platform: "本地",
        createAt: Date.now(),
        [sortIndexKey]:
            typeof sortIndex === "number" ? sortIndex : maxSortIndex + 1,
        musicList: [],
    };
    data.sheets.push(sheet);
    return sheet;
}

export function updateSheet(
    data: ILibraryData,
    sheetId: string,
    patch: Partial<IWireSheet>,
): void {
    const sheet = findSheet(data, sheetId);
    if (!sheet) {
        return;
    }
    if (typeof patch.title === "string") {
        sheet.title = patch.title;
    }
    if (typeof patch.artist === "string") {
        sheet.artist = patch.artist;
    }
    if (typeof patch.artwork === "string") {
        sheet.artwork = patch.artwork;
    }
    if (Array.isArray(patch.musicList)) {
        // 整份替换（调整顺序、清空都走这里）
        sheet.musicList = patch.musicList.map((ref) => ({ ...ref }));
        rebuildRefCounts(data);
    }
}

export function removeSheet(data: ILibraryData, sheetId: string): void {
    const index = data.sheets.findIndex((it) => it.id === sheetId);
    if (index === -1) {
        return;
    }
    data.sheets.splice(index, 1);
    // 没人引用的歌会被重算时清掉
    rebuildRefCounts(data);
}

export function clearSheet(data: ILibraryData, sheetId: string): void {
    const sheet = findSheet(data, sheetId);
    if (!sheet) {
        return;
    }
    sheet.musicList = [];
    rebuildRefCounts(data);
}

/*#endregion*/

/*#region 歌曲 ----------------------------------------------*/

export function addMusicToSheet(
    data: ILibraryData,
    sheetId: string,
    musicItems: IMusic.IMusicItem[],
): void {
    const sheet = findSheet(data, sheetId);
    if (!sheet) {
        return;
    }
    const timeStamp = Date.now();
    const list = sheet.musicList ?? (sheet.musicList = []);
    for (const item of musicItems) {
        if (!item?.id || !item?.platform) {
            continue;
        }
        if (!hasRef(sheet, item.platform, item.id)) {
            list.push({
                platform: item.platform,
                id: item.id,
                [sortIndexKey]: list.length,
                [timeStampKey]: timeStamp,
            });
        }
        // 歌进库（详情以第一次拿到的为准）
        const existing = findMusic(data, item.platform, item.id);
        if (!existing) {
            data.musicStore.push({
                ...(item as any),
                [refCountKey]: 0,
            });
        } else {
            // 补齐可能缺失的字段（比如插件后来给了专辑封面）
            for (const key of ["title", "artist", "album", "artwork", "duration"]) {
                if (existing[key] === undefined && item[key] !== undefined) {
                    (existing as any)[key] = item[key];
                }
            }
        }
    }
    sheet.artwork =
        musicItems[musicItems.length - 1]?.artwork ?? sheet.artwork ?? "";
    rebuildRefCounts(data);
}

export function removeMusicFromSheet(
    data: ILibraryData,
    sheetId: string,
    refs: { platform: string; id: string }[],
): void {
    const sheet = findSheet(data, sheetId);
    if (!sheet) {
        return;
    }
    sheet.musicList = (sheet.musicList ?? []).filter(
        (ref) =>
            !refs.some(
                (it) => it.platform === ref.platform && it.id === ref.id,
            ),
    );
    rebuildRefCounts(data);
}

/** 用新条目替换歌单里的旧条目，保持原来的位置 */
export function replaceMusicInSheet(
    data: ILibraryData,
    sheetId: string,
    oldRef: { platform: string; id: string },
    newItem: IMusic.IMusicItem,
): boolean {
    const sheet = findSheet(data, sheetId);
    if (!sheet) {
        return false;
    }
    const list = sheet.musicList ?? [];
    const index = list.findIndex(
        (it) => it.platform === oldRef.platform && it.id === oldRef.id,
    );
    if (index === -1) {
        return false;
    }
    const origin = list[index];

    // 新条目进库
    const existing = findMusic(data, newItem.platform, newItem.id);
    if (!existing) {
        data.musicStore.push({
            ...(newItem as any),
            [refCountKey]: 0,
        });
    }

    list[index] = {
        platform: newItem.platform,
        id: newItem.id,
        [sortIndexKey]: origin[sortIndexKey] ?? index,
        [timeStampKey]: origin[timeStampKey] ?? Date.now(),
    };

    rebuildRefCounts(data);
    return true;
}

/** 取歌单里的歌曲详情 */
export function getSheetDetail(
    data: ILibraryData,
    sheetId: string,
): { sheet: IWireSheet; musicList: IWireMusic[] } | null {
    const sheet = findSheet(data, sheetId);
    if (!sheet) {
        return null;
    }
    const musicList: IWireMusic[] = [];
    for (const ref of sheet.musicList ?? []) {
        const music = findMusic(data, ref.platform, ref.id);
        if (music) {
            musicList.push(music);
        }
    }
    return { sheet, musicList };
}

/** 写入单曲详情（不改引用计数） */
export function putMusic(data: ILibraryData, item: IMusic.IMusicItem): void {
    const existing = findMusic(data, item.platform, item.id);
    if (!existing) {
        data.musicStore.push({
            ...(item as any),
            [refCountKey]: 0,
        });
        return;
    }
    for (const key of Object.keys(item)) {
        (existing as any)[key] = (item as any)[key];
    }
}

/**
 * 从本地歌曲库里移除一条条目。
 *
 * 与 {@link removeMusicFromSheet}（从某张歌单里移除）不同 ——
 * 这里删的是**库里的条目本身**，用于换源映射链末端失效的场景
 * （目标条目已不在库里，映射不该再指向它）。
 *
 * @returns 是否真的删掉了
 */
export function removeMusic(
    data: ILibraryData,
    platform: string,
    id: string,
): boolean {
    const before = data.musicStore.length;
    data.musicStore = data.musicStore.filter(
        (it) => !(it.platform === platform && it.id === id),
    );
    return data.musicStore.length !== before;
}

/*#endregion*/

/*#region 附属表 --------------------------------------------*/

export function putMeta(data: ILibraryData, item: IMusic.IMusicMetaItem): void {
    const index = data.musicMeta.findIndex(
        (it) => it.platform === item.platform && it.id === item.id,
    );
    if (index === -1) {
        data.musicMeta.push({ ...item });
    } else {
        data.musicMeta[index] = { ...item };
    }
}

export function removeMeta(
    data: ILibraryData,
    platform: string,
    id: string,
): void {
    data.musicMeta = data.musicMeta.filter(
        (it) => !(it.platform === platform && it.id === id),
    );
}

export function putMv(data: ILibraryData, item: IMusic.IMusicMvItem): void {
    const index = data.musicMv.findIndex(
        (it) => it.platform === item.platform && it.id === item.id,
    );
    if (index === -1) {
        data.musicMv.push({ ...item });
    } else {
        data.musicMv[index] = { ...item };
    }
}

export function removeMv(data: ILibraryData, platform: string, id: string): void {
    data.musicMv = data.musicMv.filter(
        (it) => !(it.platform === platform && it.id === id),
    );
}

export function putDuration(
    data: ILibraryData,
    item: IMusic.IMusicDurationItem,
): void {
    const index = data.musicDuration.findIndex(
        (it) => it.platform === item.platform && it.id === item.id,
    );
    if (index === -1) {
        data.musicDuration.push({ ...item });
    } else {
        data.musicDuration[index] = { ...item };
    }
}

export function removeDuration(
    data: ILibraryData,
    platform: string,
    id: string,
): void {
    data.musicDuration = data.musicDuration.filter(
        (it) => !(it.platform === platform && it.id === id),
    );
}

/**
 * 记下换源映射：失效的条目 → 换上去的可用条目。
 *
 * 主键是失效条目的 (platform, id)，重复写覆盖。
 */
export function putSourceMap(
    data: ILibraryData,
    item: IMusic.IMusicSourceMapItem,
): void {
    const index = data.musicSourceMap.findIndex(
        (it) => it.platform === item.platform && it.id === item.id,
    );
    if (index === -1) {
        data.musicSourceMap.push({ ...item });
    } else {
        data.musicSourceMap[index] = { ...item };
    }
}

export function removeSourceMap(
    data: ILibraryData,
    platform: string,
    id: string,
): void {
    data.musicSourceMap = data.musicSourceMap.filter(
        (it) => !(it.platform === platform && it.id === id),
    );
}

/**
 * 批量删除换源映射。
 *
 * 过期清理一次要删几十条 —— 逐条发 HTTP 往返太慢，
 * 所以提供批量接口。
 *
 * @param refs 要删的条目引用
 * @returns 实际删掉了多少条
 */
export function removeSourceMaps(
    data: ILibraryData,
    refs: Array<{ platform: string; id: string }>,
): number {
    return removeSourceMapsPure(data, refs);
}

export function setStarred(
    data: ILibraryData,
    sheets: IMedia.IMediaBase[],
): void {
    data.starredMusicSheets = sheets.map((it) => ({ ...it }));
}

/*#endregion*/

/*#region 导入 ----------------------------------------------*/

// 导入合并的逻辑在 pure.ts（可被 node:test 直接加载），这里转出去给路由用
export { importSnapshot } from "./pure";
export type { IImportResult } from "./types";

/*#endregion*/

export { getMusicKey, getRefCount };
