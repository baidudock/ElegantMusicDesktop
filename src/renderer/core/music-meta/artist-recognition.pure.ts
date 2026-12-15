/**
 * 「通过声音识别歌手」的决策逻辑（零依赖纯模块）。
 *
 * 声音识别服务（audd.io）会返回 title / artist，本模块只回答一件事：
 * 这个识别出来的歌手，能不能写进 music-meta 覆盖层。
 *
 * 保守契约（与自动矫正一致）：
 * - 歌名对不上就拒绝：识别服务认错歌时绝不能把别人的歌手贴到这首歌上
 * - 用户手动改过（或历史矫正写过）的歌手绝不改写；自动清空成空串的可以补
 * - 已经有可信歌手时不覆盖，避免把「周杰伦」改成「Jay Chou」
 * - 只补空歌手 / 噪声歌手（群星、UP主名、歌单名等）
 * - 写盘用完整 override（setMusicMeta 语义：没放的字段表示恢复原始）
 */

export type IArtistRecognitionReason =
    | "applied"
    | "unchanged"
    | "no_artist"
    | "title_mismatch"
    | "manual_override"
    | "existing_artist";

/** 覆盖层里可能出现的字段（与 setMusicMeta 保持一致） */
export interface ICorrectionOverride {
    title?: string;
    artist?: string;
    album?: string;
}

export interface IArtistRecognitionInput {
    /** 原始条目里的值 */
    rawTitle?: unknown;
    rawArtist?: unknown;
    /** 统一解析后的歌名（resolveEffectiveMusic 给出），用于和识别歌名比对 */
    effectiveTitle?: unknown;
    /** 识别服务返回的歌名 */
    recognizedTitle?: unknown;
    /** 识别服务返回的歌手 */
    recognizedArtist?: unknown;
    /** 已经存在的覆盖信息 */
    existing?: ICorrectionOverride | null;
}

export interface IArtistRecognitionDecision {
    /** 传给 setMusicMeta 的完整覆盖；null 表示无需写盘 */
    override: ICorrectionOverride | null;
    /** 清洗后的识别歌手 */
    artist: string;
    reason: IArtistRecognitionReason;
    /** 识别歌名与当前歌名的相似度（0~1） */
    similarity: number;
}

export interface IArtistRecognitionSummary {
    total: number;
    applied: number;
    unchanged: number;
    noArtist: number;
    titleMismatch: number;
    manualOverride: number;
    existingArtist: number;
    /** 除 applied 外所有未写入的数量 */
    skipped: number;
}

/** 识别歌名与当前歌名的最低相似度；低于此值视为认错歌 */
export const RECOGNITION_TITLE_THRESHOLD = 0.3;

/** 明显不是歌手名的文本特征 */
const WEAK_ARTIST_MARKERS = [
    "various artists",
    "various artist",
    "unknown artist",
    "unknown",
    "群星",
    "未知",
    "原唱",
    "网络歌手",
    "歌单",
    "私藏",
    "典藏",
    "精选",
    "合集",
    "频道",
    "官方",
    "official",
    "up主",
    "字幕",
    "金曲",
    "music",
    "vevo",
    "topic",
];

function text(value: unknown): string {
    if (typeof value === "string") {
        return value.normalize("NFKC").trim().replace(/\s+/g, " ");
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    return "";
}

/** NFKC 归一化 + 只保留字母数字与中日韩文字，用于歌名比对 */
function normalizeKey(value: unknown): string {
    return text(value)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 清洗识别服务返回的歌手名。
 * 去掉 YouTube 自动生成的「 - Topic」、括号里的官方标注等噪声；
 * 命中通用占位名或异常长文本时返回空串（视为没识别出歌手）。
 */
export function cleanRecognizedArtist(value: unknown): string {
    let result = text(value);
    if (!result) {
        return "";
    }
    // YouTube 自动生成的艺人频道
    result = result.replace(/\s*-\s*topic\s*$/i, "");
    // 括号/方括号里的官方音频、歌词、MV 等标注
    result = result.replace(
        /[（([【][^）)\]】]*(?:official|audio|video|lyrics?|mv|主题曲|官方|字幕)[^）)\]】]*[）)\]】]/gi,
        "",
    );
    result = result.replace(/^[\s"'“”‘’《》「」【】-]+|[\s"'“”‘’《》「」【】-]+$/g, "");
    result = result.replace(/\s+/g, " ").trim();
    if (!result || result.length > 40) {
        return "";
    }
    const lower = result.toLowerCase();
    const placeholders = [
        "various artists",
        "various artist",
        "unknown artist",
        "unknown",
        "va",
        "群星",
        "未知",
        "暂无",
        "none",
        "n/a",
        "-",
    ];
    if (placeholders.includes(lower)) {
        return "";
    }
    // 纯符号 / 纯数字没有意义
    if (!/[\p{L}]/u.test(result)) {
        return "";
    }
    return result;
}

/**
 * 判断当前歌手是否「弱」：空、通用占位名、UP主/歌单名、异常长文本。
 * 只有弱歌手才允许被识别结果替换。
 */
export function isWeakArtist(value: unknown): boolean {
    const name = text(value);
    if (!name || name.length > 24) {
        return true;
    }
    const lower = name.toLowerCase();
    if (WEAK_ARTIST_MARKERS.some((marker) => lower.includes(marker))) {
        return true;
    }
    // 链接、邮箱、含书名号/方括号的营销文本不是歌手名
    if (/https?:|@|《|》|【|】|\[|\]/.test(name)) {
        return true;
    }
    if (!/[\p{L}]/u.test(name)) {
        return true;
    }
    return false;
}

/** 歌名相似度：包含关系记 1，否则用字符 bigram 的 Dice 系数 */
export function titleSimilarity(a: unknown, b: unknown): number {
    const left = normalizeKey(a);
    const right = normalizeKey(b);
    if (!left || !right) {
        return 0;
    }
    if (left === right || left.includes(right) || right.includes(left)) {
        return 1;
    }
    const bigrams = (s: string): string[] => {
        if (s.length < 2) {
            return [s];
        }
        const out: string[] = [];
        for (let i = 0; i < s.length - 1; i++) {
            out.push(s.slice(i, i + 2));
        }
        return out;
    };
    const leftGrams = bigrams(left);
    const pool = [...bigrams(right)];
    if (!leftGrams.length || !pool.length) {
        return 0;
    }
    let hits = 0;
    for (const gram of leftGrams) {
        const index = pool.indexOf(gram);
        if (index >= 0) {
            hits++;
            pool.splice(index, 1);
        }
    }
    return (2 * hits) / (leftGrams.length + bigrams(right).length);
}

/**
 * 决定是否把识别歌手写进覆盖层，并产出可直接交给 setMusicMeta 的完整 override。
 */
export function decideArtistRecognition(
    input: IArtistRecognitionInput,
): IArtistRecognitionDecision {
    const rawTitle = text(input.rawTitle);
    const rawArtist = text(input.rawArtist);
    const effectiveTitle = text(input.effectiveTitle) || rawTitle;
    const artist = cleanRecognizedArtist(input.recognizedArtist);
    const similarity = titleSimilarity(effectiveTitle, input.recognizedTitle);
    const existing = input.existing ?? {};

    const override: ICorrectionOverride = {};
    if (text(existing.title)) {
        override.title = text(existing.title);
    }
    if (existing.artist !== undefined) {
        // 空串也是有效覆盖（自动矫正清空噪声歌手），必须原样带上
        override.artist = text(existing.artist);
    }
    if (text(existing.album)) {
        override.album = text(existing.album);
    }

    const base = { override: null as ICorrectionOverride | null, artist, similarity };
    // 用户手动改过（或历史矫正写过）的非空歌手绝不改写
    if (existing.artist !== undefined && text(existing.artist)) {
        return { ...base, reason: "manual_override" };
    }
    if (!artist) {
        return { ...base, reason: "no_artist" };
    }
    // 认错歌比没有歌手更糟：歌名对不上直接拒绝
    if (similarity < RECOGNITION_TITLE_THRESHOLD) {
        return { ...base, reason: "title_mismatch" };
    }
    const shownArtist = existing.artist !== undefined ? text(existing.artist) : rawArtist;
    if (cleanRecognizedArtist(shownArtist) === artist) {
        return { ...base, reason: "unchanged" };
    }
    if (!isWeakArtist(shownArtist)) {
        return { ...base, reason: "existing_artist" };
    }
    override.artist = artist;
    return { override, artist, reason: "applied", similarity };
}

/** 汇总一次批量识别的决策结果 */
export function summarizeArtistRecognition(
    entries: Array<{ reason?: string }>,
): IArtistRecognitionSummary {
    const result: IArtistRecognitionSummary = {
        total: entries.length,
        applied: 0,
        unchanged: 0,
        noArtist: 0,
        titleMismatch: 0,
        manualOverride: 0,
        existingArtist: 0,
        skipped: 0,
    };
    for (const entry of entries) {
        switch (entry?.reason) {
            case "applied":
                result.applied++;
                break;
            case "unchanged":
                result.unchanged++;
                break;
            case "no_artist":
                result.noArtist++;
                break;
            case "title_mismatch":
                result.titleMismatch++;
                break;
            case "manual_override":
                result.manualOverride++;
                break;
            case "existing_artist":
                result.existingArtist++;
                break;
            default:
                break;
        }
    }
    result.skipped = result.total - result.applied;
    return result;
}
