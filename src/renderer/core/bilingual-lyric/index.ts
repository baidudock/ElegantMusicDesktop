/**
 * 「自动匹配双语字幕」装配层。
 *
 * 详情页里插件只给了单语 LRC 时，用已装插件里的歌词候选找一份双语版本，
 * 把翻译按时间轴对齐后交给 trackPlayer.applyLyricText —— 与「搜索歌词」、
 * 「智能歌词」共用同一个歌词出口，不写盘、不建立歌词关联、不碰音频链路。
 *
 * 复用 core/smart-lyric 的候选搜索与「双语优先」评分，只补上
 * 「已经有原文、只缺翻译」这一段之前没覆盖的自动匹配路径。
 */

import AppConfig from "@shared/app-config/renderer";
import { i18n } from "@/shared/i18n/renderer";
import { isBilingualLyric } from "@/common/lyric-util";
import { getMediaPrimaryKey } from "@/common/media-util";
import PluginManager from "@shared/plugin-manager/renderer";
import trackPlayer from "@renderer/core/track-player";
import { setUserPreference } from "@/renderer/utils/user-perference";
import {
    checkCandidateLyrics,
    getCandidateKey,
    searchLyricCandidates,
    type ISmartLyricCandidate,
} from "@renderer/core/smart-lyric";

import {
    alignTranslation,
    decideBilingualMatch,
    type IBilingualDecision,
} from "./pure.ts";

export type IBilingualMatchStatus =
    | "disabled"
    | "already"
    | "matched"
    | "notfound"
    | "busy";

export interface IBilingualMatchResult {
    status: IBilingualMatchStatus;
    kind?: "attach" | "replace";
    /** 匹配到的候选来源（平台@id） */
    source?: string;
    alignedCount?: number;
    reason?: string;
}

/** 一次匹配最多检查多少个候选的歌词，避免请求风暴 */
const maxCandidateCheck = 8;

/** 会话内已经试过且没找到的歌曲，不重复请求；手动重试会清掉 */
const tried = new Set<string>();
/** 同一首歌的并发匹配合并成一次 */
const inFlight = new Map<string, Promise<IBilingualMatchResult>>();

function isEnabled(): boolean {
    return AppConfig.getConfig("lyric.bilingual.autoMatch") !== false;
}

/** 当前歌词源文本（LyricParser 导出的带时间戳 LRC） */
function currentRawLrc(rawLrc?: string): string {
    if (rawLrc !== undefined) {
        return rawLrc;
    }
    const parser = trackPlayer.lyric?.parser;
    return parser ? parser.toString({ type: "raw" }) : "";
}

function currentHasTranslation(): boolean {
    return !!trackPlayer.lyric?.parser?.hasTranslation;
}

async function fetchCandidateLyric(
    candidate: ISmartLyricCandidate,
): Promise<ILyric.ILyricSource | null> {
    try {
        const plugin = PluginManager.getPluginByHash(candidate.pluginHash);
        if (!plugin) {
            return null;
        }
        const source = await PluginManager.callPluginDelegateMethod(
            plugin,
            "getLyric",
            candidate.item,
        );
        return source ?? null;
    } catch {
        return null;
    }
}

/** 应用决策结果：attach 只补翻译，replace 换整份双语正文 */
function applyDecision(
    musicItem: IMusic.IMusicItem,
    rawLrc: string,
    decision: IBilingualDecision,
): number {
    if (decision.kind === "replace" && decision.rawLrc) {
        trackPlayer.applyLyricText(musicItem, decision.rawLrc);
        return decision.alignedCount;
    }
    if (decision.kind === "attach" && decision.translation) {
        trackPlayer.applyLyricText(musicItem, rawLrc, decision.translation);
        // 自动匹配成功后把翻译直接亮出来，不然用户看不到双语效果
        setUserPreference("showTranslation", true);
        return decision.alignedCount;
    }
    return 0;
}

/**
 * 自动匹配双语字幕。
 *
 * @param musicItem 当前歌曲（不传则用播放器当前曲目）
 * @param parser 当前歌词解析器（不传则读播放器当前歌词），用于取原文与判双语
 * @param force 手动重试时跳过会话内的「已试过」去重
 */
export async function autoMatchBilingualLyric(
    musicItem?: IMusic.IMusicItem | null,
    parser?: { toString: (options?: { type?: "raw" | "translation" }) => string; hasTranslation?: boolean } | null,
    force = false,
    rawLrcOverride?: string,
): Promise<IBilingualMatchResult> {
    const item = musicItem ?? trackPlayer.currentMusic;
    if (!item) {
        return { status: "notfound", reason: "no-music" };
    }
    if (!isEnabled()) {
        return { status: "disabled" };
    }
    const key = getMediaPrimaryKey(item);
    const rawLrc = currentRawLrc(rawLrcOverride ?? parser?.toString({ type: "raw" }));
    const hasTranslation = parser
        ? !!parser.hasTranslation
        : currentHasTranslation();
    if (isBilingualLyric(rawLrc, hasTranslation ? "present" : "")) {
        return { status: "already" };
    }
    if (!rawLrc.trim()) {
        return { status: "notfound", reason: "no-lyric" };
    }

    if (force) {
        tried.delete(key);
    } else if (tried.has(key)) {
        return { status: "notfound", reason: "already-tried" };
    }
    const running = inFlight.get(key);
    if (running) {
        return { ...(await running), status: "busy" };
    }

    const task = (async (): Promise<IBilingualMatchResult> => {
        try {
            const threshold =
                AppConfig.getConfig("lyric.smartSearch.autoApplyThreshold") ?? 0.8;
            const candidates = await searchLyricCandidates(item, {
                stopWhenScore: threshold,
            });
            if (!candidates.length) {
                return { status: "notfound", reason: "no-candidate" };
            }
            // 只检查确实有歌词的候选，避免对着空结果反复发请求
            const usable = await checkCandidateLyrics(candidates, maxCandidateCheck);
            const targets = candidates
                .filter((it) => usable.get(getCandidateKey(it)))
                .sort((a, b) => Number(!!b.bilingual) - Number(!!a.bilingual) || b.score - a.score)
                .slice(0, maxCandidateCheck);
            for (const candidate of targets) {
                const source = await fetchCandidateLyric(candidate);
                if (!source) {
                    continue;
                }
                const decision = decideBilingualMatch(
                    rawLrc,
                    hasTranslation ? "present" : "",
                    source.rawLrc,
                    source.translation,
                );
                if (decision.kind === "skip") {
                    continue;
                }
                if (!trackPlayer.isCurrentMusic(item)) {
                    return { status: "notfound", reason: "music-changed" };
                }
                const count = applyDecision(item, rawLrc, decision);
                return {
                    status: "matched",
                    kind: decision.kind,
                    source: getCandidateKey(candidate),
                    alignedCount: count,
                    reason: decision.reason,
                };
            }
            tried.add(key);
            return { status: "notfound", reason: "no-bilingual-candidate" };
        } finally {
            inFlight.delete(key);
        }
    })();
    inFlight.set(key, task);
    return await task;
}

const BILINGUAL_BRIDGE = "__elegantMusicBilingual";

export interface IBilingualBridge {
    enabled(): boolean;
    /** 只读预演决策 */
    decide(
        raw: string,
        hasTranslation: boolean,
        candidateRaw: string,
        candidateTranslation: string,
    ): IBilingualDecision;
    /** 只读：把一份翻译按时间轴对齐（不写盘、不改歌词） */
    align(raw: string, translation: string): string;
    /**
     * 仅供 CDP 真机验收：用可控素材走产品同一出口 applyLyricText，
     * 验证详情页双语渲染；只改当前实例内存里的歌词。
     */
    applyAligned(raw: string, translation: string): {
        ok: boolean;
        count: number;
        hasTranslation: boolean;
    };
    /** 手动触发一次真实自动匹配 */
    run(force?: boolean): Promise<IBilingualMatchResult>;
    /** 三语文案落地检查 */
    label(): string;
    /** 清掉会话内的去重标记 */
    reset(): void;
}

export function installBilingualBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[BILINGUAL_BRIDGE]) {
        return false;
    }
    const api: IBilingualBridge = {
        enabled: () => isEnabled(),
        decide: (raw, hasTranslation, candidateRaw, candidateTranslation) =>
            decideBilingualMatch(
                raw,
                hasTranslation ? "present" : "",
                candidateRaw,
                candidateTranslation,
            ),
        align: (raw, translation) => alignTranslation(raw, translation),
        applyAligned(raw, translation) {
            const item = trackPlayer.currentMusic;
            if (!item) {
                return { ok: false, count: 0, hasTranslation: false };
            }
            const aligned = alignTranslation(raw, translation);
            if (!aligned) {
                return { ok: false, count: 0, hasTranslation: false };
            }
            trackPlayer.applyLyricText(item, raw, aligned);
            setUserPreference("showTranslation", true);
            return {
                ok: true,
                count: aligned.split("\n").length,
                hasTranslation: !!trackPlayer.lyric?.parser?.hasTranslation,
            };
        },
        run: (force = false) => autoMatchBilingualLyric(null, null, force),
        label: () => i18n.t("music_detail.auto_bilingual") as string,
        reset: () => tried.clear(),
    };
    Object.defineProperty(root, BILINGUAL_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
