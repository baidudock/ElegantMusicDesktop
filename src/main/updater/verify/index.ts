import crypto from "crypto";
import fs from "fs";

import logger from "@shared/logger/main";
import {
    githubReleaseApiBase,
    githubRequestHeaders,
} from "@/common/constant";
import { requestWithFallback } from "../network";

import { extractTagFromAssetUrl, parseDigest } from "./pure";

/**
 * 更新包完整性校验的 I/O 层。
 *
 * 两件事：
 * 1. 下载过程中流式计算 SHA256 —— 不额外读一遍磁盘；
 * 2. 从 GitHub 官方 API 取资产声明的摘要 —— 期望值由主进程独立获取，
 *    不信任渲染进程传进来的任何东西。
 */

export interface IDigestLookupResult {
    /** sha256 十六进制小写 */
    hex: string;
    algorithm: string;
}

/**
 * 流式计算文件的 SHA256。
 *
 * 直接读磁盘而不是重下第二遍 —— 更新包上百 MB，多读一遍会明显拖慢。
 */
export async function hashFileSha256(filePath: string): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
        const hash = crypto.createHash("sha256");
        const stream = fs.createReadStream(filePath);
        stream.on("error", reject);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", () => resolve(hash.digest("hex")));
    });
}

/**
 * 取某个资产在 GitHub Release 上的官方摘要。
 *
 * 用 `releases/tags/<tag>` 单个查询而不是翻全量列表，
 * 少一次 API 调用也少一份流量。
 */
export async function fetchAssetDigest(
    assetUrl: string,
): Promise<IDigestLookupResult | null> {
    const tag = extractTagFromAssetUrl(assetUrl);
    if (!tag) {
        logger.logInfo("无法从资产地址解析 release tag，跳过摘要查询");
        return null;
    }
    try {
        const response = await requestWithFallback(
            (client) =>
                client.get(
                    `${githubReleaseApiBase}/tags/${encodeURIComponent(tag)}`,
                    {
                        headers: githubRequestHeaders,
                        timeout: 15000,
                    },
                ),
            "查询资产摘要",
        );
        const assets = Array.isArray(response.data?.assets)
            ? response.data.assets
            : [];
        // 按资产名匹配，而不是只信 URL —— URL 里的文件名可能与 API 不一致
        const fileName = decodeURIComponent(
            assetUrl.split(/[?#]/)[0].split("/").pop() ?? "",
        );
        const matched =
            assets.find((asset: any) => asset?.name === fileName) ??
            assets.find((asset: any) =>
                asset?.browser_download_url === assetUrl,
            );
        const spec = parseDigest(matched?.digest);
        if (!spec) {
            logger.logInfo(`资产 ${fileName} 没有可用的 sha256 摘要`);
            return null;
        }
        return { hex: spec.hex, algorithm: spec.algorithm };
    } catch (e) {
        logger.logError("查询资产摘要失败", e as Error);
        return null;
    }
}
