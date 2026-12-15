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
    /** attach 时保留当前原文，只给 translation；replace 时给整份 rawLrc */
    rawLrc?: string;
    translation?: string;
    /** 成功对上的翻译行数 */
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

/** 正文里有没有中英混排（与 src/common/lyric-util.ts 同款判定） */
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
    return mixed >= 2 || (latinOnly >= 2 && cjkOnly >= 2);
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
    if (String(currentTranslation ?? "").trim() || hasBilingualText(raw)) {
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

    if (String(candidateTranslation ?? "").trim()) {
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
