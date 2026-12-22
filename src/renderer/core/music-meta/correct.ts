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
    cleanArtist,
    extractTrackTitle,
    isStaleArtistSuffixMeta,
    resolveEffectiveMusic,
    splitTrailingArtist,
    type IEffectiveMusic,
} from "@renderer/core/track-title/pure.ts";
import {
    getPlayStatsSnapshot,
    rescanPlayStats,
} from "@renderer/core/play-stats";
import isLocalMusic from "@/renderer/utils/is-local-music";

import {
    getLocalArtistCandidates,
    searchOnlineArtistCandidates,
} from "./artist-candidates.ts";
import { mergeArtistCandidates } from "./artist-candidates.pure.ts";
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

/**
 * 「只提取到歌曲名」的条目：歌名已可信（提取/矫正过或已有覆盖），
 * 但歌手仍是噪声名/空且语料库没有可信候选。交给选择器让用户从候选里挑
 * （或手动输入 / 暂不填写）。
 */
export interface IPendingArtistChoice {
    musicItem: IMusic.IMusicItem;
    /** 已提取/矫正后的歌名（展示与在线搜索用） */
    title: string;
    /** 当前显示的歌手（可能是已清空的空串或原来的噪声名） */
    artist: string;
    rawTitle: string;
    rawArtist: string;
    /** 本地候选（原始文本线索 + 本地语料），同步给出，弹窗打开即可点 */
    localCandidates: string[];
    /** 写入选定歌手时要保留的其它覆盖字段（含已矫正的 title、album） */
    baseOverride: ICorrectionOverride;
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
    /** 需要用户选择歌手的条目（只提取到歌曲名） */
    pendingArtists: IPendingArtistChoice[];
}

interface IAutoCorrectAnalysis {
    decision: ICorrectionDecision;
    pending: IPendingArtistChoice | null;
}

/** 内部：一次算出矫正决策与该条目是否需要用户选歌手 */
function analyzeAutoCorrect(musicItem: IMusic.IMusicItem): IAutoCorrectAnalysis {
    const meta = getMusicMeta(musicItem);
    const rawTitle = musicItem.title;
    const rawArtist = musicItem.artist;
    const corpus = getTitleCorpus();
    /**
     * 旧版自动矫正可能把「歌名 - 歌手」整段写进了 meta.title（如
     * `he Loneliness - Babyface`）。meta 优先级最高，直接再跑一次矫正会被
     * 当成用户手改值原样返回 —— 这里识别出这类脏覆盖后，忽略 meta.title、
     * 退回**原始标题**重新提取（用户显式设置的 meta.artist 仍然保留）。
     */
    const staleMetaTitle =
        typeof meta?.title === "string" &&
        !String(meta?.artist ?? "").trim() &&
        isStaleArtistSuffixMeta(meta.title, rawTitle, rawArtist, corpus);
    /**
     * 脏覆盖的处理：用**无语料提取**从原始标题重新拿歌名与嵌入歌手，
     * 再以覆盖层自身的拆分结果补齐歌手（例如 `《Hung Up》- Madonna` 的
     * 歌手只在覆盖层里）。不查语料库是因为此刻语料库正是由这些旧 meta
     * 标题构建的，拿它来判会绕回脏标题（`he Loneliness`）。
     */
    let effective: IEffectiveMusic;
    if (staleMetaTitle) {
        const rawExt = extractTrackTitle(rawTitle, null);
        const metaSplit = splitTrailingArtist(meta?.title, corpus);
        let title = rawExt.changed
            ? rawExt.title
            : metaSplit?.title || rawTitle;
        const artist =
            cleanArtist(rawExt.artist) ||
            cleanArtist(metaSplit?.artist) ||
            cleanArtist(rawArtist);
        // 标签前缀类分支可能把 `歌名 - 歌手` 原样留下（如 `[庆典]Celebration - Madonna`），
        // 若尾段正好就是拆出的歌手，再把歌名段单独留下。
        const titleSplit = splitTrailingArtist(title, null);
        if (
            titleSplit &&
            cleanArtist(titleSplit.artist).toLowerCase() ===
                artist.toLowerCase()
        ) {
            title = titleSplit.title;
        }
        effective = {
            title: String(title ?? ""),
            artist,
            originalTitle: String(rawTitle ?? "").trim(),
            originalArtist: cleanArtist(rawArtist),
            source: rawExt.changed || metaSplit ? "extract" : "raw",
            confidence: rawExt.changed ? rawExt.confidence : 0.7,
        };
    } else {
        effective = resolveEffectiveMusic(rawTitle, rawArtist, {
            // 显式动作强制开启；语料库与 meta 仍然照常参与
            enabled: true,
            metaTitle: meta?.title,
            metaArtist: meta?.artist,
            corpus,
        });
    }

    // 噪声歌手/空歌手判定：歌名可信 + 原歌手是噪声名或空 + 语料确实没给出
    // 可信歌手 + 用户没手动改过歌手。四者同时满足即「只提取到歌曲名」：
    // 既清空原来的噪声歌手，也把条目交给选择器给用户挑候选。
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
    // meta 命中会跳过语料查询：若用户只设了标题（或历史矫正只写了标题），
    // effective.artist 会回退成噪声原值，即使语料里明明有可信歌手。
    // 这里补一次语料歌手，让这类条目也能像普通语料命中一样被自动填上，
    // 而不是留着噪声歌手或误弹选择器。
    const suggestedArtist =
        !userSetArtist &&
        artistScore(effective.artist, effective.title) < 0.8 &&
        corpusArtist
            ? corpusArtist
            : effective.artist;
    const needsArtistChoice = !!(
        titleTrusted &&
        !userSetArtist &&
        artistIsNoise &&
        !corpusArtist && // 语料没有可信替代歌手
        effective.title
    );

    const decision = decideMusicMetaCorrection({
        rawTitle,
        rawArtist,
        effectiveTitle: effective.title,
        effectiveArtist: suggestedArtist,
        existing: meta
            ? {
                title: meta.title,
                artist: meta.artist,
                album: meta.album,
            }
            : null,
        clearNoiseArtist: needsArtistChoice,
    });

    if (!needsArtistChoice) {
        return { decision, pending: null };
    }

    const baseOverride: ICorrectionOverride = decision.override
        ? { ...decision.override }
        : {
            ...(meta?.title !== undefined ? { title: meta.title } : {}),
            ...(meta?.artist !== undefined ? { artist: meta.artist } : {}),
            ...(meta?.album !== undefined ? { album: meta.album } : {}),
        };
    const title = String(effective.title || rawTitle || "");
    return {
        decision,
        pending: {
            musicItem,
            title,
            artist:
                meta?.artist !== undefined
                    ? String(meta.artist ?? "")
                    : String(rawArtist ?? ""),
            rawTitle: String(rawTitle ?? ""),
            rawArtist: String(rawArtist ?? ""),
            localCandidates: getLocalArtistCandidates(
                rawTitle,
                rawArtist,
                title,
            ),
            baseOverride,
        },
    };
}

/** 只读：算出一首歌的矫正决策，不写盘 */
export function decideAutoCorrect(
    musicItem: IMusic.IMusicItem,
): ICorrectionDecision {
    return analyzeAutoCorrect(musicItem).decision;
}

/**
 * 应用用户在选择器里选定的歌手（含手动输入）。只对选了歌手的条目写盘；
 * 选「暂不填写」的条目不写——噪声歌手在矫正阶段已被清空，保持清空状态。
 */
export async function applyArtistChoices(
    choices: Array<{ musicItem: IMusic.IMusicItem; override: ICorrectionOverride }>,
): Promise<void> {
    if (!choices.length) {
        return;
    }
    await setMusicMetaBatch(choices);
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
        pendingArtists: [],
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
        const { decision, pending } = analyzeAutoCorrect(musicItem);
        if (pending) {
            result.pendingArtists.push(pending);
        }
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
    /** 只读：候选歌手（本地线索 + 在线搜索），供真机验收核对候选来源 */
    artistCandidates(
        item: IBridgeItem,
    ): Promise<{ local: string[]; online: string[]; merged: string[] }>;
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
        async artistCandidates(item) {
            const musicItem = asMusicItem(item);
            const meta = getMusicMeta(musicItem);
            const effective = resolveEffectiveMusic(
                musicItem.title,
                musicItem.artist,
                {
                    enabled: true,
                    metaTitle: meta?.title,
                    metaArtist: meta?.artist,
                    corpus: getTitleCorpus(),
                },
            );
            const title = String(effective.title || musicItem.title || "");
            const local = getLocalArtistCandidates(
                musicItem.title,
                musicItem.artist,
                title,
            );
            const online = await searchOnlineArtistCandidates(title);
            return {
                local,
                online,
                merged: mergeArtistCandidates(local, online),
            };
        },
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
