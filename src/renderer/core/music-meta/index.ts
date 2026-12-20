/**
 * 歌曲信息覆盖：用户手动改过标题/作者/专辑后，原始数据仍在插件那边，
 * 这里只保存「被改过的字段」，展示层套用即可。
 */

import { getMediaPrimaryKey } from "@/common/media-util";
import Store from "@/common/store";
import songStore from "@renderer/core/db/song-store";

export type IMetaField = "title" | "artist" | "album";

const metaFields: IMetaField[] = ["title", "artist", "album"];

/** 内存缓存，key 为 platform@id */
const metaMap = new Map<string, IMusic.IMusicMetaItem>();
/** 供界面订阅用 */
const metaStore = new Store<Record<string, IMusic.IMusicMetaItem>>({});

function notify() {
    const obj: Record<string, IMusic.IMusicMetaItem> = {};
    metaMap.forEach((value, key) => {
        obj[key] = value;
    });
    metaStore.setValue(obj);
}

/** 启动时把覆盖信息读进内存 */
export async function setupMusicMeta() {
    try {
        const all = await songStore.meta.getAll();
        metaMap.clear();
        all.forEach((item) => {
            metaMap.set(getMediaPrimaryKey(item), item);
        });
        notify();
    } catch (e) {
        console.log(e);
    }
}

/** 订阅覆盖信息的变化 */
export function useMusicMeta() {
    return metaStore.useValue();
}

/** 取某首歌的覆盖信息 */
export function getMusicMeta(
    musicItem?: IMedia.IMediaBase | null,
): IMusic.IMusicMetaItem | null {
    if (!musicItem) {
        return null;
    }
    return metaMap.get(getMediaPrimaryKey(musicItem)) ?? null;
}

/** 套用覆盖信息，返回新对象，不修改原对象 */
export function applyMusicMeta<T extends IMusic.IMusicItem>(musicItem: T): T {
    const meta = getMusicMeta(musicItem);
    if (!meta) {
        return musicItem;
    }
    const newItem = { ...musicItem };
    metaFields.forEach((field) => {
        const value = meta[field];
        if (value !== undefined) {
            newItem[field] = value;
        }
    });
    return newItem;
}

/** 批量套用覆盖信息 */
export function applyMusicMetaToList<T extends IMusic.IMusicItem>(
    musicList: T[],
): T[] {
    if (!metaMap.size) {
        return musicList;
    }
    return musicList.map((item) => applyMusicMeta(item));
}

/**
 * 把用户手动改过的信息从旧条目迁到新条目。
 *
 * 换源时旧条目会被替换掉 —— 用户改过的歌名 / 歌手 / 专辑
 * 如果不跟着走，就随旧条目一起消失了（用户「改好了的歌名」又变回原样）。
 *
 * @returns 真的迁了信息才返回 true
 */
export async function migrateMusicMeta(
    from: IMusic.IMusicItem,
    to: IMusic.IMusicItem,
): Promise<boolean> {
    const meta = getMusicMeta(from);
    if (!meta) {
        return false;
    }
    // 新条目上已经有自己的覆盖信息：不覆盖用户后来的修改
    const existing = getMusicMeta(to);
    const override: Partial<Record<IMetaField, string>> = {};
    metaFields.forEach((field) => {
        const value = meta[field];
        if (value === undefined) {
            return;
        }
        if (existing?.[field] !== undefined) {
            return;
        }
        override[field] = value;
    });
    if (!Object.keys(override).length) {
        return false;
    }
    await setMusicMeta(to, override);
    return true;
}

/**
 * 保存覆盖信息，override 里只放要改的字段
 * 没放的字段表示「恢复原始信息」
 */
export async function setMusicMeta(
    musicItem: IMusic.IMusicItem,
    override: Partial<Record<IMetaField, string>>,
) {
    const key = getMediaPrimaryKey(musicItem);
    const merged: IMusic.IMusicMetaItem = {
        platform: musicItem.platform,
        id: musicItem.id,
    };
    const changed: IMetaField[] = [];
    metaFields.forEach((field) => {
        const value = override[field];
        if (value !== undefined) {
            merged[field] = value;
            changed.push(field);
        }
    });

    if (!changed.length) {
        await clearMusicMeta(musicItem);
        return;
    }
    await songStore.meta.put(merged);
    metaMap.set(key, merged);
    notify();
}

/** 恢复默认信息 */
export async function clearMusicMeta(musicItem: IMusic.IMusicItem) {
    const key = getMediaPrimaryKey(musicItem);
    await songStore.meta.remove(musicItem.platform, musicItem.id);
    metaMap.delete(key);
    notify();
}

/**
 * 批量写入覆盖信息（语义与 setMusicMeta 完全一致）。
 *
 * 自动矫正可能一次处理整个歌单，逐条 notify 会让所有订阅 useMusicMeta
 * 的组件重渲染上百次；这里全部写完后只通知一次。
 */
export async function setMusicMetaBatch(
    entries: Array<{
        musicItem: IMusic.IMusicItem;
        override: Partial<Record<IMetaField, string>>;
    }>,
) {
    let dirty = false;
    for (const { musicItem, override } of entries) {
        const key = getMediaPrimaryKey(musicItem);
        const merged: IMusic.IMusicMetaItem = {
            platform: musicItem.platform,
            id: musicItem.id,
        };
        let changed = false;
        metaFields.forEach((field) => {
            const value = override[field];
            if (value !== undefined) {
                merged[field] = value;
                changed = true;
            }
        });
        if (changed) {
            await songStore.meta.put(merged);
            metaMap.set(key, merged);
        } else {
            await songStore.meta.remove(musicItem.platform, musicItem.id);
            metaMap.delete(key);
        }
        dirty = true;
    }
    if (dirty) {
        notify();
    }
}
