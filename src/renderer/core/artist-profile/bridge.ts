/**
 * 歌手档案诊断桥（只读）。
 *
 * 供 CDP 真机验收脚本检查「UP 主名误匹配」防护是否真的生效
 * （见 scripts/verify-artist-profile-guard.js）。
 *
 * 设计对齐既有的 track-title / meta-correct 等诊断桥：
 * - 只读、零写盘、零音频触碰、零订阅；
 * - 挂在 `globalThis` 的一个不可写属性上，重复安装直接返回 false。
 *
 * 暴露的接口刻意保持最小：只给验收真正需要的三件事 ——
 * 纯判定函数、真实 iTunes 检索、以及配置读取。
 */

import { searchArtist } from "./itunes.ts";
import {
    isArtistNameMatch,
    isUpOwnerNameLike,
    diceCoefficient,
} from "./match-quality.pure.ts";
import { isCachedArtistProfileValid } from "./profile-cache.pure.ts";
import { buildQueryNameCandidates } from "./query-name.pure.ts";
import AppConfig from "@shared/app-config/renderer";

/** 桥名 */
export const ARTIST_PROFILE_BRIDGE = "__mfdArtistProfileBridge";

export interface IArtistProfileBridge {
    /** UP 主 / 歌单类噪声名判定 */
    isUpOwnerNameLike(name: unknown): boolean;
    /** 检索结果名与查询名是否匹配 */
    isArtistNameMatch(resultName: unknown, queryName: unknown): boolean;
    /** 相似度原始分（诊断用） */
    similarity(resultName: unknown, queryName: unknown): number;
    /** 候选名拆分结果 */
    queryNameCandidates(name: unknown): string[];
    /** 真实调 iTunes 检索歌手（走生产代码路径，含名称校验） */
    searchArtistByName(name: string): Promise<unknown>;
    /** 当前配置的 Last.fm key 是否缺失 */
    lastFmKeyMissing(): boolean;
    /** 缓存里的歌手档案是否与查询名对得上（读路径校验） */
    isCachedArtistProfileValid(
        profile: unknown,
        queryName: unknown,
    ): boolean;
}

/**
 * 安装诊断桥。
 * @returns 是否本次真的安装（false 表示已装过）
 */
export function installArtistProfileBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[ARTIST_PROFILE_BRIDGE]) {
        return false;
    }

    const api: IArtistProfileBridge = {
        isUpOwnerNameLike,
        isArtistNameMatch,
        similarity: diceCoefficient,
        queryNameCandidates: (name) => buildQueryNameCandidates(name),
        searchArtistByName: async (name: string) => {
            const key = String(name ?? "").trim();
            if (!key) {
                return null;
            }
            try {
                const response = await fetch(
                    `https://itunes.apple.com/search?term=${encodeURIComponent(key)}` +
                        "&entity=musicArtist&limit=5&country=tw",
                );
                if (!response.ok) {
                    return null;
                }
                const data = (await response.json()) as {
                    results?: Array<{ artistName?: string }>;
                };
                // 复用生产代码的检索逻辑（含名称校验）
                const hit = await searchArtist(
                    async () => data,
                    key,
                );
                return hit ?? null;
            } catch {
                return null;
            }
        },
        lastFmKeyMissing: () =>
            !String(AppConfig.getConfig("lastfm.apiKey") ?? "").trim(),
        isCachedArtistProfileValid,
    };

    Object.defineProperty(root, ARTIST_PROFILE_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
