/**
 * 「是不是同一首歌」的判定：换源与自动找完整版共用。
 *
 * 背景（2026-12-19 用户报告的严重问题）：
 * 当前源播不出来时会自动跨平台搜索换源，搜到的候选**可能根本是另一首歌**。
 * 而换源成功后会把新条目写进播放队列、写进**所有歌单**、落盘映射关系、
 * 迁移用户手动改过的信息 —— 原歌曲的歌名、歌手、专辑会被整体替代，
 * 且已落盘不可逆。
 *
 * 底线（用户明确要求）：**不能改了原歌曲名。**
 *
 * 判定口径（用户选定：歌名相似度为主 + 歌手辅助）：
 *
 * | 结论 | 含义 | 自动链路怎么用 |
 * | --- | --- | --- |
 * | `accept` | 确定是同一首 | 可以自动换源 |
 * | `confirm` | 高度接近，但有可疑之处 | **不自动换**，交人工决策 |
 * | `reject` | 明显不是同一首 | 直接排除，不给用户看 |
 *
 * 歌名比较用归一化后的 bigram Dice 系数（对中英文都适用，
 * 与 `music-identify/identity.pure.ts` 的 `similarity` 同口径）；
 * 歌手只作**辅助信号** —— 歌手写法千变万化（`A / B`、`feat. X`、音译），
 * 拿它当硬门槛会漏掉大量正确候选，所以只用来在歌名相似但不完全一致时加分或扣分。
 */

import { normalizeDuration } from "./duration-util.ts";

/** 判定结论 */
export type SameSongVerdict = "accept" | "confirm" | "reject";

/** 参与比对的条目（只需要这几个字段） */
export interface ISameSongItem {
    title?: string | null;
    artist?: string | null;
    duration?: number | null;
}

/** 判定结果 */
export interface ISameSongVerdict {
    verdict: SameSongVerdict;
    /** 歌名相似度 0~1 */
    titleScore: number;
    /** 歌手相似度 0~1；两侧都没有歌手时为 1（不算矛盾） */
    artistScore: number;
    /** 时长差异（秒）；任一侧缺失时为 undefined */
    durationDiff?: number;
    /** 给排查用的一句话说明 */
    reason: string;
}

/**
 * 歌名相似度阈值。
 *
 * 0.75 是「明显是同一首」的门槛：像《晴天 (Live)》《晴天（钢琴版）》这类
 * 版本差异都能过；再低就容易把《夜曲》与《夜曲2》之外的近名歌放进来。
 */
export const MIN_TITLE_SIMILARITY = 0.75;
/**
 * 「歌名够像、但需要人工确认」的门槛。
 *
 * 0.5~0.75 之间是「像但不一定是」的地带 —— 比如《Hotel California》
 * 与《Hotel California (Live)》，也可能是两首不同的歌。
 */
export const MIN_CONFIRM_TITLE_SIMILARITY = 0.5;
/**
 * 歌手不一致时，歌名要多像才仍然判 `accept`。
 *
 * 歌手对不上是很强的「不是同一首」信号 —— 除非歌名几乎完全一致
 * （同一首歌的原唱版 / 翻唱版，歌手栏常写成不同的人）。
 *
 * 0.95 高于「子串记 0.9」那一档：`Hotel California` 与 `Hotel Californian`
 * 互为子串（0.9），但歌手也对不上，必须降到需人工确认。
 */
export const STRICT_TITLE_SIMILARITY = 0.95;
/**
 * 歌手不一致时，歌名要多像才值得交人工确认。
 */
export const STRICT_CONFIRM_TITLE_SIMILARITY = 0.6;
/**
 * 时长差异超过这个秒数算「可疑」。
 *
 * 同一首歌的不同版本（现场版、DJ 版、加速版）时长差可以到几分钟，
 * 所以这个阈值只用来**扣分**，不单独作为拒绝依据。
 */
export const SUSPICIOUS_DURATION_DIFF = 20;
/**
 * 时长差异超过这个比例也算「可疑」。
 *
 * 绝对秒数不够用 —— 《一剪梅》三个歌手的版本时长相差 40~54 秒，
 * 却都是同一首歌；反过来 30 秒 vs 300 秒那种比例悬殊的才是真可疑。
 * 两者都超才判需确认。
 */
export const SUSPICIOUS_DURATION_RATIO = 0.5;

/** 尾部版本 / 来源标注里的括号内容 */
const BRACKET_TAG_RE = /[（(【[][^）)】\]]{1,80}[)）\]】]/g;
/**
 * 尾部游离的版本 / 来源词。
 *
 * 只收「粘在末尾」的形式（`翻唱版`、`钢琴版`），不收 `Live`、`DJ版` 这类
 * 已经多半在括号里的（括号由 {@link BRACKET_TAG_RE} 处理）。
 */
const TRAILING_VERSION_WORD_RE =
    /(翻唱版?|钢琴版?|吉他版?|弦乐版?|钢琴演奏|纯音乐|伴奏|现场版?|完整版?|官方版?|填词版?|试听版?)$/i;

/**
 * 归一化：先剥版本 / 来源标注，再去空白与装饰符，转小写。
 *
 * **必须先剥标注再比较** —— 否则
 * `All I Want` 与 `All I Want (feat. Bo Bruce)` 的 bigram 相似度只有 0.56，
 * 会把同一首歌判成「像但不确定」，白白触发人工确认。
 *
 * 只剥**尾部**标注与尾部版本词，中间的括号（`事情是这样的 (《大话西游》片段)`）
 * 也剥 —— 括号里的影视标注同样不是歌名主体。
 */
export function normalizeForCompare(text?: string | null): string {
    if (!text) {
        return "";
    }
    let value = text.normalize("NFKC").trim();
    value = value.replace(BRACKET_TAG_RE, " ");
    value = value.replace(TRAILING_VERSION_WORD_RE, "");
    return value
        .replace(/[\s\-_·、,，.。!！?？'"“”‘’()（）【】[\]「」『』《》]/g, "")
        .toLowerCase()
        .trim();
}

/** 字符 bigram 集合 */
function bigrams(value: string): Set<string> {
    const result = new Set<string>();
    if (value.length < 2) {
        if (value) {
            result.add(value);
        }
        return result;
    }
    for (let i = 0; i < value.length - 1; i++) {
        result.add(value.slice(i, i + 2));
    }
    return result;
}

/**
 * 歌名相似度：完全相同记 1，互为子串记 0.9，否则用 bigram Dice 系数。
 *
 * **子串只记 0.9 而不是 1** —— `Hotel California` 与 `Hotel Californian`
 * 是两首不同的歌，但互为子串。若记 1，歌手再对不上也会被自动放行。
 * 真正的同一首（`起风了` 与 `起风了翻唱版`）剥掉版本标注后是完全相等，
 * 走的是 1 分那条路，不受影响。
 */
export function titleSimilarity(a?: string | null, b?: string | null): number {
    const left = normalizeForCompare(a);
    const right = normalizeForCompare(b);
    if (!left || !right) {
        return 0;
    }
    if (left === right) {
        return 1;
    }
    if (left.includes(right) || right.includes(left)) {
        return 0.9;
    }
    const leftGrams = bigrams(left);
    const rightGrams = bigrams(right);
    if (!leftGrams.size || !rightGrams.size) {
        return 0;
    }
    let shared = 0;
    for (const gram of leftGrams) {
        if (rightGrams.has(gram)) {
            shared++;
        }
    }
    return (2 * shared) / (leftGrams.size + rightGrams.size);
}

/**
 * 歌手相似度。
 *
 * 歌手可能写成 `A / B`、`A & B`、`A feat. B`，拆开取最像的一组。
 * 两侧都缺歌手时返回 1 —— 没有信息不等于矛盾。
 */
export function artistSimilarity(
    a?: string | null,
    b?: string | null,
): number {
    const left = normalizeForCompare(a);
    const right = normalizeForCompare(b);
    if (!left || !right) {
        return 1;
    }
    if (left === right) {
        return 1;
    }
    const parts = right
        .split(/\s*[/／、,，;；|｜]\s*|\s+&\s+|\s+(?:feat\.?|ft\.?|with)\s+/i)
        .map((part) => part.trim())
        .filter(Boolean);
    let best = titleSimilarity(left, right);
    for (const part of parts) {
        best = Math.max(best, titleSimilarity(left, part));
    }
    return best;
}

/**
 * 判定候选与原曲是不是同一首歌。
 *
 * 分级：
 * - 歌名完全一致（归一化后）→ `accept`，歌手再离谱也不拦
 *   （同一首歌的原唱 / 翻唱 / 现场版，歌手栏常写成不同的人）；
 * - 歌名相似度 ≥ 0.75 且歌手一致 → `accept`；
 * - 歌名相似度 ≥ 0.75 但歌手明显不符 → `confirm`（除非歌名几乎完全一样）；
 * - 歌名相似度 0.5~0.75 → `confirm`；
 * - 歌名相似度 < 0.5 → `reject`。
 *
 * 时长只作扣分信号：明显对不上会把结论从 `accept` 降到 `confirm`，
 * 但不会单独把一个高相似度的候选判死（不同版本的时长差可以很大）。
 */
export function verifySameSong(
    original?: ISameSongItem | null,
    candidate?: ISameSongItem | null,
): ISameSongVerdict {
    if (!original || !candidate) {
        return {
            verdict: "reject",
            titleScore: 0,
            artistScore: 0,
            reason: "缺少比对对象",
        };
    }
    const titleScore = titleSimilarity(original.title, candidate.title);
    const artistScore = artistSimilarity(original.artist, candidate.artist);

    if (!original.title || !candidate.title) {
        return {
            verdict: "reject",
            titleScore,
            artistScore,
            reason: "缺少歌名，无法确认同一首歌",
        };
    }

    const normalizedOriginal = normalizeForCompare(original.title);
    const normalizedCandidate = normalizeForCompare(candidate.title);
    const sameTitle = normalizedOriginal === normalizedCandidate;

    const originalDuration = normalizeDuration(original.duration);
    const candidateDuration = normalizeDuration(candidate.duration);
    const durationDiff =
        originalDuration !== undefined && candidateDuration !== undefined
            ? Math.abs(candidateDuration - originalDuration)
            : undefined;

    /**
     * 时长是否可疑。
     *
     * **绝对秒数与相对比例都要超**才判可疑 ——
     * 只看秒数会把同一首歌的不同演唱版本判成可疑
     * （《一剪梅》费玉清版与高胜美版差 40~54 秒，是同一首歌）；
     * 只看比例又会把 300 秒 vs 200 秒这类正常差异放过。
     */
    const durationSuspicious = (() => {
        if (durationDiff === undefined) {
            return false;
        }
        if (durationDiff <= SUSPICIOUS_DURATION_DIFF) {
            return false;
        }
        const longer = Math.max(originalDuration ?? 0, candidateDuration ?? 0);
        const shorter = Math.min(originalDuration ?? 0, candidateDuration ?? 0);
        if (longer <= 0) {
            return true;
        }
        return (longer - shorter) / longer > SUSPICIOUS_DURATION_RATIO;
    })();

    // 歌名完全一致：同一首歌的其它版本（现场版 / 翻唱版 / 钢琴版）
    if (sameTitle) {
        // 但时长明显对不上时要留意：《起风了》与《起风了（翻唱版）》的
        // 歌名剥掉标注后一样，但一个 300 秒、一个 60 秒，后者多半是片段，
        // 让用户看一眼比直接换掉稳妥。
        if (durationSuspicious) {
            return {
                verdict: "confirm",
                titleScore,
                artistScore,
                durationDiff,
                reason: `歌名一致但时长相差 ${Math.round(durationDiff)} 秒，需确认`,
            };
        }
        return {
            verdict: "accept",
            titleScore,
            artistScore,
            durationDiff,
            reason: "歌名完全一致",
        };
    }

    // 歌名明显不像：直接拒绝，不浪费用户的注意力
    if (titleScore < MIN_CONFIRM_TITLE_SIMILARITY) {
        return {
            verdict: "reject",
            titleScore,
            artistScore,
            durationDiff,
            reason: `歌名差异过大（相似度 ${titleScore.toFixed(2)}）`,
        };
    }

    // 歌手明显对不上：收紧歌名门槛
    const artistMismatch = artistScore < 0.6;
    const acceptThreshold = artistMismatch
        ? STRICT_TITLE_SIMILARITY
        : MIN_TITLE_SIMILARITY;
    const confirmThreshold = artistMismatch
        ? STRICT_CONFIRM_TITLE_SIMILARITY
        : MIN_CONFIRM_TITLE_SIMILARITY;

    if (titleScore < confirmThreshold) {
        return {
            verdict: "reject",
            titleScore,
            artistScore,
            durationDiff,
            reason: `歌名相似度不足（${titleScore.toFixed(2)}），歌手也对不上`,
        };
    }

    if (titleScore < acceptThreshold) {
        return {
            verdict: "confirm",
            titleScore,
            artistScore,
            durationDiff,
            reason: artistMismatch
                ? `歌名接近但歌手不符（${titleScore.toFixed(2)} / ${artistScore.toFixed(2)}）`
                : `歌名相似度不足以自动确认（${titleScore.toFixed(2)}）`,
        };
    }

    /**
     * 时长差太多：降到需确认。
     *
     * 歌名只是接近、时长又差很多时多半是另一首（或片段），
     * 让用户看一眼比直接换掉稳妥。
     */
    if (durationSuspicious) {
        return {
            verdict: "confirm",
            titleScore,
            artistScore,
            durationDiff,
            reason: `时长相差 ${Math.round(durationDiff)} 秒，需确认`,
        };
    }

    return {
        verdict: "accept",
        titleScore,
        artistScore,
        durationDiff,
        reason: artistMismatch
            ? `歌名足够接近（${titleScore.toFixed(2)}）`
            : `歌名与歌手都对得上（${titleScore.toFixed(2)} / ${artistScore.toFixed(2)}）`,
    };
}

/**
 * 候选条目是否可以**自动**采用（不需要人工确认）。
 */
export function isAutoAcceptable(verdict: ISameSongVerdict): boolean {
    return verdict.verdict === "accept";
}

/**
 * 候选条目是否值得**给用户看**（人工决策列表）。
 *
 * `reject` 的不给看 —— 那明显是另一首歌，摆出来只会干扰用户。
 */
export function isUserSelectable(verdict: ISameSongVerdict): boolean {
    return verdict.verdict === "accept" || verdict.verdict === "confirm";
}

/**
 * 换源时保留原曲标识信息的条目副本。
 *
 * **底线（用户明确要求）：不能改了原歌曲名。**
 *
 * 换源只解决「哪个平台能播」，不解决「这是不是同一首歌」——
 * 后者由 {@link verifySameSong} 判定。因此一旦确认是同一首，
 * 落到队列 / 歌单 / 映射里的条目应当**保留原曲的歌名、歌手、专辑**，
 * 只把 platform@id 与音源换成新的那个。
 *
 * 这样即使判定后来发现有偏差，用户看到的歌名也不会凭空变成另一首。
 *
 * @param original 原条目（标识信息的来源）
 * @param replacement 新条目（platform@id 与音源的来源）
 * @param options.keepAlbum 专辑是否也保留原值，默认保留
 */
export function preserveOriginalIdentity<T extends ISameSongItem & Record<string, any>>(
    original: T | null | undefined,
    replacement: T | null | undefined,
    options: { keepAlbum?: boolean } = {},
): T | null {
    if (!replacement) {
        return null;
    }
    if (!original) {
        return { ...replacement };
    }
    const keepAlbum = options.keepAlbum !== false;
    const merged: Record<string, any> = { ...replacement };
    // 歌名 / 歌手：永远保留原值
    merged.title = original.title ?? replacement.title;
    merged.artist = original.artist ?? replacement.artist;
    if (keepAlbum) {
        merged.album = original.album ?? replacement.album;
    }
    return merged as T;
}
