/**
 * AB 片段导出的装配层（真实外设）。
 *
 * 职责：把 [A, B] 这段时间从当前音源里取出来，存成一个新文件。
 *
 * 三条音源路径：
 * 1. **本地音乐**（platform === localPluginName）：条目自带 file: 地址，直接读文件
 * 2. **已下载音乐**：有 downloadData.path，直接读文件
 * 3. **在线音源**：经本地转发服务拉取字节（转发口带 CORS，且能带上插件给的请求头）
 *
 * 裁剪方式是**字节级区间裁剪** —— 本项目没有音频编码器（依赖里没有
 * ffmpeg 绑定），不能解码重编码。详见 export.pure.ts 的说明。
 *
 * 边界（与 core/ab-loop 的红线一致）：
 * 本模块**不碰播放器的音频链路** —— 不引用 audioController、
 * 不改 <audio> 的 src / crossOrigin / volume，不动 captureStream。
 * 它只读文件、只写新文件，播放器该播什么还播什么。
 */

import { getInternalData } from "@/common/media-util";
import { localPluginName } from "@/common/constant";
import { dialogUtil } from "@shared/utils/renderer";
import ServiceManager from "@shared/service-manager/renderer";
import { encodeUrlHeaders } from "@/common/normalize-util";
import trackPlayer from "@renderer/core/track-player";

import {
    buildExportFileName,
    canExportRange,
    computeByteRange,
    exportSpan,
    type IAbExportRange,
} from "./export.pure.ts";
import {
    fileUrlToPath,
    measureAudioDuration,
    readAudioFile,
    writeAudioFile,
} from "./exporter-fs.ts";

/** 导出过程中的阶段 */
export type AbExportStage =
    | "idle"
    | "preparing"
    | "fetching"
    | "writing"
    | "done"
    | "error";

export interface IAbExportProgress {
    stage: AbExportStage;
    /** 已处理字节 */
    loaded: number;
    /** 总字节（未知时为 0） */
    total: number;
}

export interface IAbExportResult {
    ok: boolean;
    /** 落盘路径 */
    filePath?: string;
    /** 片段时长（秒） */
    span?: number;
    /** 实际写出的字节数 */
    bytes?: number;
    /** 失败原因码 */
    reason?: string;
    error?: string;
}

/** 拉取音源字节时的超时（毫秒） */
const FETCH_TIMEOUT = 30000;

/**
 * 把带请求头的音源地址改写成「实际能拉到字节」的地址。
 *
 * 与 utils/media-url.ts 用的是同一套逻辑：能走转发口就走转发口
 * （转发口带 CORS 头，渲染进程的 fetch 才不会被 Chromium 拦掉）。
 */
function resolveFetchableUrl(source: IPlugin.IMediaSourceResult): string {
    const headers = source.headers ?? undefined;
    const userAgent = source.userAgent;
    if (!headers && !userAgent) {
        return source.url ?? "";
    }
    const merged: Record<string, string> = { ...(headers ?? {}) };
    if (userAgent) {
        merged["user-agent"] = userAgent;
    }
    const forwarded = ServiceManager.RequestForwarderService.forwardRequest(
        source.url!,
        "GET",
        merged,
    );
    if (forwarded) {
        return forwarded;
    }
    return encodeUrlHeaders(source.url!, merged);
}

/**
 * 找出当前音源对应的本地文件（本地音乐 / 已下载音乐）。
 *
 * @returns 本地文件路径；不是本地文件时返回 null
 */
function resolveLocalFilePath(): string | null {
    const musicItem = trackPlayer.currentMusic;
    if (!musicItem) {
        return null;
    }

    // 1. 本地音乐库条目：本身就是 file: 地址
    if (musicItem.platform === localPluginName) {
        const selfUrl = (musicItem as any)?.url;
        if (typeof selfUrl === "string" && selfUrl.startsWith("file:")) {
            return fileUrlToPath(selfUrl);
        }
        const localPath = (musicItem as any)?.localPath;
        if (typeof localPath === "string" && localPath) {
            return localPath;
        }
        return null;
    }

    // 2. 已下载音乐：有 downloadData.path
    const downloaded = getInternalData<IMusic.IMusicItemInternalData>(
        musicItem,
        "downloadData",
    );
    if (downloaded?.path) {
        return downloaded.path;
    }

    return null;
}

/**
 * 探一探在线音源的总字节数。
 *
 * 优先用 Range 请求读 0-0 拿 Content-Range（只传 1 字节），
 * 服务器不支持时退回 HEAD，最后退回普通 GET 的 content-length。
 */
async function probeTotalBytes(url: string): Promise<number> {
    try {
        const res = await fetch(url, { headers: { Range: "bytes=0-0" } });
        const contentRange = res.headers.get("content-range");
        await res.arrayBuffer().catch(() => undefined);
        if (contentRange) {
            const total = Number(contentRange.split("/")[1]) || 0;
            if (total > 0) {
                return total;
            }
        }
        const len = Number(res.headers.get("content-length")) || 0;
        return len;
    } catch {
        return 0;
    }
}

/**
 * 拉取在线音源的指定字节区间。
 *
 * **必须处理服务器忽略 Range 的情况**：这时响应是 200 + 整个文件，
 * 直接把返回的字节当成片段写出去，导出的就是整首歌（而不是区间）。
 * 所以这里判断状态码：
 * - 206（Partial Content）：返回的正是要的区间，直接用
 * - 200（OK）：服务器无视了 Range，返回的是整份文件 —— 交给调用方按区间再裁一次
 */
async function fetchAudioBytes(
    url: string,
    start: number,
    end: number,
    onProgress?: (loaded: number, total: number) => void,
): Promise<{ bytes: Uint8Array; partial: boolean }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
    try {
        const res = await fetch(url, {
            headers: { Range: `bytes=${start}-${end - 1}` },
            signal: controller.signal,
        });

        if (!res.ok && res.status !== 206) {
            throw new Error(`拉取音源失败（HTTP ${res.status}）`);
        }

        const contentRange = res.headers.get("content-range");
        const total = contentRange
            ? Number(contentRange.split("/")[1]) || 0
            : Number(res.headers.get("content-length")) || 0;

        const buffer = await res.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        onProgress?.(bytes.length, total);

        // 206 才是真正按区间返回的；200 说明服务器无视了 Range
        const partial = res.status === 206;
        return { bytes, partial };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 猜测导出文件的扩展名。
 *
 * 优先看**本地文件路径**（本地音乐、已下载音乐的真实格式就在路径里），
 * 退而求其次看音源地址 —— 音源地址常常带一串随机 query，
 * 从里面猜扩展名容易猜错。
 */
export function guessExportExtension(): string {
    const localPath = resolveLocalFilePath();
    const candidates = [
        localPath ?? "",
        trackPlayer.getCurrentMediaSource()?.url ?? "",
    ];
    for (const raw of candidates) {
        const lower = raw.toLowerCase();
        for (const ext of ["mp3", "m4a", "flac", "wav", "ogg", "aac", "wma"]) {
            if (lower.includes(`.${ext}`)) {
                return ext;
            }
        }
    }
    return "mp3";
}

/**
 * 导出当前 AB 区间的音频片段。
 *
 * @param range 要导出的区间（秒）
 * @param options 指定输出路径与进度回调；不给路径则弹保存对话框
 */
export async function exportAbSegment(
    range: IAbExportRange | null | undefined,
    options?: {
        filePath?: string;
        onProgress?: (progress: IAbExportProgress) => void;
    },
): Promise<IAbExportResult> {
    const check = canExportRange(range);
    if (!check.ok) {
        return { ok: false, reason: check.reason };
    }
    const span = exportSpan(range);
    const musicItem = trackPlayer.currentMusic;
    if (!musicItem) {
        return { ok: false, reason: "no-music" };
    }

    const onProgress = options?.onProgress;

    // 先确认音源可用，再问用户存到哪 ——
    // 反过来的话，用户会先选好路径、再被告知「没有音源」，白折腾一趟。
    const localPath = resolveLocalFilePath();
    if (!localPath && !trackPlayer.getCurrentMediaSource()?.url) {
        return { ok: false, reason: "no-source" };
    }

    try {
        // 1. 目标文件路径
        const fileName = buildExportFileName(
            musicItem.title,
            musicItem.artist,
            range,
        );
        let targetPath = options?.filePath;
        if (!targetPath) {
            const result = await dialogUtil.showSaveDialog({
                defaultPath: `${fileName}.${guessExportExtension()}`,
                filters: [
                    { name: "Audio", extensions: ["mp3", "m4a", "flac", "wav", "ogg"] },
                ],
            });
            if (result.canceled || !result.filePath) {
                return { ok: false, reason: "canceled" };
            }
            targetPath = result.filePath;
        }

        // 2. 取音源字节
        let slice: Uint8Array;
        let sourceDuration: number;

        if (localPath) {
            // 本地文件：整份读进来再裁
            onProgress?.({ stage: "fetching", loaded: 0, total: 0 });
            const duration = await measureAudioDuration(localPath);
            const bytes = await readAudioFile(localPath);
            sourceDuration = duration > 0 ? duration : trackPlayer.progress.duration;

            const byteRange = computeByteRange(range, bytes.length, sourceDuration);
            if (!byteRange) {
                return { ok: false, reason: "cannot-compute-range" };
            }
            onProgress?.({
                stage: "fetching",
                loaded: bytes.length,
                total: bytes.length,
            });
            slice = bytes.subarray(
                byteRange.start,
                Math.min(byteRange.end, bytes.length),
            );
        } else {
            // 在线音源：只拉需要的那一段
            const source = trackPlayer.getCurrentMediaSource();
            if (!source?.url) {
                return { ok: false, reason: "no-source" };
            }
            const url = resolveFetchableUrl(source);
            onProgress?.({ stage: "fetching", loaded: 0, total: 0 });

            const totalBytes = await probeTotalBytes(url);
            sourceDuration = trackPlayer.progress.duration;

            const byteRange = computeByteRange(
                range,
                totalBytes,
                sourceDuration,
            );
            if (!byteRange) {
                return { ok: false, reason: "cannot-compute-range" };
            }

            const fetched = await fetchAudioBytes(
                url,
                byteRange.start,
                byteRange.end,
                (loaded, total) => {
                    onProgress?.({ stage: "fetching", loaded, total });
                },
            );

            if (fetched.partial) {
                // 服务器按区间返回的，拿到的就是片段本身
                slice = fetched.bytes;
            } else {
                // 服务器无视了 Range，返回的是整份文件 —— 按区间再裁一次
                const wholeRange = computeByteRange(
                    range,
                    fetched.bytes.length,
                    sourceDuration,
                );
                if (!wholeRange) {
                    return { ok: false, reason: "cannot-compute-range" };
                }
                slice = fetched.bytes.subarray(
                    wholeRange.start,
                    Math.min(wholeRange.end, fetched.bytes.length),
                );
            }
        }

        // 3. 落盘
        onProgress?.({
            stage: "writing",
            loaded: slice.length,
            total: slice.length,
        });
        await writeAudioFile(targetPath, slice);

        onProgress?.({
            stage: "done",
            loaded: slice.length,
            total: slice.length,
        });

        return {
            ok: true,
            filePath: targetPath,
            span,
            bytes: slice.length,
        };
    } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        onProgress?.({ stage: "error", loaded: 0, total: 0 });
        return { ok: false, reason: "error", error: message };
    }
}
