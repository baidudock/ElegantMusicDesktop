/**
 * 换源人工决策的纯逻辑部分。
 *
 * 从 `source-fallback/same-song-guard.ts` 拆出：
 * 那层要弹窗（依赖 React），node:test 加载不了；
 * 这里只做「候选收集 / 过滤 / 拒绝记忆」，零依赖，可单测。
 *
 * 与 `same-song.ts` 的分工：
 * - `same-song.ts` 判「是不是同一首歌」；
 * - 本文件判「哪些候选值得给用户看」「用户拍板后怎么过基础过滤」。
 */

import { normalizeDuration } from "./duration-util.ts";
import { isPreviewItem } from "../renderer/core/music-full-version/pure.ts";
import {
    isUserSelectable,
    verifySameSong,
    type ISameSongItem,
    type SameSongVerdict,
} from "./same-song.ts";

/** 交给用户决策的一个候选 */
export interface ISourceCandidate {
    /** 候选条目 */
    musicItem: IMusic.IMusicItem;
    /** 判定结论（`accept` = 确定是同一首，`confirm` = 需用户确认） */
    verdict: SameSongVerdict;
    /** 判定说明，给用户看 */
    reason: string;
    /** 歌名相似度 */
    titleScore: number;
}

/** 决策结果 */
export interface ISourceDecision {
    /** 用户选的条目；没选（或超时）时为 null */
    selected: IMusic.IMusicItem | null;
    /** 用户是否主动取消 */
    cancelled: boolean;
}

/** 等待用户决策的最长时间（毫秒）。超时按「不换」处理。 */
export const DECISION_TIMEOUT = 5 * 60 * 1000;

/** 主键：平台@id */
export function decisionKey(item?: { platform?: string | null; id?: string | null } | null): string {
    if (!item?.platform || !item?.id) {
        return "";
    }
    return `${item.platform}@${item.id}`;
}

/**
 * 收集可以交给用户决策的候选。
 *
 * 只收 `accept` 与 `confirm` 两档 —— `reject` 的明显是另一首歌，
 * 摆出来只会干扰用户（见 `isUserSelectable`）。
 */
export function collectDecidableCandidates(
    original: ISameSongItem | null | undefined,
    candidates: IMusic.IMusicItem[] | null | undefined,
): ISourceCandidate[] {
    if (!original) {
        return [];
    }
    const result: ISourceCandidate[] = [];
    for (const item of candidates ?? []) {
        if (!item) {
            continue;
        }
        const verdict = verifySameSong(original, item);
        if (!isUserSelectable(verdict)) {
            continue;
        }
        result.push({
            musicItem: item,
            verdict: verdict.verdict,
            reason: verdict.reason,
            titleScore: verdict.titleScore,
        });
    }
    return result;
}

/**
 * 用户已经拍板之后的过滤。
 *
 * 只排除「物理上不可用」的条目：就是它自己、已经试过的、试听片段顶上去也白搭。
 * **不再做同曲校验** —— 用户的选择就是最终裁决，
 * 否则 `confirm` 档的候选会被自己的校验再挡一次，用户永远选不上。
 */
export function filterDecidedCandidate(
    chosen: IMusic.IMusicItem,
    options: {
        original?: IMusic.IMusicItem | null;
        triedItemKeys?: string[];
    } = {},
): IMusic.IMusicItem | null {
    const { original, triedItemKeys = [] } = options;
    const tried = new Set(triedItemKeys);
    const originalKey = decisionKey(original);
    const chosenKey = decisionKey(chosen);
    if (!chosenKey || chosenKey === originalKey || tried.has(chosenKey)) {
        return null;
    }
    // 试听片段顶上去也白搭 —— 除非原曲本来就这么短
    const originalDuration = normalizeDuration(original?.duration);
    if (
        originalDuration !== undefined &&
        originalDuration > 60 &&
        isPreviewItem(chosen.duration, undefined)
    ) {
        return null;
    }
    return chosen;
}

/**
 * 「用户已拒绝」集合。
 *
 * 播放器的源救援有两轮重试，用户拒绝过一次就不该再弹第二次。
 * 切歌时由播放器清空。
 */
export function createDeclinedStore() {
    const declined = new Set<string>();
    return {
        has(item?: IMusic.IMusicItem | null): boolean {
            const key = decisionKey(item);
            return !!key && declined.has(key);
        },
        add(item?: IMusic.IMusicItem | null): void {
            const key = decisionKey(item);
            if (key) {
                declined.add(key);
            }
        },
        clear(): void {
            declined.clear();
        },
    };
}
