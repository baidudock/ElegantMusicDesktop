/**
 * 歌单库的 REST 接口。
 *
 * 全部是**语义操作**（加歌、删歌、换歌），不是裸表 CRUD ——
 * 引用计数、跨表一致性都在 `ops.ts` 里做，客户端只管发意图。
 */

import type http from "http";

import {
    type ILibrarySnapshot,
} from "@/common/library-format";
import { sortIndexKey } from "@/common/library-keys";

import { readJson, sendJson } from "../http-util";
import * as ops from "./ops";
import type { LibraryStore } from "./store";

const PREFIX = "/api/library";

export interface ILibraryRouteContext {
    store: LibraryStore;
    /**
     * 现在有没有桌面端连着服务端。
     *
     * 网页版据此决定：服务端歌单库空的时候，是等桌面端补推，
     * 还是自己把本地那份推回去（桌面端不在线时的兜底）。
     */
    relayOnline?: () => boolean;
}

/**
 * 处理歌单库相关的请求。
 *
 * @returns 处理了返回 true，没匹配到路由返回 false
 */
export async function handleLibraryRequest(
    ctx: ILibraryRouteContext,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    searchParams: URLSearchParams,
): Promise<boolean> {
    if (!pathname.startsWith(PREFIX)) {
        return false;
    }
    const rest = pathname.slice(PREFIX.length) || "/";
    const method = req.method ?? "GET";

    try {
        /* 状态 */
        if (rest === "/status" && method === "GET") {
            const data = ctx.store.snapshot();
            sendJson(res, {
                ok: true,
                initialized: data.sheets.length > 0,
                sheetCount: data.sheets.length,
                musicCount: data.musicStore.length,
                updatedAt: data.updatedAt,
                source: data.source ?? null,
                // 有没有桌面端连着：网页版据此决定要不要自己补推
                desktopOnline: ctx.relayOnline?.() ?? false,
            });
            return true;
        }

        /* 歌单列表 */
        if (rest === "/sheets" && method === "GET") {
            // 库里存的就是线上格式，直接给（按排序位排，默认歌单在最前）
            const sheets = [...ctx.store.snapshot().sheets].sort((a, b) => {
                const ai = typeof a[sortIndexKey] === "number" ? a[sortIndexKey] : 0;
                const bi = typeof b[sortIndexKey] === "number" ? b[sortIndexKey] : 0;
                return ai - bi;
            });
            sendJson(res, sheets);
            return true;
        }

        /* 新建歌单 */
        if (rest === "/sheets" && method === "POST") {
            const body = await readJson<{
                title?: string;
                id?: string;
                sortIndex?: number;
            }>(req);
            const title = (body.title ?? "").trim() || "新建歌单";

            // 指定了 id 却已经存在 → 直接返回那个歌单（幂等）
            // 默认歌单每次进页面都要确保存在，不能重复建
            if (body.id) {
                const existing = ctx.store.snapshot().sheets.find(
                    (it) => it.id === body.id,
                );
                if (existing) {
                    sendJson(res, existing);
                    return true;
                }
            }

            const sheet = await ctx.store.mutate((data) =>
                ops.addSheet(data, title, body.id, body.sortIndex),
            );
            sendJson(res, sheet, 201);
            return true;
        }

        /* 导出 */
        if (rest === "/export" && method === "GET") {
            const data = ctx.store.snapshot();
            sendJson(res, {
                sheets: data.sheets,
                musicStore: data.musicStore,
                musicMeta: data.musicMeta,
                musicMv: data.musicMv,
                musicDuration: data.musicDuration,
                musicSourceMap: data.musicSourceMap,
                starredMusicSheets: data.starredMusicSheets,
            });
            return true;
        }

        /* 导入 / 迁移 */
        if (rest === "/import" && method === "POST") {
            const body = await readJson<{
                snapshot?: ILibrarySnapshot;
                mode?: "merge" | "overwrite";
                source?: string;
            }>(req);
            const snapshot = body.snapshot;
            if (!snapshot || !Array.isArray(snapshot.sheets)) {
                sendJson(res, { error: "missing snapshot" }, 400);
                return true;
            }
            const mode = body.mode === "overwrite" ? "overwrite" : "merge";
            const result = await ctx.store.mutate((data) => {
                const res = ops.importSnapshot(data, snapshot, mode);
                if (body.source) {
                    data.source = body.source;
                }
                return res;
            });
            sendJson(res, { ok: true, ...result });
            return true;
        }

        /* 收藏的在线歌单 */
        if (rest === "/starred" && method === "GET") {
            sendJson(res, ctx.store.snapshot().starredMusicSheets);
            return true;
        }
        if (rest === "/starred" && method === "PUT") {
            const body = await readJson<{ sheets?: IMedia.IMediaBase[] }>(req);
            await ctx.store.mutate((data) =>
                ops.setStarred(data, body.sheets ?? []),
            );
            sendJson(res, { ok: true });
            return true;
        }

        /**
         * 批量删除换源映射（过期清理用）。
         *
         * 必须排在下面的 `/source-map` 集合匹配**之前** ——
         * 否则 `/source-map/prune` 会被 `/source-map` 抢先匹配掉。
         */
        if (rest === "/source-map/prune" && method === "POST") {
            const body = await readJson<{
                refs?: { platform: string; id: string }[];
            }>(req);
            const removed = await ctx.store.mutate((data) =>
                ops.removeSourceMaps(data, body.refs ?? []),
            );
            sendJson(res, { ok: true, removed });
            return true;
        }

        /* 附属表：meta / mv / duration / source-map */
        const collectionMatch = rest.match(
            /^\/(meta|mv|duration|source-map)$/,
        );
        if (collectionMatch) {
            const kind = collectionMatch[1] as
                | "meta"
                | "mv"
                | "duration"
                | "source-map";
            const listName =
                kind === "meta"
                    ? "musicMeta"
                    : kind === "mv"
                        ? "musicMv"
                        : kind === "duration"
                            ? "musicDuration"
                            : "musicSourceMap";
            if (method === "GET") {
                sendJson(res, ctx.store.snapshot()[listName]);
                return true;
            }
            if (method === "PUT") {
                const body = await readJson<any>(req);
                await ctx.store.mutate((data) => {
                    if (kind === "meta") {
                        ops.putMeta(data, body);
                    } else if (kind === "mv") {
                        ops.putMv(data, body);
                    } else if (kind === "duration") {
                        ops.putDuration(data, body);
                    } else {
                        ops.putSourceMap(data, body);
                    }
                });
                sendJson(res, { ok: true });
                return true;
            }
            if (method === "DELETE") {
                const platform = searchParams.get("platform") ?? "";
                const id = searchParams.get("id") ?? "";
                await ctx.store.mutate((data) => {
                    if (kind === "meta") {
                        ops.removeMeta(data, platform, id);
                    } else if (kind === "mv") {
                        ops.removeMv(data, platform, id);
                    } else if (kind === "duration") {
                        ops.removeDuration(data, platform, id);
                    } else {
                        ops.removeSourceMap(data, platform, id);
                    }
                });
                sendJson(res, { ok: true });
                return true;
            }
        }

        /* 单曲 */
        // 注意：/music/all 必须排在 /music 之前 —— 否则会被 /music 的 GET 抢先匹配
        if (rest === "/music/all" && method === "GET") {
            const data = ctx.store.snapshot();
            sendJson(res, data.musicStore);
            return true;
        }
        if (rest === "/music" && method === "GET") {
            const platform = searchParams.get("platform") ?? "";
            const id = searchParams.get("id") ?? "";
            const data = ctx.store.snapshot();
            const music = data.musicStore.find(
                (it) => it.platform === platform && it.id === id,
            );
            sendJson(res, music ?? null);
            return true;
        }
        if (rest === "/music" && method === "PUT") {
            const body = await readJson<IMusic.IMusicItem>(req);
            await ctx.store.mutate((data) => ops.putMusic(data, body));
            sendJson(res, { ok: true });
            return true;
        }
        if (rest === "/music" && method === "DELETE") {
            const platform = searchParams.get("platform") ?? "";
            const id = searchParams.get("id") ?? "";
            await ctx.store.mutate((data) =>
                ops.removeMusic(data, platform, id),
            );
            sendJson(res, { ok: true });
            return true;
        }
        if (rest === "/music/batch" && method === "POST") {
            const body = await readJson<{
                refs?: { platform: string; id: string }[];
            }>(req);
            const data = ctx.store.snapshot();
            const result = (body.refs ?? []).map((ref) => {
                return (
                    data.musicStore.find(
                        (it) => it.platform === ref.platform && it.id === ref.id,
                    ) ?? null
                );
            });
            sendJson(res, result);
            return true;
        }

        /* 单个歌单的各类操作 */
        const sheetMatch = rest.match(
            /^\/sheets\/([^/]+)(?:\/(clear|music|music\/replace))?$/,
        );
        if (sheetMatch) {
            const sheetId = decodeURIComponent(sheetMatch[1]);
            const action = sheetMatch[2];

            if (!action && method === "GET") {
                const data = ctx.store.snapshot();
                const detail = ops.getSheetDetail(data, sheetId);
                if (!detail) {
                    sendJson(res, { error: "sheet not found" }, 404);
                    return true;
                }
                sendJson(res, {
                    sheet: detail.sheet,
                    musicList: detail.musicList,
                });
                return true;
            }

            if (!action && method === "PATCH") {
                const body = await readJson<any>(req);
                await ctx.store.mutate((data) =>
                    ops.updateSheet(data, sheetId, body),
                );
                sendJson(res, { ok: true });
                return true;
            }

            if (!action && method === "DELETE") {
                await ctx.store.mutate((data) => ops.removeSheet(data, sheetId));
                sendJson(res, { ok: true });
                return true;
            }

            if (action === "clear" && method === "POST") {
                await ctx.store.mutate((data) => ops.clearSheet(data, sheetId));
                sendJson(res, { ok: true });
                return true;
            }

            if (action === "music" && method === "POST") {
                const body = await readJson<{
                    musicItems?: IMusic.IMusicItem[];
                }>(req);
                await ctx.store.mutate((data) =>
                    ops.addMusicToSheet(
                        data,
                        sheetId,
                        body.musicItems ?? [],
                    ),
                );
                sendJson(res, { ok: true });
                return true;
            }

            if (action === "music" && method === "DELETE") {
                const body = await readJson<{
                    musicItems?: { platform: string; id: string }[];
                }>(req);
                await ctx.store.mutate((data) =>
                    ops.removeMusicFromSheet(
                        data,
                        sheetId,
                        body.musicItems ?? [],
                    ),
                );
                sendJson(res, { ok: true });
                return true;
            }

            if (action === "music/replace" && method === "POST") {
                const body = await readJson<{
                    oldItem?: { platform: string; id: string };
                    newItem?: IMusic.IMusicItem;
                }>(req);
                const ok = await ctx.store.mutate((data) => {
                    if (!body.oldItem || !body.newItem) {
                        return false;
                    }
                    return ops.replaceMusicInSheet(
                        data,
                        sheetId,
                        body.oldItem,
                        body.newItem,
                    );
                });
                sendJson(res, { ok });
                return true;
            }
        }

        sendJson(res, { error: "not found" }, 404);
        return true;
    } catch (e: any) {
        console.error("[library] 处理请求出错:", e);
        if (!res.headersSent) {
            sendJson(res, { error: String(e?.message || e) }, 500);
        } else {
            res.end();
        }
        return true;
    }
}
