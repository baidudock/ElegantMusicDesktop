/**
 * MV 自动匹配装配层：取候选 → 纯模块评分 → 选出最佳。
 *
 * 评分逻辑在 pure.ts；这里只负责取数（插件检索 / 用户改过的歌曲信息 /
 * 校正过的时长），不弹窗、不播放、不写绑定 —— 副作用由 run.ts 统一处理，
 * 这样诊断桥可以只跑判定链路而不打扰播放器。
 *
 * 插件检索复用「找完整版」的每插件超时机制：某个音源挂住不会拖死整次匹配，
 * 超时插件按「没搜到」处理，conclusive 标记这次检索是否完整。
 */

import PluginManager from "@shared/plugin-manager/renderer";
import { getSearchKeyword, getSearchTitle } from "@/common/lyric-util";
import { getPluginSearchTimeout } from "@renderer/core/music-full-version";
import {
    isSearchConclusive,
    searchWithPerPluginTimeout,
} from "@renderer/core/music-full-version/search.ts";
import { applyMusicMeta } from "@renderer/core/music-meta";
import { getVerifiedDuration } from "@renderer/core/music-duration";
import { clearMusicMv, getMusicMv } from "@renderer/core/music-mv";
import { i18n } from "@/shared/i18n/renderer";
import { normalizeDuration } from "@/common/duration-util";
import {
    pickBestMv,
    rankMvCandidates,
    scoreMvCandidate,
    type IMvMatchScore,
    type IMvSongLike,
    type IRankedMvCandidate,
} from "./pure.ts";

export interface IMvSearchResult {
    items: IMusic.IMusicItem[];
    /** 这次检索算不算查完（有插件超时就不完整） */
    conclusive: boolean;
    pluginCount: number;
}

/**
 * 供 CDP 真机验收注入可控候选：注入后 searchMvCandidates 直接返回这些条目，
 * 不再调插件（隔离实例里没有插件，无法产生真实候选）。
 */
let seededCandidates: IMusic.IMusicItem[] | null = null;

export function seedMvCandidates(items: IMusic.IMusicItem[]): number {
    seededCandidates = Array.isArray(items) ? items.slice() : [];
    return seededCandidates.length;
}

export function clearSeededMvCandidates(): void {
    seededCandidates = null;
}

/** 匹配用的歌曲信息：套用用户改过的歌名/歌手，标题先清洗，时长优先用实测校正值 */
export function getSongForMvMatch(musicItem: IMusic.IMusicItem): IMvSongLike {
    const display = applyMusicMeta(musicItem);
    const rawTitle = display?.title ?? musicItem?.title;
    const artist = display?.artist ?? musicItem?.artist;
    const duration =
        normalizeDuration(getVerifiedDuration(musicItem)) ??
        normalizeDuration(musicItem?.duration);
    return {
        // 标题先清洗：带「(Live版)」「【无损音质】」的原始标题拿去打分，
        // 会和官方 MV 的干净标题对不上，直接搜也会带偏结果
        title: getSearchTitle(rawTitle, artist) || rawTitle,
        artist,
        duration,
    };
}

/** 向所有支持 getMusicVideoCandidates 的插件并发检索，带单插件超时 */
export async function searchMvCandidates(
    musicItem: IMusic.IMusicItem,
    keyword?: string,
): Promise<IMvSearchResult> {
    if (seededCandidates) {
        return {
            items: seededCandidates.slice(),
            conclusive: true,
            pluginCount: seededCandidates.length ? 1 : 0,
        };
    }
    const plugins = PluginManager.getSupportedPlugin("getMusicVideoCandidates");
    if (!plugins.length) {
        return { items: [], conclusive: true, pluginCount: 0 };
    }
    /**
     * 检索词：显式传入的优先；否则用清洗后的「歌名 + 歌手」。
     * 插件的「歌名 + 歌手」关键词矩阵是从 musicItem.title 拼的，
     * 标题带修饰词时矩阵里的每一项都会被污染。
     */
    const display = applyMusicMeta(musicItem);
    const cleanedTitle = getSearchTitle(
        display?.title ?? musicItem?.title,
        display?.artist ?? musicItem?.artist,
    );
    const searchKeyword =
        keyword?.trim() ||
        getSearchKeyword(
            display?.title ?? musicItem?.title,
            display?.artist ?? musicItem?.artist,
        ) ||
        undefined;
    // 给插件一份「标题已清洗」的副本，避免插件内部再拿原始标题拼关键词
    const cleanedItem =
        display?.title && cleanedTitle
            ? { ...musicItem, title: cleanedTitle }
            : musicItem;
    const requests = plugins.map((plugin) => () =>
        PluginManager.callPluginDelegateMethod(
            { platform: plugin.platform, hash: plugin.hash },
            "getMusicVideoCandidates",
            cleanedItem,
            1,
            searchKeyword,
        ),
    );
    const outcomes = await searchWithPerPluginTimeout<IMusic.IMusicItem>(
        requests,
        getPluginSearchTimeout(),
    );
    const items: IMusic.IMusicItem[] = [];
    for (const outcome of outcomes) {
        items.push(...outcome.data);
    }
    return {
        items,
        conclusive: isSearchConclusive(outcomes),
        pluginCount: plugins.length,
    };
}

export type IMvAutoMatchStatus =
    | "matched"
    | "low-confidence"
    | "empty"
    | "unsupported";

export interface IMvAutoMatchResult {
    status: IMvAutoMatchStatus;
    /** 排序后的候选（附带分数），可直接喂给候选列表展示 */
    ranked: IRankedMvCandidate<IMusic.IMusicItem>[];
    best: IRankedMvCandidate<IMusic.IMusicItem> | null;
    conclusive: boolean;
    pluginCount: number;
    song: IMvSongLike;
}

/** 只读预演：搜候选 → 打分 → 给结论，不写盘、不弹窗、不播放 */
export async function autoMatchMv(
    musicItem: IMusic.IMusicItem,
    keyword?: string,
): Promise<IMvAutoMatchResult> {
    const song = getSongForMvMatch(musicItem);
    const { items, conclusive, pluginCount } = await searchMvCandidates(
        musicItem,
        keyword,
    );
    const ranked = rankMvCandidates(song, items);
    const best = pickBestMv(ranked);
    let status: IMvAutoMatchStatus;
    if (!pluginCount) {
        status = "unsupported";
    } else if (!ranked.length) {
        status = "empty";
    } else {
        status = best ? "matched" : "low-confidence";
    }
    return { status, ranked, best, conclusive, pluginCount, song };
}

/** 由 run.ts 注册完整动作，避免 index.ts 反向依赖 UI 层 */
type IMvMatchRunner = (
    musicItem: IMusic.IMusicItem,
) => Promise<IMvAutoMatchResult | null>;
let matchRunner: IMvMatchRunner | null = null;

export function setMvMatchRunner(runner: IMvMatchRunner): void {
    matchRunner = runner;
}

const MV_MATCH_BRIDGE = "__elegantMusicMvMatch";

export interface IMvMatchBridge {
    /** 只读：指定歌曲与候选的匹配分 */
    score(
        song: IMvSongLike,
        candidate: Record<string, unknown>,
    ): IMvMatchScore;
    /** 只读：候选排行 */
    rank(
        song: IMvSongLike,
        candidates: Array<Record<string, unknown>>,
    ): IRankedMvCandidate[];
    /** 只读：取匹配用的歌曲信息（含用户改过的名字与校正时长） */
    songOf(musicItem: IMusic.IMusicItem): IMvSongLike;
    /** 只读预演自动匹配（不写盘、不播放） */
    autoMatch(musicItem: IMusic.IMusicItem): Promise<IMvAutoMatchResult>;
    /** 完整动作：命中会写绑定并播放，低置信度弹候选列表 */
    apply(musicItem: IMusic.IMusicItem): Promise<IMvAutoMatchResult | null>;
    /** 仅供 CDP 验收：注入可控候选 */
    seedCandidates(items: IMusic.IMusicItem[]): number;
    clearSeededCandidates(): void;
    /** 读回这首歌绑定的 MV */
    boundMv(musicItem: IMusic.IMusicItem): IMusic.IMusicItem | null;
    /** 仅供 CDP 验收：清除绑定，回到未匹配状态 */
    clearMv(musicItem: IMusic.IMusicItem): Promise<void>;
    /** 入口文案，用于核对三语资源落地 */
    menuLabel(): string;
}

export function installMvMatchBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[MV_MATCH_BRIDGE]) {
        return false;
    }
    const api: IMvMatchBridge = {
        score: (song, candidate) => scoreMvCandidate(song, candidate),
        rank: (song, candidates) => rankMvCandidates(song, candidates),
        songOf: (musicItem) => getSongForMvMatch(musicItem),
        autoMatch: (musicItem) => autoMatchMv(musicItem),
        apply: (musicItem) => matchRunner?.(musicItem) ?? Promise.resolve(null),
        seedCandidates: (items) => seedMvCandidates(items),
        clearSeededCandidates: () => clearSeededMvCandidates(),
        boundMv: (musicItem) => getMusicMv(musicItem),
        clearMv: (musicItem) => clearMusicMv(musicItem),
        menuLabel: () =>
            i18n.t("music_list_context_menu.auto_match_mv") as string,
    };
    Object.defineProperty(root, MV_MATCH_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
