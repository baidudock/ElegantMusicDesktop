/**
 * 这里不应该写任何和UI有关的逻辑，只是简单的数据库操作
 *
 * 除了frontend文件夹外，其他任何地方不应该直接调用此处定义的函数
 */

import { localPluginName, musicRefSymbol, sortIndexSymbol, timeStampSymbol } from "@/common/constant";
import { nanoid } from "nanoid";
import musicSheetDB from "../../db/music-sheet-db";
import { produce } from "immer";
import { applyMusicMetaToList } from "@/renderer/core/music-meta";
import defaultSheet from "../common/default-sheet";
import { getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import { type ILibrarySnapshot, toSnapshot } from "@/common/library-format";
import { getUserPreferenceIDB, setUserPreferenceIDB } from "@/renderer/utils/user-perference";

/******************** 内存缓存 ***********************/
// 默认歌单，快速判定是否在列表中
const favoriteMusicListIds = new Set<string>();
// 全部的歌单列表(无详情，只有ID)
let musicSheets: IMusic.IDBMusicSheetItem[] = [];
// 星标的歌单信息
let starredMusicSheets: IMedia.IMediaBase[] = [];

/******************** 方法 ***********************/

/**
 * 获取全部音乐信息
 * @returns
 */
export function getAllSheets() {
    return musicSheets;
}

export function getAllStarredSheets() {
    return starredMusicSheets;
}

/**
 *
 * 查询所有歌单信息（无详情）
 *
 * @returns 全部歌单信息
 */
export async function queryAllSheets() {
    try {
        // 读取全部歌单
        const allSheets = await musicSheetDB.sheets.toArray();

        const defaultSheetIndex = allSheets.findIndex(item => item.id === defaultSheet.id);

        if (allSheets.length === 0 || defaultSheetIndex === -1) {
            await musicSheetDB.transaction(
                "readwrite",
                musicSheetDB.sheets,
                async () => {
                    musicSheetDB.sheets.put(defaultSheet);
                },
            );
            musicSheets = [defaultSheet, ...allSheets];
        } else {
            const dbDefaultSheet = allSheets.find(
                (item) => item.id === defaultSheet.id,
            );
            dbDefaultSheet.musicList.forEach((mi) => {
                favoriteMusicListIds.add(getMediaPrimaryKey(mi));
            });
            musicSheets = allSheets;

            if (defaultSheetIndex !== 0) {
                allSheets.splice(defaultSheetIndex, 1);
                allSheets.unshift(dbDefaultSheet);
            }
        }

        // 收藏歌单
        return musicSheets;
    } catch (e) {
        console.log(e);
        return musicSheets;
    }
}

/**
 * 查询所有收藏歌单
 * @returns 收藏歌单信息
 */
export async function queryAllStarredSheets() {
    try {
        starredMusicSheets =
            (await getUserPreferenceIDB("starredMusicSheets")) || [];
        return starredMusicSheets;
    } catch {
        return [];
    }
}

/**
 * 新建歌单
 * @param sheetName 歌单名
 * @returns 新建的歌单信息
 */
export async function addSheet(sheetName: string) {
    const id = nanoid();
    const newSheet: IMusic.IMusicSheetItem = {
        id,
        title: sheetName,
        createAt: Date.now(),
        platform: localPluginName,
        musicList: [],
        $$sortIndex: musicSheets[musicSheets.length - 1].$$sortIndex + 1,
    };
    try {
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            async () => {
                musicSheetDB.sheets.put(newSheet);
            },
        );
        musicSheets = [...musicSheets, newSheet];
        return newSheet;
    } catch {
        throw new Error("新建失败");
    }
}

/**
 * 更新歌单信息
 * @param sheetId 歌单ID
 * @param newData 最新的歌单信息
 * @returns
 */
export async function updateSheet(
    sheetId: string,
    newData: Partial<IMusic.IMusicSheetItem>,
) {
    try {
        if (!newData) {
            return;
        }
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            async () => {
                musicSheetDB.sheets.update(sheetId, newData);
            },
        );

        musicSheets = produce(musicSheets, (draft) => {
            const currentIndex = draft.findIndex((_) => _.id === sheetId);
            if (currentIndex === -1) {
                draft.push(newData as IMusic.IDBMusicSheetItem);
            } else {
                draft[currentIndex] = {
                    ...draft[currentIndex],
                    ...newData,
                };
            }
        });
    } catch (e) {
        // 更新歌单信息失败
        console.log(e);
    }
}

/**
 * 移除歌单
 * @param sheetId 歌单ID
 * @param options.strict 出错时是否把异常抛出去（事务内必须传 true）
 * @returns 删除后的ID
 */
export async function removeSheet(
    sheetId: string,
    options?: { strict?: boolean },
) {
    try {
        if (sheetId === defaultSheet.id) {
            // 默认歌单不可删除
            return;
        }
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                const targetSheet = musicSheets.find((item) => item.id === sheetId);

                await removeMusicFromSheet(
                    targetSheet.musicList ?? ([] as any),
                    sheetId,
                );
                musicSheetDB.sheets.delete(sheetId);
            },
        );
        musicSheets = musicSheets.filter((it) => it.id !== sheetId);
        return musicSheets;
    } catch (e) {
        console.log(e);
        if (options?.strict) {
            throw e;
        }
    }
}

/**
 * 清空所有音乐
 * @param sheetId 歌单ID
 * @param options.strict 出错时是否把异常抛出去（事务内必须传 true）
 * @returns 删除后的ID
 */
export async function clearSheet(
    sheetId: string,
    options?: { strict?: boolean },
) {
    try {
        await musicSheetDB.transaction(
            "readwrite",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                const targetSheet = musicSheets.find((item) => item.id === sheetId);
                await removeMusicFromSheet(
                    targetSheet.musicList ?? ([] as any),
                    sheetId,
                );
                targetSheet.musicList = [];
            },
        );
        return [...musicSheets];
    } catch (e) {
        console.log(e);
        if (options?.strict) {
            throw e;
        }
    }
}

/**
 * 把备份里的歌曲条目补成完整的 IMusicItem。
 *
 * 备份文件里的歌曲可能只有 platform 与 id（导出会剔除内部字段），
 * 缺 artist / title 时补空串 —— 播放时这些字段会从音源侧重新拉取。
 */
function toMusicItems(
    items: Array<{ platform: string; id: string; [k: string]: any }>,
): IMusic.IMusicItem[] {
    return items.map((item) => ({
        artist: "",
        title: "",
        ...item,
    })) as IMusic.IMusicItem[];
}

/**
 * 原子地应用一份歌单恢复计划。
 *
 * 为什么要单独一个接口，而不是让上层依次调 addSheet / addMusicToSheet：
 *   那条路每一步各自开一个事务，中途任何一步失败都会留下
 *   **半恢复状态** —— 前几张歌单已经建好、后几张没建，
 *   默认歌单可能已经被清空但新歌单还没填上。
 *
 * 这里把整次恢复放进**同一个 Dexie 事务**：
 *   - 任一步抛错 → 整个事务回滚，数据库保持原样；
 *   - 事务内的嵌套事务（addMusicToSheet 等）会复用父事务，
 *     所以中途失败不会只回滚一半。
 *
 * @param plan 恢复计划
 * @param options.overwrite 是否清空现有歌单
 * @returns 新建的歌单 id 列表
 */
export async function applyResumePlan(
    plan: {
        sheets: Array<{
            title: string;
            musicList: Array<{ platform: string; id: string; [k: string]: any }>;
        }>;
        defaultSheet: {
            musicList: Array<{ platform: string; id: string; [k: string]: any }>;
        } | null;
    },
    options?: { overwrite?: boolean },
) {
    const overwrite = !!options?.overwrite;
    const createdIds: string[] = [];

    await musicSheetDB.transaction(
        "rw",
        musicSheetDB.sheets,
        musicSheetDB.musicStore,
        async () => {
            // 1. 记录覆写前的歌单，留作回滚参考
            const previousSheets = [...musicSheets];

            try {
                // 2. 先建新歌单（事务内）
                const newSheetIds: string[] = [];
                for (const sheet of plan.sheets) {
                    const id = nanoid();
                    const newSheet: IMusic.IDBMusicSheetItem = {
                        id,
                        title: sheet.title,
                        createAt: Date.now(),
                        platform: localPluginName,
                        musicList: [],
                        $$sortIndex:
                            musicSheets[musicSheets.length - 1]?.$$sortIndex + 1,
                    } as IMusic.IDBMusicSheetItem;
                    await musicSheetDB.sheets.put(newSheet);
                    musicSheets = [...musicSheets, newSheet];
                    newSheetIds.push(id);
                    createdIds.push(id);
                }

                // 3. 默认歌单：覆写时先清空
                if (plan.defaultSheet) {
                    if (overwrite) {
                        const fav = musicSheets.find(
                            (item) => item.id === defaultSheet.id,
                        );
                        if (fav) {
                            await removeMusicFromSheet(
                                fav.musicList ?? ([] as any),
                                defaultSheet.id,
                            );
                            fav.musicList = [];
                        }
                    }
                    if (plan.defaultSheet.musicList.length > 0) {
                        await addMusicToSheet(
                            toMusicItems(plan.defaultSheet.musicList),
                            defaultSheet.id,
                            { strict: true },
                        );
                    }
                }

                // 4. 给新歌单填歌曲
                for (let i = 0; i < plan.sheets.length; i++) {
                    const musicList = plan.sheets[i].musicList;
                    if (!musicList.length) {
                        continue;
                    }
                    await addMusicToSheet(
                        toMusicItems(musicList),
                        newSheetIds[i],
                        { strict: true },
                    );
                }

                // 5. 覆写：删掉旧歌单（默认歌单不可删）
                if (overwrite) {
                    for (const sheet of previousSheets) {
                        if (sheet.id === defaultSheet.id) {
                            continue;
                        }
                        await removeSheet(sheet.id, { strict: true });
                    }
                }
            } catch (e) {
                // 事务会回滚数据库，但内存缓存不会被回滚，
                // 这里手工恢复到事务开始前的状态。
                musicSheets = previousSheets;
                favoriteMusicListIds.clear();
                for (const sheet of musicSheets) {
                    (sheet.musicList ?? []).forEach((mi) => {
                        favoriteMusicListIds.add(getMediaPrimaryKey(mi));
                    });
                }
                createdIds.length = 0;
                throw e;
            }
        },
    );

    return createdIds;
}

/**
 * 收藏歌单
 * @param sheet
 */
export async function starMusicSheet(sheet: IMedia.IMediaBase) {
    const newSheets = [...starredMusicSheets, sheet];
    await setUserPreferenceIDB("starredMusicSheets", newSheets);
    starredMusicSheets = newSheets;
}

/**
 * 取消收藏歌单
 * @param sheet
 */
export async function unstarMusicSheet(sheet: IMedia.IMediaBase) {
    const newSheets = starredMusicSheets.filter(
        (item) => !isSameMedia(item, sheet),
    );
    await setUserPreferenceIDB("starredMusicSheets", newSheets);
    starredMusicSheets = newSheets;
}

/**
 * 收藏歌单排序
 */

export async function setStarredMusicSheets(sheets: IMedia.IMediaBase[]) {
    await setUserPreferenceIDB("starredMusicSheets", sheets);
    starredMusicSheets = sheets;
}

/**************************** 歌曲相关方法 ************************/

/**
 * 添加歌曲到歌单
 * @param musicItems
 * @param sheetId
 * @param options.strict 出错时是否把异常抛出去。
 *   默认 false（沿用历史行为，界面上加歌失败时静默）。
 *   但备份恢复这类需要保证一致性的流程必须传 true ——
 *   事务内如果吞掉错误，事务会照常提交，留下半恢复状态。
 * @returns
 */
export async function addMusicToSheet(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    sheetId: string,
    options?: { strict?: boolean },
) {
    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    try {
        // 当前的列表
        const targetSheet = musicSheets.find((item) => item.id === sheetId);
        if (!targetSheet) {
            return;
        }
        // 筛选出不在列表中的项目
        const targetMusicList = targetSheet.musicList;
        // 要添加到音乐列表中的项目
        const validMusicItems = _musicItems.filter(
            (item) => -1 === targetMusicList.findIndex((mi) => isSameMedia(mi, item)),
        );

        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.musicStore,
            musicSheetDB.sheets,
            async () => {
                // 寻找已入库的音乐项目
                const allMusic = await musicSheetDB.musicStore.bulkGet(
                    validMusicItems.map((item) => [item.platform, item.id]),
                );
                allMusic.forEach((mi, index) => {
                    if (mi) {
                        mi[musicRefSymbol] += 1;
                    } else {
                        allMusic[index] = {
                            ...validMusicItems[index],
                            [musicRefSymbol]: 1,
                        };
                    }
                });
                await musicSheetDB.musicStore.bulkPut(allMusic);
                const timeStamp = Date.now();
                await musicSheetDB.sheets
                    .where("id")
                    .equals(sheetId)
                    .modify((obj) => {
                        obj.artwork =
                            validMusicItems[validMusicItems.length - 1]?.artwork ??
                            obj.artwork;
                        obj.musicList = [
                            ...(obj.musicList ?? []),
                            ...validMusicItems.map((item, index) => ({
                                platform: item.platform,
                                id: item.id,
                                [sortIndexSymbol]: index,
                                [timeStampSymbol]: timeStamp,
                            })),
                        ];
                        targetSheet.artwork = obj.artwork;
                        targetSheet.musicList = obj.musicList;
                        musicSheets = [...musicSheets];
                    });
            },
        );

        if (sheetId === defaultSheet.id) {
            _musicItems.forEach((mi) => {
                favoriteMusicListIds.add(getMediaPrimaryKey(mi));
            });
        }

        return musicSheets;
    } catch (e) {
        console.log("error!!");
        if (options?.strict) {
            throw e;
        }
    }
}

/**
 * 从歌单内移除歌曲
 * @param musicItems 要移除的歌曲
 * @param sheetId 歌单ID
 * @returns
 */
export async function removeMusicFromSheet(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    sheetId: string,
) {
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return;
    }
    // 重新组装
    const _musicItems = Array.isArray(musicItems) ? musicItems : [musicItems];
    const targetMusicList = targetSheet.musicList ?? [];
    const toBeRemovedMusic: IMedia.IMediaBase[] = [];
    const restMusic: IMedia.IMediaBase[] = [];
    for (const mi of targetMusicList) {
        // 用map会更快吧
        if (_musicItems.findIndex((item) => isSameMedia(mi, item)) === -1) {
            // 剩余的音乐
            restMusic.push(mi);
        } else {
            // 将要删除的音乐
            toBeRemovedMusic.push(mi);
        }
    }

    try {
        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                // 寻找引用
                const toBeRemovedMusicDetail = await musicSheetDB.musicStore.bulkGet(
                    toBeRemovedMusic.map((item) => [item.platform, item.id]),
                );
                // 如果引用计数为0，进入删除队列
                const needDelete: any[] = [];
                // 如果不为0，进入更新队列
                const needUpdate: any[] = [];
                toBeRemovedMusicDetail.forEach((musicItem) => {
                    if (!musicItem) {
                        return;
                    }
                    musicItem[musicRefSymbol]--;
                    if (musicItem[musicRefSymbol] === 0) {
                        needDelete.push([musicItem.platform, musicItem.id]);
                    } else {
                        needUpdate.push(musicItem);
                    }
                });
                await musicSheetDB.musicStore.bulkDelete(needDelete);
                await musicSheetDB.musicStore.bulkPut(needUpdate);

                // 当前的最后一首歌
                const lastMusic = restMusic[restMusic.length - 1];
                // 更新当前歌单的封面
                let newArtwork: string;
                if (lastMusic) {
                    newArtwork = (
                        await musicSheetDB.musicStore.get([
                            lastMusic.platform,
                            lastMusic.id,
                        ])
                    ).artwork;
                }

                await musicSheetDB.sheets
                    .where("id")
                    .equals(sheetId)
                    .modify((obj) => {
                        obj.artwork = newArtwork;
                        obj.musicList = restMusic;
                        // 修改 MusicSheets
                        targetSheet.artwork = newArtwork;
                        targetSheet.musicList = obj.musicList;
                        musicSheets = [...musicSheets];
                    });
            },
        );

        if (sheetId === defaultSheet.id) {
            // 从默认歌单里删除
            toBeRemovedMusic.forEach((mi) => {
                favoriteMusicListIds.delete(getMediaPrimaryKey(mi));
            });
        }
    } catch (e) {
        console.log(e);
        throw e;
    }
}

/**
 * 用新条目替换歌单里的旧条目，保持原位置
 */
export async function replaceMusicInSheet(
    oldItem: IMusic.IMusicItem,
    newItem: IMusic.IMusicItem,
    sheetId: string,
) {
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return;
    }
    const targetMusicList = targetSheet.musicList ?? [];
    const originRef = targetMusicList.find((mi) => isSameMedia(mi, oldItem));
    if (!originRef) {
        return;
    }
    try {
        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.sheets,
            musicSheetDB.musicStore,
            async () => {
                // 新条目入库（引用计数 +1）
                const [newDetail] = await musicSheetDB.musicStore.bulkGet([
                    [newItem.platform, newItem.id],
                ]);
                if (newDetail) {
                    newDetail[musicRefSymbol] =
                        (newDetail[musicRefSymbol] ?? 0) + 1;
                    await musicSheetDB.musicStore.bulkPut([newDetail]);
                } else {
                    await musicSheetDB.musicStore.bulkPut([
                        {
                            ...newItem,
                            [musicRefSymbol]: 1,
                        },
                    ]);
                }

                // 旧条目出库（引用计数 -1，归零则删除）
                const [oldDetail] = await musicSheetDB.musicStore.bulkGet([
                    [oldItem.platform, oldItem.id],
                ]);
                if (oldDetail) {
                    oldDetail[musicRefSymbol] =
                        (oldDetail[musicRefSymbol] ?? 1) - 1;
                    if (oldDetail[musicRefSymbol] <= 0) {
                        await musicSheetDB.musicStore.bulkDelete([
                            [oldItem.platform, oldItem.id],
                        ]);
                    } else {
                        await musicSheetDB.musicStore.bulkPut([oldDetail]);
                    }
                }

                // 引用条目原地替换
                await musicSheetDB.sheets
                    .where("id")
                    .equals(sheetId)
                    .modify((obj) => {
                        const list = obj.musicList ?? [];
                        const index = list.findIndex((mi) =>
                            isSameMedia(mi, oldItem),
                        );
                        if (index === -1) {
                            return;
                        }
                        list[index] = {
                            platform: newItem.platform,
                            id: newItem.id,
                            [sortIndexSymbol]: originRef[sortIndexSymbol] ?? 0,
                            [timeStampSymbol]:
                                originRef[timeStampSymbol] ?? Date.now(),
                        };
                        obj.musicList = list;
                        if (index === list.length - 1) {
                            obj.artwork = newItem.artwork ?? obj.artwork;
                        }
                        targetSheet.artwork = obj.artwork;
                        targetSheet.musicList = obj.musicList;
                        musicSheets = [...musicSheets];
                    });
            },
        );
    } catch (e) {
        console.log(e);
        throw e;
    }

    if (sheetId === defaultSheet.id) {
        favoriteMusicListIds.delete(getMediaPrimaryKey(oldItem));
        favoriteMusicListIds.add(getMediaPrimaryKey(newItem));
    }
}

/** 获取歌单内的歌曲详细信息 */
export async function getSheetItemDetail(
    sheetId: string,
): Promise<IMusic.IMusicSheetItem | null> {
    // 取太多歌曲时会卡顿， 1000首歌大约100ms
    const targetSheet = musicSheets.find((item) => item.id === sheetId);
    if (!targetSheet) {
        return null;
    }
    const tmpResult = [];
    const musicList = targetSheet.musicList ?? [];
    // 一组800个
    const groupSize = 800;
    const groupNum = Math.ceil(musicList.length / groupSize);

    for (let i = 0; i < groupNum; ++i) {
        const sliceResult = await musicSheetDB.transaction(
            "readonly",
            musicSheetDB.musicStore,
            async () => {
                return await musicSheetDB.musicStore.bulkGet(
                    musicList
                        .slice(i * groupSize, (i + 1) * groupSize)
                        .map((item) => [item.platform, item.id]),
                );
            },
        );

        tmpResult.push(...(sliceResult ?? []));
    }

    return {
        ...targetSheet,
        musicList: tmpResult,
    } as IMusic.IMusicSheetItem;
}

/**
 * 某首歌是否被标记为喜欢
 * @param musicItem
 * @returns
 */
export function isFavoriteMusic(musicItem: IMusic.IMusicItem) {
    return favoriteMusicListIds.has(getMediaPrimaryKey(musicItem));
}

/** 导出所有歌单信息 */
export async function exportAllSheetDetails() {
    return await musicSheetDB.transaction(
        "readonly",
        musicSheetDB.musicStore,
        async () => {
            const allSheets = musicSheets;
            if (!allSheets) {
                return [];
            }
            const musicLists = await Promise.all(
                allSheets.map((sheet) =>
                    musicSheetDB.musicStore.bulkGet(
                        (sheet.musicList ?? []).map((item) => [item.platform, item.id]),
                    ),
                ),
            );

            const allSheetDetails = produce(allSheets, (draft) => {
                draft.forEach((sheet, index) => {
                    // 导出时带上用户手动改过的信息
                    sheet.musicList = applyMusicMetaToList(musicLists[index]);
                });
            });

            return allSheetDetails;
        },
    );
}

/**
 * 导出本地库的原始表，用于迁移到服务端。
 *
 * 与 `exportAllSheetDetails` 的区别：那个是给人看的（套用了信息覆盖），
 * 这个是给机器看的（原始数据，一字不改）。
 */
export async function exportLibrarySnapshot(): Promise<ILibrarySnapshot> {
    const [
        sheets,
        musicStore,
        musicMeta,
        musicMv,
        musicDuration,
        musicSourceMap,
    ] = await Promise.all([
        musicSheetDB.sheets.toArray(),
        musicSheetDB.musicStore.toArray(),
        musicSheetDB.musicMeta.toArray(),
        musicSheetDB.musicMv.toArray(),
        musicSheetDB.musicDuration.toArray(),
        musicSheetDB.musicSourceMap.toArray(),
    ]);
    const starredMusicSheets =
        (await getUserPreferenceIDB("starredMusicSheets")) ?? [];

    return toSnapshot({
        sheets: sheets as IMusic.IMusicSheetItem[],
        musicStore: musicStore as IMusic.IMusicItem[],
        musicMeta,
        musicMv,
        musicDuration,
        musicSourceMap,
        starredMusicSheets,
    });
}
