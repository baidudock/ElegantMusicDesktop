/**
 * 「自动匹配双语字幕」的判定与对齐逻辑（零依赖纯模块）。
 *
 * 详情页里常见的情况是：插件给了一份**只有原文**的 LRC，翻译按钮因此一直是灰的。
 * 这里负责把从别的来源找到的双语歌词安全地并到当前歌词上：
 *
 * - 主歌词（正在播放的这份）永远不换，只补翻译，避免时间轴整体漂移；
 * - 候选带独立翻译时，把翻译行按时间戳对齐到主歌词的时间轴上，
 *   生成 LyricParser 能直接吃的 translation LRC；
 * - 候选是「正文里中英混排」的合并式双语时，才允许整份替换。
 *
 * 对齐后的翻译行使用主歌词的**精确时间戳**，因为 LyricParser 合并翻译时
 * 要求时间戳严格相等（两指针比较），差 0.01s 都会丢掉这一行。
 */

export interface ITimedLine {
    /** 秒 */
    time: number;
    text: string;
}

export type IBilingualDecisionKind = "skip" | "attach" | "replace";

export interface IBilingualDecision {
    kind: IBilingualDecisionKind;
    /**
     * attach：保留当前原文，只给对齐后的 translation；
     * replace：整份换成候选歌词，rawLrc 必带，translation 是它自带的译文（若有）。
     */
    rawLrc?: string;
    translation?: string;
    /** 成功对上的翻译行数（整份采用时为候选歌词的时间轴行数） */
    alignedCount: number;
    reason: string;
}

/** 时间轴标签：[00:12.34] / [01:02:03] / [00:12] 都认 */
const TIME_TAG = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_TAG = /^\[[a-z]+:.*\]$/i;
const CJK_CHAR = /[\u4e00-\u9fff]/;
const LATIN_WORD = /[a-zA-Z]{2,}/;

/** 解析带时间轴的歌词文本；同一行多个时间戳会展开成多行 */
export function parseTimedLrc(raw: unknown): ITimedLine[] {
    const result: ITimedLine[] = [];
    for (const line of String(raw ?? "").split(/\r?\n/)) {
        const stamps: number[] = [];
        let match: RegExpExecArray | null;
        TIME_TAG.lastIndex = 0;
        while ((match = TIME_TAG.exec(line)) !== null) {
            const minutes = Number(match[1]);
            const seconds = Number(match[2]);
            const fraction = match[3]
                ? Number(match[3]) / 10 ** match[3].length
                : 0;
            stamps.push(minutes * 60 + seconds + fraction);
        }
        const text = line.replace(TIME_TAG, "").trim();
        if (!text || META_TAG.test(text)) {
            continue;
        }
        for (const time of stamps) {
            if (Number.isFinite(time)) {
                result.push({ time, text });
            }
        }
    }
    return result.sort((a, b) => a.time - b.time);
}

function toLrcStamp(time: number): string {
    const minutes = Math.floor(time / 60);
    const seconds = time - minutes * 60;
    return `[${String(minutes).padStart(2, "0")}:${seconds
        .toFixed(2)
        .padStart(5, "0")}]`;
}

/**
 * 分行式双语里，英文行与汉字行的数量比下限。
 * 与 src/common/lyric-util.ts 同款阈值。
 */
const bilingualLineRatioThreshold = 0.5;

/**
 * 正文里有没有中英混排（与 src/common/lyric-util.ts 同款判定）
 *
 * 分行式要求两种语言行数大致相当：网易云原文里常混着制作团队名单
 * （两行纯英文），「晴天」原文 61 行里 mixed=1、cjk=58、latin=2，
 * 按「各 ≥2 行」判会被误当成双语。
 */
function hasBilingualText(raw: unknown): boolean {
    const lines = String(raw ?? "")
        .split(/\r?\n/)
        .map((line) => line.replace(TIME_TAG, "").trim())
        .filter((line) => line && !META_TAG.test(line));
    if (!lines.length) {
        return false;
    }
    let mixed = 0;
    let cjkOnly = 0;
    let latinOnly = 0;
    for (const line of lines) {
        const hasCjk = CJK_CHAR.test(line);
        const hasLatin = LATIN_WORD.test(line);
        if (hasCjk && hasLatin) {
            mixed += 1;
        } else if (hasCjk) {
            cjkOnly += 1;
        } else if (hasLatin) {
            latinOnly += 1;
        }
    }
    if (mixed >= 2) {
        return true;
    }
    if (latinOnly < 2 || cjkOnly < 2) {
        return false;
    }
    const smaller = Math.min(latinOnly, cjkOnly);
    const larger = Math.max(latinOnly, cjkOnly);
    return smaller / larger >= bilingualLineRatioThreshold;
}

/**
 * 把候选翻译对齐到主歌词时间轴，返回可直接作为 LyricParser translation 的 LRC 文本。
 *
 * - 候选翻译带时间轴：就近匹配未使用的行，超过容差就丢弃；
 * - 候选翻译没有时间轴：按行序依次对应主歌词行；
 * - 一行都对不上时返回空串（调用方按「没找到双语」处理）。
 */
export function alignTranslation(
    mainRaw: unknown,
    translation: unknown,
    toleranceSec = 0.4,
): string {
    const main = parseTimedLrc(mainRaw);
    if (!main.length) {
        return "";
    }
    const tolerance = Math.max(0, Math.min(2, toleranceSec));
    const trans = parseTimedLrc(translation);
    const output: string[] = [];

    if (trans.length) {
        const used = new Set<number>();
        for (const line of main) {
            let bestIndex = -1;
            let bestDelta = Infinity;
            for (let i = 0; i < trans.length; i++) {
                if (used.has(i)) {
                    continue;
                }
                const delta = Math.abs(trans[i].time - line.time);
                if (delta < bestDelta) {
                    bestDelta = delta;
                    bestIndex = i;
                }
            }
            if (bestIndex >= 0 && bestDelta <= tolerance) {
                used.add(bestIndex);
                output.push(`${toLrcStamp(line.time)} ${trans[bestIndex].text}`);
            }
        }
    } else {
        const plain = String(translation ?? "")
            .split(/\r?\n/)
            .map((line) => line.replace(TIME_TAG, "").trim())
            .filter((line) => line && !META_TAG.test(line));
        main.forEach((line, index) => {
            if (plain[index]) {
                output.push(`${toLrcStamp(line.time)} ${plain[index]}`);
            }
        });
    }
    return output.join("\n");
}

/**
 * 决定当前歌词与一份候选歌词之间该如何合成双语。
 *
 * 优先级：当前已双语不动 > 候选有独立翻译则补翻译 > 候选是合并式双语则替换 > 跳过。
 * 补翻译要求至少对上 30% 的主歌词行（且不少于 2 行），避免把别的歌的翻译贴上来。
 */
export function decideBilingualMatch(
    currentRaw: unknown,
    currentTranslation: unknown,
    candidateRaw: unknown,
    candidateTranslation: unknown,
    toleranceSec = 0.4,
): IBilingualDecision {
    const raw = String(currentRaw ?? "");
    if (hasTranslationText(currentTranslation) || hasBilingualText(raw)) {
        return {
            kind: "skip",
            alignedCount: 0,
            reason: "already-bilingual",
        };
    }
    const main = parseTimedLrc(raw);
    if (!main.length) {
        return {
            kind: "skip",
            alignedCount: 0,
            reason: "no-timed-main",
        };
    }

    if (hasTranslationText(candidateTranslation)) {
        const aligned = alignTranslation(raw, candidateTranslation, toleranceSec);
        const count = parseTimedLrc(aligned).length;
        const required = Math.max(2, Math.ceil(main.length * 0.3));
        if (count >= required) {
            return {
                kind: "attach",
                translation: aligned,
                alignedCount: count,
                reason: "translation-aligned",
            };
        }
    }

    const candidate = String(candidateRaw ?? "");
    if (hasBilingualText(candidate) && parseTimedLrc(candidate).length >= 2) {
        return {
            kind: "replace",
            rawLrc: candidate,
            alignedCount: parseTimedLrc(candidate).length,
            reason: "inline-bilingual",
        };
    }

    return {
        kind: "skip",
        alignedCount: 0,
        reason: "candidate-not-bilingual",
    };
}

/* ------------------------------ 来源优先级 ------------------------------ */

/**
 * 网易云系音源的平台名。
 *
 * 这些插件查的都是 music.163.com 的数据，歌词接口会同时给出原文与翻译
 * （`tlyric`），实测双语歌词绝大多数都出自这里。
 *
 * - 「歌词聚合」是自研的聚合插件，内部同时问网易 / QQ / 酷狗 / LRCLIB；
 * - 「音乐排行榜」「热门歌单」「完整版搜索」直接查网易云。
 *
 * 「163」用词边界匹配，避免把名字里恰好带这串字符的别的平台算进来。
 */
const NETEASE_FAMILY_PATTERNS = [
    /歌词聚合/,
    /音乐排行榜/,
    /热门歌单/,
    /完整版搜索/,
    /网易/,
    /netease/i,
    /\b163\b/,
];

/** 这个平台是不是网易云系的音源 */
export function isNeteasePlatform(platform?: unknown): boolean {
    const name = String(platform ?? "").trim();
    if (!name) {
        return false;
    }
    return NETEASE_FAMILY_PATTERNS.some((pattern) => pattern.test(name));
}

/**
 * 一份翻译字段里是否真的有译文。
 *
 * 网易云对**没有翻译**的歌也会返回 `tlyric` —— 里面只有时间戳、没有文字。
 * 拿 `translation.trim()` 当判据会把这种歌误判成「已经是双语」，
 * 自动匹配流程会直接提前退出，再也找不到真正的双语版本。
 */
export function hasTranslationText(translation?: unknown): boolean {
    if (!String(translation ?? "").trim()) {
        return false;
    }
    // 剥掉时间轴与元信息后还剩正文，才算真的有译文
    const text = String(translation ?? "")
        .split(/\r?\n/)
        .map((line) => line.replace(TIME_TAG, "").trim())
        .filter((line) => line && !META_TAG.test(line));
    return text.length > 0;
}

/**
 * 一份候选歌词的「双语价值」。
 *
 * 网易云的双语歌词最多，手工在搜索歌词里挑网易的结果基本都能拿到双语，
 * 所以自动匹配时把网易来源放在前面。
 */
export interface ICandidatePriority {
    /** 来源是不是网易云系 */
    netease: boolean;
    /** 这份候选是不是真的有译文 */
    hasTranslation: boolean;
    /** 正文本身是不是中英混排 */
    inlineBilingual: boolean;
    /** 综合优先级，数值越大越该先试 */
    priority: number;
}

/**
 * 给候选歌词排优先级。
 *
 * 排序意图（从高到低）：
 * 1. 网易云来源且有独立翻译 —— 用户手工匹配时最常选的就是这种
 * 2. 网易云来源且正文本身是双语
 * 3. 其它来源但有独立翻译
 * 4. 其它来源且正文是双语
 *
 * 同一优先级内由调用方按匹配得分排序。
 */
export function rankBilingualCandidate(input: {
    platform?: unknown;
    translation?: unknown;
    rawLrc?: unknown;
}): ICandidatePriority {
    const netease = isNeteasePlatform(input.platform);
    const hasTranslation = hasTranslationText(input.translation);
    const inlineBilingual = hasBilingualText(input.rawLrc);
    let priority = 0;
    if (netease) {
        priority += 4;
    }
    if (hasTranslation) {
        priority += 2;
    }
    if (inlineBilingual) {
        priority += 1;
    }
    return { netease, hasTranslation, inlineBilingual, priority };
}

/* ---------------------------- 保底：整份采用网易歌词 ---------------------------- */

export interface ILyricSpan {
    /** 首句时间（秒） */
    startSec: number;
    /** 末句时间（秒） */
    endSec: number;
    /** 跨度 = endSec - startSec（秒） */
    spanSec: number;
    /** 带正文的时间轴行数 */
    lineCount: number;
}

/**
 * 计算一份歌词的时间跨度（首句到末句）。
 *
 * 真实 LRC 的首行常是 `[00:00.00] 作词/作曲` 之类元信息，parseTimedLrc 已过滤，
 * 实测 36/36 首 Netease 歌词的正文首句都落在 0s，因此跨度 ≈ 末句时间。
 * 行数太少（<4）或跨度非正时返回 null——这种歌词不足以做同曲判断。
 */
export function getLyricSpan(raw: unknown): ILyricSpan | null {
    const lines = parseTimedLrc(raw);
    if (lines.length < 4) {
        return null;
    }
    const startSec = lines[0].time;
    const endSec = lines[lines.length - 1].time;
    const spanSec = endSec - startSec;
    if (!Number.isFinite(spanSec) || spanSec <= 0) {
        return null;
    }
    return { startSec, endSec, spanSec, lineCount: lines.length };
}

/**
 * 同曲跨度校验的 min/max 比值下限。
 *
 * 取自 36 首真实歌词的测量：同一首歌的「歌词跨度 / 标称时长」中位数 0.947、
 * p05 0.844、最小 0.689；而两份歌词互比时，随机错配的 min/max 比值 p25 仅 0.73、
 * p05 0.545。取 0.6 可保留全部同曲样本，只在明显错配时拦截。
 *
 * 注意：时间跨度只能当**宽松兜底**，不能当主判据 —— 大量流行歌长度集中在
 * 3~4 分钟，随机两首歌的跨度天然接近，单靠它拦不住多少错配。
 */
const SPAN_RATIO_MIN = 0.6;

/**
 * 两份歌词的时间跨度是否兼容（可能是同一首歌）。
 *
 * 只用歌词自身的时间轴，不依赖标称时长（本地音乐没有 duration，见 PITFALLS A12）。
 * 任一方无有效跨度时返回 true：信息不足不拦截，避免误杀短歌词 / 纯音乐。
 */
export function isSpanCompatible(
    currentRaw: unknown,
    candidateRaw: unknown,
): boolean {
    const current = getLyricSpan(currentRaw);
    const candidate = getLyricSpan(candidateRaw);
    if (!current || !candidate) {
        return true;
    }
    const ratio =
        Math.min(current.spanSec, candidate.spanSec) /
        Math.max(current.spanSec, candidate.spanSec);
    return ratio >= SPAN_RATIO_MIN;
}

/**
 * 保底策略：判断是否整份采用一份「搜来的网易歌词」。
 *
 * 与 decideBilingualMatch 的根本区别：
 * - decideBilingualMatch 把候选译文**对齐到当前音源歌词的时间轴**（只补翻译）——
 *   当前歌词来自别的音源时两套时间轴不一致，对齐率不足就失败；
 * - 本函数**整份替换**为搜来的网易歌词。网易原文与 tlyric 时间轴本来就是一套，
 *   天生对齐，用户手工匹配网易歌词也正是这个动作，命中率最高。
 *
 * 判据：
 * 1. 候选有独立真译文（非伪翻译）→ 整份采用原文 + 译文；
 * 2. 候选正文本身是中英混排 → 整份采用正文；
 * 3. 否则跳过（这份网易歌词也没有双语，继续找下一份）。
 *
 * `currentRaw` 可选：传入时额外做一道同曲跨度校验（见 isSpanCompatible），
 * 过滤掉「同名翻唱 / 错配歌曲」的双语歌词。不传则保持旧行为。
 */
export function decideNeteaseLyric(
    candidateRaw: unknown,
    candidateTranslation: unknown,
    currentRaw?: unknown,
): IBilingualDecision {
    const raw = String(candidateRaw ?? "");
    const timedCount = parseTimedLrc(raw).length;
    if (timedCount < 2) {
        return {
            kind: "skip",
            alignedCount: 0,
            reason: "netease-no-timed-lyric",
        };
    }
    const withTranslation = hasTranslationText(candidateTranslation);
    const inlineBilingual = !withTranslation && hasBilingualText(raw);
    if (!withTranslation && !inlineBilingual) {
        return {
            kind: "skip",
            alignedCount: 0,
            reason: "netease-not-bilingual",
        };
    }
    // 确认候选是双语后，再做同曲跨度校验；信息不足会自动放行。
    // 装配层对「仅因跨度被拒」的候选留有兜底，故这里过滤不会降低命中率。
    if (currentRaw !== undefined && !isSpanCompatible(currentRaw, raw)) {
        return {
            kind: "skip",
            alignedCount: 0,
            reason: "netease-span-mismatch",
        };
    }
    if (withTranslation) {
        return {
            kind: "replace",
            rawLrc: raw,
            translation: String(candidateTranslation),
            alignedCount: timedCount,
            reason: "netease-with-translation",
        };
    }
    return {
        kind: "replace",
        rawLrc: raw,
        alignedCount: timedCount,
        reason: "netease-inline-bilingual",
    };
}
