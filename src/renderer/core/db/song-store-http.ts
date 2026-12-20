/**
 * song-store 的服务端实现（Web 版）。
 *
 * 由 webpack alias 接管：`@renderer/core/db/song-store` -> 本文件。
 * 桌面版走 `song-store.ts`（Dexie），两边接口一样。
 */

import {
    deleteJson,
    getJson,
    postJson,
    putJson,
} from "@/common/http-request";

import type {
    ISongCollection,
    ISongMusicStore,
    ISongStore,
} from "./song-store-types";

/**
 * 一组 HTTP 集合。
 *
 * @param path 集合的基础路径
 * @param batchRemovePath 批量删除的路径（可选）。
 *   服务端只为「换源映射」提供了批量端点（过期清理一次要删几十条）；
 *   没提供时退回逐条删除。
 */
function httpCollection<T extends { platform: string; id: string }>(
    path: string,
    batchRemovePath?: string,
): ISongCollection<T> {
    return {
        async getAll() {
            return await getJson<T[]>(path);
        },
        async put(item: T) {
            await putJson(path, item);
        },
        async remove(platform: string, id: string) {
            await deleteJson(
                `${path}?platform=${encodeURIComponent(
                    platform,
                )}&id=${encodeURIComponent(id)}`,
            );
        },
        async removeMany(refs) {
            if (!refs?.length) {
                return;
            }
            if (batchRemovePath) {
                await postJson(batchRemovePath, { refs });
                return;
            }
            // 没有批量端点时逐条删
            for (const ref of refs) {
                await deleteJson(
                    `${path}?platform=${encodeURIComponent(
                        ref.platform,
                    )}&id=${encodeURIComponent(ref.id)}`,
                );
            }
        },
    };
}

const music: ISongMusicStore = {
    async get(platform: string, id: string) {
        return await getJson<IMusic.IMusicItem | null>(
            `/api/library/music?platform=${encodeURIComponent(
                platform,
            )}&id=${encodeURIComponent(id)}`,
        );
    },
    async getMany(refs) {
        if (!refs.length) {
            return [];
        }
        const batchPath = "/api/library/music/batch";
        const result = await postJson<(IMusic.IMusicItem | null)[]>(batchPath, {
            refs,
        });
        return result as (IMusic.IMusicItem | undefined)[];
    },
    async getAll() {
        return await getJson<IMusic.IMusicItem[]>("/api/library/music/all");
    },
    async put(item: IMusic.IMusicItem) {
        await putJson("/api/library/music", item);
    },
    async remove(platform: string, id: string) {
        await deleteJson(
            `/api/library/music?platform=${encodeURIComponent(
                platform,
            )}&id=${encodeURIComponent(id)}`,
        );
    },
};

const songStore: ISongStore = {
    meta: httpCollection<IMusic.IMusicMetaItem>("/api/library/meta"),
    mv: httpCollection<IMusic.IMusicMvItem>("/api/library/mv"),
    duration: httpCollection<IMusic.IMusicDurationItem>(
        "/api/library/duration",
    ),
    sourceMap: httpCollection<IMusic.IMusicSourceMapItem>(
        "/api/library/source-map",
        // 过期清理一次要删几十条，走批量端点
        "/api/library/source-map/prune",
    ),
    music,
};

export default songStore;
