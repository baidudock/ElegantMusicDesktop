/**
 * 服务端与前端共用的「线上格式」。
 *
 * 应用内部用 Symbol 键标记一些辅助字段：
 * - `sortIndexSymbol`：歌单内歌曲的排序
 * - `timeStampSymbol`：加入歌单的时间
 * - `musicRefSymbol`：歌曲被多少个歌单引用
 *
 * 但 **JSON 传不了 Symbol**（IndexedDB 的结构化克隆同样会丢掉 Symbol 键），
 * 所以接口上一律用普通字符串键 `$sortIndex` / `$timeStamp` / `$ref`，
 * 在这里统一转换，避免两边各写一份。
 */

import {
    musicRefSymbol,
    sortIndexSymbol,
    timeStampSymbol,
} from "@/common/constant";

export const sortIndexKey = "$sortIndex";
export const timeStampKey = "$timeStamp";
export const refCountKey = "$ref";

/** 线上的一条歌曲引用（歌单里只存 platform + id） */
export interface IWireMusicRef {
    platform: string;
    id: string;
    $sortIndex?: number;
    $timeStamp?: number;
}

/** 线上的一首歌 */
export interface IWireMusic extends IMusic.IMusicItem {
    /** 被歌单引用的次数，只有服务端用 */
    $ref?: number;
}

/** 线上的一个歌单 */
export interface IWireSheet {
    id: string;
    title: string;
    artist?: string;
    platform: string;
    artwork?: string;
    createAt?: number;
    $sortIndex?: number;
    musicList?: IWireMusicRef[];
}

/** 导入/导出用的完整快照 */
export interface ILibrarySnapshot {
    sheets: IWireSheet[];
    musicStore: IWireMusic[];
    musicMeta: IMusic.IMusicMetaItem[];
    musicMv: IMusic.IMusicMvItem[];
    musicDuration: IMusic.IMusicDurationItem[];
    musicSourceMap: IMusic.IMusicSourceMapItem[];
    starredMusicSheets: IMedia.IMediaBase[];
}

/*#region 引用 ----------------------------------------------*/

export function toWireRef(ref: IMedia.IMediaBase): IWireMusicRef {
    const source = ref as any;
    return {
        platform: ref.platform,
        id: ref.id,
        $sortIndex: source[sortIndexSymbol],
        $timeStamp: source[timeStampSymbol],
    };
}

export function fromWireRef(wire: IWireMusicRef): IMedia.IMediaBase {
    return {
        platform: wire.platform,
        id: wire.id,
        [sortIndexSymbol]: wire.$sortIndex ?? 0,
        [timeStampSymbol]: wire.$timeStamp ?? 0,
    } as IMedia.IMediaBase;
}

/*#endregion*/

/*#region 歌曲 ----------------------------------------------*/

export function toWireMusic(item: IMusic.IMusicItem): IWireMusic {
    const source = item as any;
    const wire: IWireMusic = { ...item };
    // 引用计数必须是有限数字：桌面版用 `mi[musicRefSymbol] += 1` 累加，
    // 数据里混进字符串就会算出 NaN，而 NaN 序列化成 JSON 是 null。
    // 服务端会重算引用计数，这里只保证**线上格式干净**。
    const refCount = source[musicRefSymbol];
    if (typeof refCount === "number" && Number.isFinite(refCount)) {
        wire[refCountKey] = refCount;
    }
    return wire;
}

export function fromWireMusic(wire: IWireMusic): IMusic.IMusicItem {
    const item: any = { ...wire };
    if (typeof item[refCountKey] === "number") {
        item[musicRefSymbol] = item[refCountKey];
    }
    delete item[refCountKey];
    return item as IMusic.IMusicItem;
}

/*#endregion*/

/*#region 歌单 ----------------------------------------------*/

export function toWireSheet(sheet: IMusic.IMusicSheetItem): IWireSheet {
    const source = sheet as any;
    return {
        id: sheet.id,
        title: sheet.title,
        artist: sheet.artist,
        platform: sheet.platform,
        artwork: sheet.artwork,
        createAt: sheet.createAt,
        $sortIndex:
            typeof source[sortIndexSymbol] === "number"
                ? source[sortIndexSymbol]
                : source[sortIndexKey],
        musicList: (sheet.musicList ?? []).map(toWireRef),
    };
}

export function fromWireSheet(wire: IWireSheet): IMusic.IDBMusicSheetItem {
    const sheet: any = {
        id: wire.id,
        title: wire.title,
        artist: wire.artist,
        platform: wire.platform,
        artwork: wire.artwork,
        createAt: wire.createAt,
        [sortIndexSymbol]: wire.$sortIndex ?? 0,
        musicList: (wire.musicList ?? []).map(fromWireRef),
    };
    return sheet as IMusic.IDBMusicSheetItem;
}

/*#endregion*/

/*#region 快照 ----------------------------------------------*/

/** 把内部结构转成可传输的快照 */
export function toSnapshot(input: {
    sheets: IMusic.IMusicSheetItem[];
    musicStore: IMusic.IMusicItem[];
    musicMeta: IMusic.IMusicMetaItem[];
    musicMv: IMusic.IMusicMvItem[];
    musicDuration: IMusic.IMusicDurationItem[];
    musicSourceMap: IMusic.IMusicSourceMapItem[];
    starredMusicSheets: IMedia.IMediaBase[];
}): ILibrarySnapshot {
    return {
        sheets: input.sheets.map(toWireSheet),
        musicStore: input.musicStore.map(toWireMusic),
        musicMeta: input.musicMeta,
        musicMv: input.musicMv,
        musicDuration: input.musicDuration,
        musicSourceMap: input.musicSourceMap,
        starredMusicSheets: input.starredMusicSheets,
    };
}

/**
 * 补上默认歌单的标题。
 *
 * 老 Dexie 数据里的默认歌单**没有标题**：
 * 默认歌单的标题是 i18n 翻译出来的，而存盘发生在 i18n 初始化之前，
 * 那时 `i18n.t()` 返回 undefined，序列化后这个字段就没了。
 * 迁移到服务端时补上，免得服务端存着一个空标题的歌单。
 */
export function fillDefaultSheetTitle(
    snapshot: ILibrarySnapshot,
    defaultSheetId: string,
    title: string,
): ILibrarySnapshot {
    for (const sheet of snapshot.sheets ?? []) {
        if (sheet.id === defaultSheetId && !sheet.title) {
            sheet.title = title;
        }
    }
    return snapshot;
}

/** 把快照转回内部结构 */
export function fromSnapshot(snapshot: ILibrarySnapshot): {
    sheets: IMusic.IDBMusicSheetItem[];
    musicStore: IMusic.IMusicItem[];
    musicMeta: IMusic.IMusicMetaItem[];
    musicMv: IMusic.IMusicMvItem[];
    musicDuration: IMusic.IMusicDurationItem[];
    musicSourceMap: IMusic.IMusicSourceMapItem[];
    starredMusicSheets: IMedia.IMediaBase[];
} {
    return {
        sheets: (snapshot?.sheets ?? []).map(fromWireSheet),
        musicStore: (snapshot?.musicStore ?? []).map(fromWireMusic),
        musicMeta: snapshot?.musicMeta ?? [],
        musicMv: snapshot?.musicMv ?? [],
        musicDuration: snapshot?.musicDuration ?? [],
        musicSourceMap: snapshot?.musicSourceMap ?? [],
        starredMusicSheets: snapshot?.starredMusicSheets ?? [],
    };
}
