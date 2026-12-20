/**
 * 歌单库的数据类型。
 *
 * 单独成文件、且只有类型 —— 这样纯逻辑模块可以 `import type` 引用它，
 * 而 `node:test` 加载时会被整个抹掉，不产生任何运行时依赖。
 */

import type { ILibrarySnapshot, IWireMusic, IWireSheet } from "@/common/library-format";

export interface ILibraryData {
    version: number;
    updatedAt: number;
    sheets: IWireSheet[];
    musicStore: IWireMusic[];
    musicMeta: IMusic.IMusicMetaItem[];
    musicMv: IMusic.IMusicMvItem[];
    musicDuration: IMusic.IMusicDurationItem[];
    musicSourceMap: IMusic.IMusicSourceMapItem[];
    starredMusicSheets: IMedia.IMediaBase[];
    /** 数据来源标记：desktop / web-migration / manual */
    source?: string;
}

export interface IImportResult {
    /** 新写入的歌单数 */
    sheetsAdded: number;
    /** 服务端已有、跳过的歌单数 */
    sheetsSkipped: number;
    /** 新写入的歌曲数 */
    musicAdded: number;
    /** 写入模式 */
    mode: "merge" | "overwrite";
}

export type { ILibrarySnapshot, IWireMusic, IWireSheet };
