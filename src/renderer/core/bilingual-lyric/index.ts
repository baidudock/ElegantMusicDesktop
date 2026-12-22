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
import { linkLyricText } from "@renderer/core/link-lyric";
import { setUserPreference } from "@/renderer/utils/user-perference";
import {
    checkCandidateLyrics,
    defaultGoodScore,
    getCandidateKey,
    searchLyricCandidates,
    type ISmartLyricCandidate,
} from "@renderer/core/smart-lyric";

import {
    alignTranslation,
    decideBilingualMatch,
    decideNeteaseLyric,
    hasTranslationText,
    isNeteasePlatform,
    rankBilingualCandidate,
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
    const parser = trackPlayer.lyric?.parser;
    if (!parser?.hasTranslation) {
        return false;
    }
    // LyricParser 只要拿到非空的 translation 字段就会置 hasTranslation，
    // 但网易云对没有翻译的歌也会返回「只有时间戳」的 tlyric。
    // 这里再验一遍译文里确实有文字，否则视为没有翻译。
    return hasTranslationText(parser.toString({ type: "translation" }));
}

async function fetchCandidateLyric(
    candidate: ISmartLyricCandidate,
): Promise<ILyric.ILyricSource | null> {
    // 探测阶段（checkCandidateLyrics）已经取过这份歌词，直接复用，
    // 不再对同一候选重复发一次插件 getLyric 请求
    if (candidate.lyricSource) {
        return candidate.lyricSource;
    }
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

/**
 * 候选的来源平台名。
 *
 * 聚合类插件（歌词聚合）把多个平台合并成一个平台名，
 * 但候选条目里仍带着它自己的 platform —— 优先取条目的，
 * 拿不到再退回插件声明的平台。
 */
function getCandidatePlatform(
    candidate: ISmartLyricCandidate,
): string | undefined {
    const fromItem = (candidate.item as { platform?: string } | undefined)
        ?.platform;
    if (fromItem) {
        return fromItem;
    }
    const plugin = PluginManager.getPluginByHash(candidate.pluginHash);
    return plugin?.platform ?? candidate.platform;
}

/** 应用决策结果：attach 只补翻译，replace 换整份双语正文 */
function applyDecision(
    musicItem: IMusic.IMusicItem,
    rawLrc: string,
    decision: IBilingualDecision,
): number {
    if (decision.kind === "replace" && decision.rawLrc) {
        // 整份换成搜来的歌词时，把它自带的译文一起交给 LyricParser ——
        // 原文与译文是同一来源的同一套时间轴，天生对齐。
        trackPlayer.applyLyricText(musicItem, decision.rawLrc, decision.translation);
        if (decision.translation) {
            setUserPreference("showTranslation", true);
        }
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
 * 应用匹配结果，并把实际生效的歌词文本固定下来。
 *
 * linkLyricText 把「原文 + 译文」写进歌曲的 internalData；trackPlayer 加载
 * 歌词时优先读这份关联文本，所以下次打开同一首歌直接就是双语，
 * 不会再次走自动匹配（入口的 isBilingualLyric 也会直接返回 already）。
 *
 * 边界：linkLyricText 只对已入库歌曲落盘；未入库的歌曲只进进程内 LRU 缓存。
 */
async function applyAndPersistDecision(
    musicItem: IMusic.IMusicItem,
    rawLrc: string,
    decision: IBilingualDecision,
): Promise<number> {
    const count = applyDecision(musicItem, rawLrc, decision);
    const appliedRaw =
        decision.kind === "replace" && decision.rawLrc
            ? decision.rawLrc
            : rawLrc;
    await linkLyricText(musicItem, {
        rawLrc: appliedRaw,
        translation: decision.translation,
    });
    return count;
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
    // 译文要验过「确实有文字」才算数：
    // 网易云对没有翻译的歌也会返回只有时间戳的 tlyric，
    // 直接按 hasTranslation 判会把这类歌误认成「已经是双语」，
    // 于是自动匹配直接提前退出，再也找不到真正的双语版本。
    const currentTranslation = parser
        ? parser.toString({ type: "translation" })
        : trackPlayer.lyric?.parser?.toString({ type: "translation" }) ?? "";
    const hasTranslation = parser
        ? !!parser.hasTranslation && hasTranslationText(currentTranslation)
        : currentHasTranslation();
    if (isBilingualLyric(rawLrc, hasTranslation ? currentTranslation : "")) {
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
            // 保底策略：优先只在网易系插件里搜歌词。
            // 用户手工匹配时选网易基本都是双语，实测命中率远高于多来源混搜。
            // 没有网易系插件时退回全部插件，算法本身照常工作。
            const allPlugins = PluginManager.getSearchablePlugins();
            const neteaseHashes = allPlugins
                .filter((plugin) => isNeteasePlatform(plugin.platform))
                .map((plugin) => plugin.hash);
            const onlyNetease = neteaseHashes.length > 0;

            const candidates = await searchLyricCandidates(item, {
                ...(onlyNetease ? { pluginHashes: neteaseHashes } : {}),
                // 启用搜索层已有的早停：拿到高分且确实双语的候选就不再
                // 继续跑后面的检索词与第二页，这是本次提速的大头
                stopWhenScore: defaultGoodScore,
                requireBilingual: true,
            });
            if (!candidates.length) {
                return { status: "notfound", reason: "no-candidate" };
            }
            // 只检查确实有歌词的候选，避免对着空结果反复发请求
            const usable = await checkCandidateLyrics(candidates, maxCandidateCheck);
            const targets = candidates
                .filter((it) => usable.get(getCandidateKey(it)))
                .sort((a, b) => {
                    // 探测阶段已经确认哪些候选是双语（pickLyricSource 顺手标记），
                    // 把真正会命中的候选项前移；此前这里传空文本重算，标记恒为 false
                    const ba = a.bilingual === true ? 1 : 0;
                    const bb = b.bilingual === true ? 1 : 0;
                    if (bb !== ba) {
                        return bb - ba;
                    }
                    // 网易来源排在最前，其次按匹配得分
                    const pa = rankBilingualCandidate({
                        platform: getCandidatePlatform(a),
                        translation: "",
                        rawLrc: "",
                    });
                    const pb = rankBilingualCandidate({
                        platform: getCandidatePlatform(b),
                        translation: "",
                        rawLrc: "",
                    });
                    return pb.priority - pa.priority || b.score - a.score;
                })
                .slice(0, maxCandidateCheck);

            // 第一轮：整份采用搜来的（网易）歌词。原文与译文时间轴天生一致，
            // 不再做跨音源时间轴对齐——那正是旧算法「有时候失效」的根因。
            // 同时传入当前歌词做同曲跨度校验，挡掉明显错配的双语歌词。
            //
            // 跨度只当兜底：若一份候选「仅是跨度不合」被拒，先记下来；
            // 万一所有双语候选都栽在跨度上，就退回采用第一份，保证命中率不降。
            let spanRejected: {
                candidate: ISmartLyricCandidate;
                decision: IBilingualDecision;
            } | null = null;
            for (const candidate of targets) {
                const source = await fetchCandidateLyric(candidate);
                if (!source) {
                    continue;
                }
                const decision = decideNeteaseLyric(
                    source.rawLrc,
                    source.translation,
                    rawLrc,
                );
                if (decision.kind === "skip") {
                    if (decision.reason === "netease-span-mismatch") {
                        spanRejected ??= {
                            candidate,
                            // 重算一份不带跨度校验的决策，供最终兜底使用
                            decision: decideNeteaseLyric(
                                source.rawLrc,
                                source.translation,
                            ),
                        };
                    }
                    continue;
                }
                if (!trackPlayer.isCurrentMusic(item)) {
                    return { status: "notfound", reason: "music-changed" };
                }
                const count = await applyAndPersistDecision(item, rawLrc, decision);
                return {
                    status: "matched",
                    kind: decision.kind,
                    source: getCandidateKey(candidate),
                    alignedCount: count,
                    reason: decision.reason,
                };
            }

            // 兜底：所有双语候选都只因跨度不合被拒时，采用第一份。
            // 跨度只是参考指标，不能因为阈值偏紧反而让用户看不到双语。
            if (spanRejected && trackPlayer.isCurrentMusic(item)) {
                const { candidate, decision } = spanRejected;
                // spanRejected 只记录「双语、仅因跨度被拒」的候选，重算后必为 replace；
                // 这里显式收窄类型，避免决策结构继续演进时被绕过。
                if (decision.kind === "skip") {
                    tried.add(key);
                    return { status: "notfound", reason: "no-bilingual-candidate" };
                }
                const count = await applyAndPersistDecision(item, rawLrc, decision);
                return {
                    status: "matched",
                    kind: decision.kind,
                    source: getCandidateKey(candidate),
                    alignedCount: count,
                    reason: `${decision.reason}-span-fallback`,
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
    /**
     * 只读预演决策。
     * currentTranslation 传真实译文文本（不是布尔哨兵），
     * 这样伪翻译（只有时间戳没有文字）也能被真实地检验。
     */
    decide(
        raw: string,
        currentTranslation: string,
        candidateRaw: string,
        candidateTranslation: string,
    ): IBilingualDecision;
    /**
     * 只读预演保底决策：整份采用一份搜来的（网易）歌词。
     * 有独立真译文或正文双语时返回 replace（带原文 + 译文），否则 skip。
     * currentRaw 可选：传入时额外做同曲跨度校验，错配时返回
     * reason = "netease-span-mismatch"。
     */
    decideNetease(
        candidateRaw: string,
        candidateTranslation: string,
        currentRaw?: string,
    ): IBilingualDecision;
    /** 只读：把一份翻译按时间轴对齐（不写盘、不改歌词） */
    align(raw: string, translation: string): string;
    /**
     * 只读：这份翻译字段里是否真的有译文。
     * 网易云对没有翻译的歌也会返回只有时间戳的 tlyric，
     * 那种「伪翻译」不能当成译文。
     */
    hasTranslation(translation: string): boolean;
    /**
     * 只读：候选来源的双语价值排序。
     * 网易云来源优先 —— 实测双语歌词绝大多数出自这里。
     */
    rank(platform: string, translation: string, rawLrc: string): {
        netease: boolean;
        hasTranslation: boolean;
        inlineBilingual: boolean;
        priority: number;
    };
    /**
     * 仅供 CDP 真机验收：用可控素材走产品同一出口 applyLyricText，
     * 验证详情页双语渲染；只改当前实例内存里的歌词。
     */
    applyAligned(raw: string, translation: string): {
        ok: boolean;
        count: number;
        hasTranslation: boolean;
    };
    /**
     * 仅供 CDP 真机验收：走产品同一出口整份替换歌词（新保底算法路径），
     * 验证网易原文 + 自带译文能直接渲染成双语。只改当前实例内存里的歌词。
     */
    applyNetease(raw: string, translation: string): {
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
        decide: (raw, currentTranslation, candidateRaw, candidateTranslation) =>
            decideBilingualMatch(
                raw,
                currentTranslation,
                candidateRaw,
                candidateTranslation,
            ),
        decideNetease: (candidateRaw, candidateTranslation, currentRaw) =>
            decideNeteaseLyric(candidateRaw, candidateTranslation, currentRaw),
        align: (raw, translation) => alignTranslation(raw, translation),
        hasTranslation: (translation) => hasTranslationText(translation),
        rank: (platform, translation, rawLrc) =>
            rankBilingualCandidate({ platform, translation, rawLrc }),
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
        applyNetease(raw, translation) {
            const item = trackPlayer.currentMusic;
            if (!item) {
                return { ok: false, count: 0, hasTranslation: false };
            }
            const decision = decideNeteaseLyric(raw, translation);
            if (decision.kind !== "replace" || !decision.rawLrc) {
                return { ok: false, count: 0, hasTranslation: false };
            }
            applyDecision(item, currentRawLrc(), decision);
            return {
                ok: true,
                count: decision.alignedCount,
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
