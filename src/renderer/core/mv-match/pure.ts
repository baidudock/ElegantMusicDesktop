/**
 * MV 自动匹配的纯逻辑（零依赖，只依赖同为零依赖的时长工具）。
 *
 * 插件搜出来的 MV 候选往往是「官方MV / Live / 字幕版 / 翻唱」混在一起，
 * 光看名字排第一个并不可靠。这里把「名字、歌手、时长、官方标记」合成一个
 * 0~1 的匹配分：
 *   - 名字 0.42：归一化后（去括号、去 MV/官方/高清等装饰词）用 bigram 相似度；
 *   - 歌手 0.22：多歌手写法按分隔符拆开取最优，缺失时给中性分；
 *   - 时长 0.28：MV 常有片头片尾，正向差 ≤6s 免罚，越接近原曲分越高；
 *   - 官方标记 +0.08；现场 / 翻唱 / 字幕 / 伴奏等错版关键词 -0.30。
 * 分不够高就判为低置信度，交给用户在候选列表里挑，绝不自动播错。
 */

import { normalizeDuration } from "../../../common/duration-util.ts";

export const MV_MATCH_THRESHOLD = 0.72;
/** 名字对不上时，时长再准也不能自动播 */
export const MIN_TITLE_SCORE = 0.58;
/** 时长差得离谱（>30s）也不自动播；缺失时长的中性分 0.5 可过 */
export const MIN_DURATION_SCORE = 0.4;

/** 各维度权重，总和为 1 */
export const MV_MATCH_WEIGHTS = {
    title: 0.42,
    artist: 0.22,
    duration: 0.28,
    official: 0.08,
} as const;

/** 明显不是「这首歌的 MV」的版本关键词 */
const WRONG_VERSION_RE =
    /现场版?|演唱会|\blive\b|\bunplugged\b|翻唱|\bcover\b|伴奏|纯音乐|\binstrumental\b|\bkaraoke\b|卡拉ok|饭制|\bfan\s*made\b|\breaction\b|教学|\btutorial\b|预告|\bteaser\b|片段|\bclip\b|字幕版?|字幕组|歌词版|\blyric\s*video\b|试听/i;

/** 归一化时去掉的装饰词（不影响「是不是同一首歌」） */
const NOISE_RE =
    /官方|高清|超清|完整版|双语字幕|中文字幕|字幕|中字|无损|\b(?:official|mv|hd|4k|1080p|full version|music video|lyric video)\b/gi;
/** 各类括号统一变空格 */
const BRACKET_RE = /[《》〈〉「」『』【】()（）{}｛｝[\]]/g;

/** 判定用到的最小信息集，与 IMusic.IMusicItem 兼容 */
export interface IMvCandidateLike {
    title?: unknown;
    artist?: unknown;
    album?: unknown;
    /** 单位：秒；插件用毫秒当秒的情况由 normalizeDuration 纠正 */
    duration?: number | null;
    isOfficialMv?: boolean | null;
    [key: string]: unknown;
}

export interface IMvSongLike {
    title?: unknown;
    artist?: unknown;
    /** 单位：秒；优先用实测校正过的时长 */
    duration?: number | null;
}

export interface IMvMatchScore {
    /** 0~1 的综合匹配分 */
    score: number;
    titleScore: number;
    artistScore: number;
    durationScore: number;
    officialBonus: number;
    penalty: number;
    confident: boolean;
}

export interface IRankedMvCandidate<T extends IMvCandidateLike = IMvCandidateLike> {
    item: T;
    score: IMvMatchScore;
}

function toText(value: unknown): string {
    return typeof value === "string" || typeof value === "number"
        ? String(value)
        : "";
}

function nfkc(value: string): string {
    try {
        return value.normalize("NFKC");
    } catch {
        return value;
    }
}

/** 归一化成紧凑键：NFKC + 小写 + 去括号 + 去装饰词 + 只留字母数字与中日韩文字 */
export function normalizeMvText(value: unknown): string {
    return nfkc(toText(value))
        .toLowerCase()
        .replace(BRACKET_RE, " ")
        .replace(NOISE_RE, " ")
        .replace(/[^a-z0-9一-鿿぀-ヿ가-힯]/g, "");
}

function bigrams(text: string): Set<string> {
    const set = new Set<string>();
    if (text.length < 2) {
        if (text) {
            set.add(text);
        }
        return set;
    }
    for (let i = 0; i < text.length - 1; i++) {
        set.add(text.slice(i, i + 2));
    }
    return set;
}

/** bigram Dice 系数，对中文与英文都适用 */
export function mvTextSimilarity(a: unknown, b: unknown): number {
    const ka = normalizeMvText(a);
    const kb = normalizeMvText(b);
    if (!ka || !kb) {
        return 0;
    }
    if (ka === kb) {
        return 1;
    }
    if (ka.length >= 4 && kb.includes(ka)) {
        return 0.92;
    }
    if (kb.length >= 4 && ka.includes(kb)) {
        return 0.88;
    }
    const as = bigrams(ka);
    const bs = bigrams(kb);
    let shared = 0;
    for (const gram of as) {
        if (bs.has(gram)) {
            shared++;
        }
    }
    return (2 * shared) / (as.size + bs.size);
}

/** 歌手可能写成「A / B」「A & B」，拆开取最好的一组 */
export function mvArtistSimilarity(songArtist: unknown, candidateArtist: unknown): number {
    const song = normalizeMvText(songArtist);
    const candidate = nfkc(toText(candidateArtist))
        .toLowerCase()
        .replace(BRACKET_RE, " ")
        .replace(NOISE_RE, " ");
    if (!song || !candidate.trim()) {
        // 歌手缺失是常态，不该把「名字+时长都对」的候选一票否决
        return 0.5;
    }
    let best = mvTextSimilarity(songArtist, candidateArtist);
    for (const part of candidate.split(/\s*[/／、,，;；|｜]\s*|\s+&\s+|\s+(?:feat\.?|ft\.?|with)\s+/i)) {
        best = Math.max(best, mvTextSimilarity(songArtist, part));
    }
    return best;
}

/**
 * 时长接近程度：MV 常有片头片尾，正向差 6s 内不罚；
 * 缺失任一边给中性分 0.5（仍然要靠名字/歌手撑起置信度）。
 */
export function mvDurationScore(
    songDuration: unknown,
    candidateDuration: unknown,
): number {
    const song = normalizeDuration(
        typeof songDuration === "number" ? songDuration : null,
    );
    const candidate = normalizeDuration(
        typeof candidateDuration === "number" ? candidateDuration : null,
    );
    if (song === undefined || candidate === undefined) {
        return 0.5;
    }
    const diff = candidate - song;
    const effective = diff > 0 ? Math.max(0, diff - 6) : -diff;
    if (effective <= 3) {
        return 1;
    }
    if (effective <= 8) {
        return 0.9;
    }
    if (effective <= 15) {
        return 0.7;
    }
    if (effective <= 30) {
        return 0.4;
    }
    if (effective <= 60) {
        return 0.2;
    }
    return 0;
}

/** 现场/翻唱/字幕/伴奏等错版关键词的扣分 */
export function mvWrongVersionPenalty(candidate: IMvCandidateLike): number {
    const title = nfkc(toText(candidate?.title)).toLowerCase();
    return WRONG_VERSION_RE.test(title) ? 0.3 : 0;
}

function clamp(value: number): number {
    return Math.max(0, Math.min(1, value));
}

/** 单个候选的匹配分与置信度判定 */
export function scoreMvCandidate(
    song: IMvSongLike,
    candidate: IMvCandidateLike,
): IMvMatchScore {
    const titleScore = mvTextSimilarity(song?.title, candidate?.title);
    const artistScore = mvArtistSimilarity(song?.artist, candidate?.artist);
    const durationScore = mvDurationScore(song?.duration, candidate?.duration);
    const officialBonus = candidate?.isOfficialMv === true
        ? MV_MATCH_WEIGHTS.official
        : 0;
    const penalty = mvWrongVersionPenalty(candidate);
    const score = clamp(
        MV_MATCH_WEIGHTS.title * titleScore +
            MV_MATCH_WEIGHTS.artist * artistScore +
            MV_MATCH_WEIGHTS.duration * durationScore +
            officialBonus -
            penalty,
    );
    return {
        score,
        titleScore,
        artistScore,
        durationScore,
        officialBonus,
        penalty,
        confident:
            score >= MV_MATCH_THRESHOLD &&
            titleScore >= MIN_TITLE_SCORE &&
            durationScore >= MIN_DURATION_SCORE,
    };
}

/** 按匹配分降序排行；同分按名字稳定排序，避免插件返回顺序左右结果 */
export function rankMvCandidates<T extends IMvCandidateLike>(
    song: IMvSongLike,
    candidates: readonly T[] | null | undefined,
): IRankedMvCandidate<T>[] {
    if (!Array.isArray(candidates)) {
        return [];
    }
    return candidates
        .filter((item): item is T => !!item && typeof item === "object")
        .map((item) => ({ item, score: scoreMvCandidate(song, item) }))
        .sort(
            (a, b) =>
                b.score.score - a.score.score ||
                (toText(a.item.title) < toText(b.item.title) ? -1 : 1),
        );
}

/** 最高分且够可信才自动选中；否则返回 null，交给用户挑 */
export function pickBestMv<T extends IMvCandidateLike>(
    ranked: readonly IRankedMvCandidate<T>[],
): IRankedMvCandidate<T> | null {
    const best = ranked[0];
    return best?.score.confident ? best : null;
}
