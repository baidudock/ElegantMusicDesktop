/**
 * 换源人工决策的**编排层**：弹窗、等待、回传。
 *
 * 纯逻辑（候选收集 / 过滤 / 拒绝记忆）已拆到
 * `common/same-song-guard.pure.ts`，可脱离 React 单测。
 *
 * 背景（2026-12-19 用户报告的严重问题）：
 * 当前源播不出来时会自动跨平台搜索，搜到的候选**可能根本是另一首歌**。
 * 换源成功后新条目会被写进播放队列、写进**所有歌单**、落盘映射关系，
 * 原歌曲的歌名 / 歌手 / 专辑会被整体替代 —— 已落盘，不可逆。
 *
 * 底线（用户明确要求）：**不能改了原歌曲名。**
 */

import { showModal } from "@/renderer/components/Modal";
import {
    collectDecidableCandidates,
    createDeclinedStore,
    DECISION_TIMEOUT,
    decisionKey,
    filterDecidedCandidate,
    type ISourceCandidate,
    type ISourceDecision,
} from "@/common/same-song-guard.pure";

export {
    collectDecidableCandidates,
    DECISION_TIMEOUT,
    decisionKey,
    filterDecidedCandidate,
};
export type { ISourceCandidate, ISourceDecision };

/**
 * 决策请求的登记处。
 *
 * 弹窗组件（`Modal/templates/SourceFallbackDecision`）通过它回传选择。
 * 用模块级变量而不是 store —— 这是一次性的握手，不需要订阅。
 */
interface IPendingDecision {
    resolve: (decision: ISourceDecision) => void;
    timer: ReturnType<typeof setTimeout>;
    /** 原曲条目，用户拒绝时交给 declined.add */
    original: IMusic.IMusicItem;
}

let pending: IPendingDecision | null = null;

/**
 * 用户明确选择「不替换」的原曲。
 *
 * 播放器的源救援有两轮重试（`switchToPlayableSource`），
 * 用户已经拒绝过一次就不该再弹第二次 —— 那等于逼用户做决定。
 * 切歌时由播放器清空。
 */
const declined = createDeclinedStore();

/** 这首曲子是否已被用户拒绝过换源决策 */
export function hasDeclinedSourceDecision(
    musicItem?: IMusic.IMusicItem | null,
): boolean {
    return declined.has(musicItem);
}

/** 切歌时清空「已拒绝」记录，下一首歌可以重新弹窗 */
export function clearDeclinedSourceDecisions(): void {
    declined.clear();
}

/**
 * 弹窗回传选择。
 *
 * @param selected 用户选的条目；null 表示取消
 */
export function resolveSourceDecision(
    selected: IMusic.IMusicItem | null,
): void {
    if (!pending) {
        return;
    }
    const current = pending;
    pending = null;
    clearTimeout(current.timer);
    if (!selected) {
        declined.add(current.original);
    }
    current.resolve({
        selected,
        cancelled: !selected,
    });
}

/**
 * 弹窗让用户决定用哪个候选，并等待结果。
 *
 * 超时或用户取消都返回「不换」—— 宁可播不出来，也不能悄悄换成另一首歌。
 */
export function requestSourceDecision(
    original: IMusic.IMusicItem,
    candidates: ISourceCandidate[],
): Promise<ISourceDecision> {
    if (!candidates.length) {
        return Promise.resolve({ selected: null, cancelled: true });
    }
    // 已经在等一次决策了：把新的请求并进来不合适，直接返回不换
    if (pending) {
        return Promise.resolve({ selected: null, cancelled: true });
    }
    return new Promise<ISourceDecision>((resolve) => {
        const timer = setTimeout(() => {
            pending = null;
            declined.add(original);
            resolve({ selected: null, cancelled: true });
        }, DECISION_TIMEOUT);
        pending = { resolve, timer, original };
        showModal("SourceFallbackDecision", { original, candidates });
    });
}
