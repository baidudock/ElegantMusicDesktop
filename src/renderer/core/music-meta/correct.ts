/**
 * 「自动矫正歌曲名 / 歌手」装配层。
 *
 * 右键菜单是显式动作，因此**不受设置页智能歌名提取开关影响**：
 * 用歌单语料库 + 标题清洗规则算出建议值，交给纯模块决策，
 * 再把完整覆盖写进 music-meta。原始条目、插件数据、歌单文件一字不改，
 * 可在「编辑歌曲信息」里恢复。
 *
 * 与播放栏的关系：播放栏/播放统计用的是同一套 resolveEffectiveMusic，
 * 写盘后 meta 优先级最高，所以矫正结果在列表、标题栏、统计里完全一致。
 */

import { i18n } from "@/shared/i18n/renderer";
import { getMediaPrimaryKey } from "@/common/media-util";
import { getMusicMeta, setMusicMetaBatch } from "@/renderer/core/music-meta";
import { exportAllSheetDetails } from "@renderer/core/music-sheet/frontend";
import {
    corpusArtistFor,
    getTitleCorpus,
    refreshTitleCorpus,
} from "@renderer/core/track-title";
import {
    artistScore,
    resolveEffectiveMusic,
} from "@renderer/core/track-title/pure.ts";
import {
    getPlayStatsSnapshot,
    rescanPlayStats,
} from "@renderer/core/play-stats";
import isLocalMusic from "@/renderer/utils/is-local-music";

import {
    decideMusicMetaCorrection,
    type ICorrectionDecision,
    type ICorrectionOverride,
} from "./correct.pure.ts";
import type { IStatsRebuildResult } from "@renderer/core/play-stats/pure.ts";

export interface IAutoCorrectExample {
    rawTitle: string;
    title: string;
    rawArtist: string;
    artist: string;
}

export interface IAutoCorrectResult {
    /** 输入条目数 */
    total: number;
    /** 实际写盘的条目数 */
    corrected: number;
    /** 无需改动的条目数 */
    unchanged: number;
    titleCount: number;
    artistCount: number;
    /** 最多 3 条样例，供验收脚本核对 */
    examples: IAutoCorrectExample[];
}

/** 只读：算出一首歌的矫正决策，不写盘 */
export function decideAutoCorrect(
    musicItem: IMusic.IMusicItem,
): ICorrectionDecision {
    const meta = getMusicMeta(musicItem);
    const rawTitle = musicItem.title;
    const rawArtist = musicItem.artist;
    const effective = resolveEffectiveMusic(rawTitle, rawArtist, {
        // 显式动作强制开启；语料库与 meta 仍然照常参与
        enabled: true,
        metaTitle: meta?.title,
        metaArtist: meta?.artist,
        corpus: getTitleCorpus(),
    });

    // 噪声歌手清空判定：歌名可信 + 原歌手是噪声名 + 语料确实没给出可信歌手 +
    // 用户没手动改过歌手。四者同时满足才清空。
    // 注意：resolveEffectiveMusic 在 meta 命中时不再查语料，所以「语料有无干净
    // 歌手」必须单独用 corpusArtistFor 查，不能看 effective.artist（它会回退原值）。
    // 全库矫正数据源已套用 meta，历史矫正过的条目 rawTitle 就是干净歌名，
    // 此时靠 source==="meta" 识别歌名可信，不能只看 title 是否变化。
    const titleTrusted =
        effective.source === "meta" ||
        (!!effective.title && effective.title !== String(rawTitle ?? ""));
    const artistIsNoise = artistScore(rawArtist, effective.title) < 0.8;
    const corpusArtist = corpusArtistFor(effective.title || rawTitle);
    const userSetArtist = typeof meta?.artist === "string" && meta.artist.trim() !== "";
    const clearNoiseArtist = !!(
        titleTrusted &&
        !userSetArtist &&
        artistIsNoise &&
        !corpusArtist // 语料没有可信替代歌手
    );

    return decideMusicMetaCorrection({
        rawTitle,
        rawArtist,
        effectiveTitle: effective.title,
        effectiveArtist: effective.artist,
        existing: meta
            ? {
                title: meta.title,
                artist: meta.artist,
                album: meta.album,
            }
            : null,
        clearNoiseArtist,
    });
}

/** 批量自动矫正：决策 → 一次写盘 → 一次通知 */
export async function autoCorrectMusicMeta(
    musicItems: IMusic.IMusicItem[],
): Promise<IAutoCorrectResult> {
    const result: IAutoCorrectResult = {
        total: musicItems.length,
        corrected: 0,
        unchanged: 0,
        titleCount: 0,
        artistCount: 0,
        examples: [],
    };
    const entries: Array<{
        musicItem: IMusic.IMusicItem;
        override: ICorrectionOverride;
    }> = [];

    for (const musicItem of musicItems) {
        if (!musicItem?.platform || !musicItem?.id) {
            result.unchanged++;
            continue;
        }
        const decision = decideAutoCorrect(musicItem);
        if (!decision.override) {
            result.unchanged++;
            continue;
        }
        entries.push({ musicItem, override: decision.override });
        result.corrected++;
        if (decision.changedFields.includes("title")) {
            result.titleCount++;
        }
        if (decision.changedFields.includes("artist")) {
            result.artistCount++;
        }
        if (result.examples.length < 3) {
            result.examples.push({
                rawTitle: String(musicItem.title ?? ""),
                title: decision.override.title ?? String(musicItem.title ?? ""),
                rawArtist: String(musicItem.artist ?? ""),
                artist: decision.override.artist ?? String(musicItem.artist ?? ""),
            });
        }
    }

    if (entries.length) {
        await setMusicMetaBatch(entries);
    }
    return result;
}

export interface IFullCorrectResult extends IAutoCorrectResult {
    /** 扫描到的歌单数量 */
    sheets: number;
    /** 去重后的待处理曲目数 */
    uniqueTracks: number;
}

/**
 * 全库矫正：摊平所有歌单详情 → 按 platform@id 去重 → 排除本地音乐
 * （本地音乐歌名来自文件名，交给用户自己编辑更稳妥）→ 批量矫正。
 *
 * 数据源 exportAllSheetDetails 已套用 music-meta，因此：
 * - 未矫正的条目拿到原始歌名，能被正常矫正；
 * - 已矫正的条目显示值 == 建议值，decideMusicMetaCorrection 判为 unchanged，幂等。
 */
export async function autoCorrectAllSheets(): Promise<IFullCorrectResult> {
    // 语料库可能在运行期有变化，矫正前重建一次，确保歌手投票用最新数据
    await refreshTitleCorpus();

    const sheets = await exportAllSheetDetails();
    const unique = new Map<string, IMusic.IMusicItem>();
    for (const sheet of sheets) {
        const list = (sheet as { musicList?: unknown })?.musicList;
        if (!Array.isArray(list)) {
            continue;
        }
        for (const item of list) {
            if (!item || typeof item !== "object") {
                continue;
            }
            const musicItem = item as IMusic.IMusicItem;
            if (!musicItem.platform || !musicItem.id || isLocalMusic(musicItem)) {
                continue;
            }
            const key = getMediaPrimaryKey(musicItem);
            if (!unique.has(key)) {
                unique.set(key, musicItem);
            }
        }
    }

    const result = await autoCorrectMusicMeta(Array.from(unique.values()));
    return {
        ...result,
        sheets: sheets.length,
        uniqueTracks: unique.size,
    };
}

export interface IRescanAllResult {
    correct: IFullCorrectResult;
    rescan: IStatsRebuildResult | null;
}

/**
 * 全库矫正 + 重新统计：先矫正所有歌单的歌名/歌手并写盘（此时 meta 已是最新版本），
 * 再用统一口径刷新历史统计名字、合并同名记录。
 */
export async function autoCorrectAllAndRescan(): Promise<IRescanAllResult> {
    const correct = await autoCorrectAllSheets();
    const rescan = rescanPlayStats();
    return { correct, rescan };
}

const META_CORRECT_BRIDGE = "__elegantMusicMetaCorrect";

type IBridgeItem = {
    platform: string;
    id: string;
    title?: string;
    artist?: string;
    album?: string;
};

export interface IMetaCorrectBridge {
    /** 只读：预演矫正决策 */
    decide(item: IBridgeItem): ICorrectionDecision;
    /**
     * 仅供 CDP 真机验收：对给定条目跑完整装配链路（写当前实例的 userData）。
     * 隔离实例使用，不会碰入库便携版的用户数据。
     */
    run(items: IBridgeItem[]): Promise<IAutoCorrectResult>;
    /**
     * 全库矫正 + 重新统计（写当前实例 userData）。
     * 供设置页入口与 CDP 真机验收共用；隔离实例使用，不会碰入库便携版数据。
     */
    runAll(): Promise<IRescanAllResult>;
    /** 只读：当前播放统计快照，供真机核对重新统计结果 */
    statsSnapshot(): unknown;
    /** 读回某首歌的覆盖信息 */
    metaOf(item: IBridgeItem): ICorrectionOverride | null;
    /** 右键菜单项文案，用于核对三语资源落地 */
    menuLabel(): string;
}

const asMusicItem = (item: IBridgeItem) => item as IMusic.IMusicItem;

export function installMetaCorrectBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[META_CORRECT_BRIDGE]) {
        return false;
    }
    const api: IMetaCorrectBridge = {
        decide: (item) => decideAutoCorrect(asMusicItem(item)),
        run: (items) => autoCorrectMusicMeta(items.map(asMusicItem)),
        runAll: () => autoCorrectAllAndRescan(),
        statsSnapshot: () => getPlayStatsSnapshot(),
        metaOf(item) {
            const meta = getMusicMeta(asMusicItem(item));
            if (!meta) {
                return null;
            }
            return {
                title: meta.title,
                artist: meta.artist,
                album: meta.album,
            };
        },
        menuLabel: () =>
            i18n.t("music_list_context_menu.auto_correct_meta") as string,
    };
    Object.defineProperty(root, META_CORRECT_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
