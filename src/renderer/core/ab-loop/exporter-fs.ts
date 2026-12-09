/**
 * AB 片段导出的文件读写层。
 *
 * **为什么不直接 import Node 内置模块**：
 * 渲染进程的 webpack **没有把 Node 内置模块设为 external** ——
 * 在渲染进程里直接 `import fs from "fs/promises"` 会让桌面版打包报
 * 「Module not found: Can't resolve 'fs/promises'」。
 *
 * 项目既有约定是「渲染进程一律通过 preload 桥接层访问本地能力」
 * （见 `src/shared/utils/preload.ts` 的 `fs` 段）。
 * 所以本文件只调用 `fsUtil` 的桥接接口，**不 import 任何 Node 内置模块**。
 *
 * 之所以还要单独成文件（而不是直接写进 exporter.ts）：
 * 网页版没有磁盘，桥接层的实现与桌面版不同（写文件 = 触发下载），
 * 两端行为差异集中在这一个文件里，便于核对。
 *
 * 本文件只负责「读 / 写 / 量时长」三件事，
 * **不含任何裁剪判定**（那些在 export.pure.ts，零依赖可测）。
 */

import { fsUtil } from "@shared/utils/renderer";

/**
 * 读一个本地音频文件的全部字节。
 */
export async function readAudioFile(filePath: string): Promise<Uint8Array> {
    return await fsUtil.readFileBytes(filePath);
}

/**
 * 把字节写到磁盘。
 */
export async function writeAudioFile(
    filePath: string,
    bytes: Uint8Array,
): Promise<void> {
    await fsUtil.writeFileBytes(filePath, bytes);
}

/**
 * 量一个本地音频文件的时长（秒）。
 *
 * 口径与 core/downloader/verify.ts 一致：用 <audio> 读 metadata，
 * 测不出来返回 0（调用方据此决定是否改用别的时长来源）。
 */
export function measureAudioDuration(filePath: string): Promise<number> {
    return new Promise((resolve) => {
        const audio = new Audio();
        let settled = false;
        const finish = (value: number) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            audio.removeAttribute("src");
            resolve(value);
        };
        const timer = setTimeout(() => finish(0), 10000);
        audio.preload = "metadata";
        audio.onloadedmetadata = () => {
            const d = audio.duration;
            finish(isFinite(d) && d > 0 ? d : 0);
        };
        audio.onerror = () => finish(0);
        audio.src = fsUtil.addFileScheme(filePath);
    });
}

/**
 * 把 file: 地址还原成本地磁盘路径。
 */
export function fileUrlToPath(fileUrl: string): string {
    if (!fileUrl.startsWith("file:")) {
        return fileUrl;
    }
    try {
        const pathname = decodeURIComponent(new URL(fileUrl).pathname);
        // Windows 的 file:///C:/x → /C:/x → C:/x
        return /^\/[A-Za-z]:/.test(pathname)
            ? pathname.slice(1)
            : pathname;
    } catch {
        return fileUrl;
    }
}
