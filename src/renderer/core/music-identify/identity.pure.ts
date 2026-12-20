/**
 * 「本地歌曲 → MusicBrainz 身份」的识别决策逻辑（零依赖纯模块）。
 *
 * 本地曲库的档案匹配成败在识别层：文件名与 ID3 标签质量参差，无法直接当作
 * MusicBrainz 的 ID 使用。本模块只回答一件事：给定一首本地歌的标签 / ISRC /
 * 音频指纹结果 / 文本搜索结果，最终应当落到哪个 MusicBrainz 身份，以及采用
 * 哪一级识别、置信度多少。
 *
 * 分级契约（与接入方案第三节一致，短路）：
 *   L0 本地缓存 → L1 ISRC 直查 → L2 AcoustID 音频指纹 → L3 文本搜索（须用户确认）
 *   → L4 降级（仅本地标签，标注「未联网匹配」）
 *
 * 保守原则（与「自动矫正」一致）：
 * - AcoustID 指纹一步即可同时拿到 recording/artist/发行组 MBID，覆盖与准确率
 *   最高，故作为主力；但低分（< MIN_ACOUSTID_SCORE）结果不得当命中。
 * - L3 文本搜索只有歌名与歌手都对得上、且分数过线才给候选，并且必须由用户确认，
 *   防止同名误配（比如翻唱/同名不同曲）。
 * - ISRC 可能冲突（同一 ISRC 对应多条 recording），取 score 最高且署名匹配者。
 *
 * 本模块只做纯计算，不做网络请求、不读盘；网络与落库由装配层负责。
 */

/** 识别等级：数值越小越优先（L0 最高），用于短路与结果比较 */
export const IDENTITY_LEVELS = ["L0", "L1", "L2", "L3", "L4"] as const;
export type IdentityLevel = (typeof IDENTITY_LEVELS)[number];

/** 识别方法（与缓存 IdentityCache.method 对齐） */
export type IdentityMethod = "cache" | "isrc" | "acoustid" | "text" | "none";

/** AcoustID 指纹命中分数下限；低于此值视为不可信命中，降级处理 */
export const MIN_ACOUSTID_SCORE = 0.5;

/** L3 文本搜索：歌名相似度下限（0~1），低于此值不给候选 */
export const MIN_TEXT_TITLE_SIMILARITY = 0.7;

/** L3 文本搜索：音乐人相似度下限（0~1） */
export const MIN_TEXT_ARTIST_SIMILARITY = 0.6;

/** 本地曲库的标签字段（尽量贴近 music-metadata 的 common 结果） */
export interface ILocalTrackTags {
    title?: unknown;
    artist?: unknown;
    album?: unknown;
    /** ISRC 字段可能以字符串或字符串数组出现 */
    isrc?: unknown;
}

/** 缓存命中的身份（L0 读出的既存结果） */
export interface ICachedIdentity {
    recordingMbid?: string;
    artistMbid?: string;
    releaseGroupMbid?: string;
    /** 缓存时的识别方法，便于 UI 标注来源 */
    method?: IdentityMethod;
    /** 0~1 */
    confidence?: number;
}

/** AcoustID lookup 的单个 result（只挑本模块关心的字段） */
export interface IAcoustIdResult {
    /** 指纹匹配分数 0~1 */
    score?: number;
    /** 该 result 下的 recordings（AcoustID meta=recordings 时给出） */
    recordings?: Array<{
        id?: string;
        title?: string;
        artists?: Array<{ id?: string; name?: string }>;
        releasegroups?: Array<{ id?: string; title?: string }>;
    }>;
}

/** MusicBrainz recording 搜索结果（只挑本模块关心的字段） */
export interface IMbRecordingCandidate {
    id?: string;
    score?: number;
    title?: string;
    /** artist-credit[].name 可能是字符串或 { name } 对象 */
    "artist-credit"?: Array<
        string | { name?: string; artist?: { id?: string; name?: string } }
    >;
    /** 发行日期（YYYY 或 YYYY-MM-DD） */
    firstReleaseDate?: string;
}

/** ISRC 直查返回的 recording 列表项（/ws/2/isrc/<ISRC> 的 recordings[]） */
export interface IIsrcRecording {
    id?: string;
    score?: number;
    title?: string;
    "artist-credit"?: Array<
        string | { name?: string; artist?: { id?: string; name?: string } }
    >;
    releases?: Array<{ date?: string }>;
}

/** 识别结果：最终落点 + 采用的是哪一级 */
export interface IIdentityResolution {
    level: IdentityLevel;
    method: IdentityMethod;
    recordingMbid?: string;
    artistMbid?: string;
    releaseGroupMbid?: string;
    /** 识别出来的曲名（用于回显 / 比对） */
    title?: string;
    artist?: string;
    /** 0~1 */
    confidence: number;
    /** 是否需要用户确认（L3 文本搜索命中时为 true） */
    needsConfirmation: boolean;
    /** 是否降级（L4：仅本地标签） */
    degraded: boolean;
    /** 诊断信息（可选） */
    note?: string;
}

/** 分级识别时各源的原始输入 */
export interface IIdentityInputs {
    tags?: ILocalTrackTags;
    /** L0：已缓存的既存身份 */
    cached?: ICachedIdentity | null;
    /** L1：ISRC 直查返回的 recordings（可能多条） */
    isrcRecordings?: IIsrcRecording[];
    /** L2：AcoustID lookup 的 results */
    acoustidResults?: IAcoustIdResult[];
    /** L3：MusicBrainz recording 搜索候选 */
    textCandidates?: IMbRecordingCandidate[];
    /** 文本搜索被用户确认的候选 MBID（L3 确认闭环） */
    confirmedMbid?: string;
}

/** 文本归一：NFKC + 去首尾空白 + 压缩空白 */
function text(value: unknown): string {
    if (typeof value === "string") {
        return value.normalize("NFKC").trim().replace(/\s+/g, " ");
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    return "";
}

/** 紧凑键：NFKC + 小写 + 只保留字母数字与中日韩文字，用于歌名/歌手比对 */
export function normalizeIdentityKey(value: unknown): string {
    return text(value)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 从 tags.isrc 里提取第一段有效 ISRC。
 * ISRC 形如 CC-XXX-YY-NNNNN（连字符可省），长度 12，由字母数字组成。
 * 入参可能是字符串、字符串数组或 undefined。
 */
export function pickIsrc(value: unknown): string | null {
    const candidates: unknown[] = Array.isArray(value)
        ? value
        : value === undefined || value === null
            ? []
            : [value];
    for (const raw of candidates) {
        const cleaned = normalizeIsrc(raw);
        if (cleaned) {
            return cleaned;
        }
    }
    return null;
}

/**
 * 归一化并校验单条 ISRC：去掉连字符与空白，转大写。
 * 11 位也是合法写法（部分标签省略最后一位校验），接受 11 或 12 位。
 * 不合法返回 null。
 */
export function normalizeIsrc(value: unknown): string | null {
    const raw = text(value).replace(/[\s-]+/g, "").toUpperCase();
    if (!raw || !/^[A-Z0-9]+$/.test(raw)) {
        return null;
    }
    // 标准 12 位（CC XXX YY NNNNN）；历史数据有 11 位写法
    if (raw.length !== 11 && raw.length !== 12) {
        return null;
    }
    // 前两位是两位国家/地区码（字母），第三位起可为字母数字
    if (!/^[A-Z]{2}[A-Z0-9]+$/.test(raw)) {
        return null;
    }
    return raw;
}

/**
 * 曲名/歌手相似度：包含关系记 1，否则用字符 bigram 的 Dice 系数（0~1）。
 * 与 artist-recognition.pure.ts 的 titleSimilarity 口径一致。
 */
export function similarity(a: unknown, b: unknown): number {
    const left = normalizeIdentityKey(a);
    const right = normalizeIdentityKey(b);
    if (!left || !right) {
        return 0;
    }
    if (left === right || left.includes(right) || right.includes(left)) {
        return 1;
    }
    const grams = (s: string): string[] => {
        if (s.length < 2) {
            return [s];
        }
        const out: string[] = [];
        for (let i = 0; i < s.length - 1; i++) {
            out.push(s.slice(i, i + 2));
        }
        return out;
    };
    const leftGrams = grams(left);
    const pool = grams(right);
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
    return (2 * hits) / (leftGrams.length + grams(right).length);
}

/** 从 artist-credit 数组里抽取歌手名（兼容字符串与对象两种形态） */
export function readArtistCredit(
    credit:
        | Array<string | { name?: string; artist?: { id?: string; name?: string } }>
        | undefined,
): { name: string; artistId?: string } {
    if (!Array.isArray(credit) || !credit.length) {
        return { name: "" };
    }
    const parts: string[] = [];
    let artistId: string | undefined;
    for (const item of credit) {
        if (typeof item === "string") {
            if (item.trim()) {
                parts.push(item.trim());
            }
        } else if (item && typeof item === "object") {
            const name = text(item.name) || text(item.artist?.name);
            if (name) {
                parts.push(name);
            }
            if (!artistId && item.artist?.id) {
                artistId = item.artist.id;
            }
        }
    }
    const name = parts.join(" ").trim();
    return artistId ? { name, artistId } : { name };
}

/**
 * 从一组 MusicBrainz recording 搜索候选里挑最匹配的一条。
 * 匹配条件：歌名相似度 ≥ 阈值且歌手相似度 ≥ 阈值；按 score 降序，
 * score 相同时按标题+歌手相似度之和降序，最后按 id 字典序稳定排序。
 * 返回 null 表示没有过线的候选。
 */
export function pickRecordingCandidate(
    candidates: IMbRecordingCandidate[] | undefined,
    title: unknown,
    artist: unknown,
): { candidate: IMbRecordingCandidate; titleSimilarity: number; artistSimilarity: number } | null {
    if (!Array.isArray(candidates) || !candidates.length) {
        return null;
    }
    const targetTitle = text(title);
    const targetArtist = text(artist);
    let best: {
        candidate: IMbRecordingCandidate;
        titleSimilarity: number;
        artistSimilarity: number;
    } | null = null;
    for (const candidate of candidates) {
        if (!candidate || typeof candidate !== "object" || !candidate.id) {
            continue;
        }
        const credit = readArtistCredit(candidate["artist-credit"]);
        const ts = similarity(targetTitle, candidate.title);
        const as = similarity(targetArtist, credit.name);
        if (ts < MIN_TEXT_TITLE_SIMILARITY || as < MIN_TEXT_ARTIST_SIMILARITY) {
            continue;
        }
        const score = typeof candidate.score === "number" ? candidate.score : 0;
        if (
            !best ||
            score > (best.candidate.score ?? 0) ||
            (score === (best.candidate.score ?? 0) &&
                ts + as > best.titleSimilarity + best.artistSimilarity) ||
            (score === (best.candidate.score ?? 0) &&
                ts + as === best.titleSimilarity + best.artistSimilarity &&
                String(candidate.id) < String(best.candidate.id))
        ) {
            best = {
                candidate,
                titleSimilarity: ts,
                artistSimilarity: as,
            };
        }
    }
    return best;
}

/**
 * 在 ISRC 直查返回的多条 recording 里挑最匹配的一条。
 * ISRC 可能冲突，取 score 最高且（若有标签）与本地歌名/歌手最贴合者。
 */
export function pickIsrcRecording(
    recordings: IIsrcRecording[] | undefined,
    tags?: ILocalTrackTags,
): IIsrcRecording | null {
    if (!Array.isArray(recordings) || !recordings.length) {
        return null;
    }
    const targetTitle = text(tags?.title);
    const targetArtist = text(tags?.artist);
    let best: IIsrcRecording | null = null;
    let bestScore = -1;
    for (const rec of recordings) {
        if (!rec || !rec.id) {
            continue;
        }
        const credit = readArtistCredit(rec["artist-credit"]);
        const titleFit = targetTitle ? similarity(targetTitle, rec.title) : 1;
        const artistFit = targetArtist ? similarity(targetArtist, credit.name) : 1;
        // 综合分：MusicBrainz 原始 score（若有）权重最高，其次贴合度
        const mbScore = typeof rec.score === "number" ? rec.score : 0;
        const fit = (titleFit + artistFit) / 2;
        const total = mbScore * 0.5 + fit * 0.5;
        if (total > bestScore) {
            best = rec;
            bestScore = total;
        }
    }
    return best;
}

/**
 * 从 AcoustID lookup 的 results 里挑分数最高的命中，并提取身份。
 * 只保留 score ≥ MIN_ACOUSTID_SCORE 且能拿到 recording MBID 的结果。
 * 在同一个结果里优先取第一个带 id 的 recording；artist/releasegroup 随之带出。
 */
export function pickAcoustIdIdentity(
    results: IAcoustIdResult[] | undefined,
): {
    recordingMbid: string;
    artistMbid?: string;
    releaseGroupMbid?: string;
    title?: string;
    artist?: string;
    score: number;
} | null {
    if (!Array.isArray(results) || !results.length) {
        return null;
    }
    let best: IAcoustIdResult | null = null;
    for (const result of results) {
        if (!result || typeof result !== "object") {
            continue;
        }
        const score = typeof result.score === "number" ? result.score : 0;
        if (score < MIN_ACOUSTID_SCORE) {
            continue;
        }
        const hasRecording =
            Array.isArray(result.recordings) &&
            result.recordings.some((r) => r && r.id);
        if (!hasRecording) {
            continue;
        }
        if (!best || score > (best.score ?? 0)) {
            best = result;
        }
    }
    if (!best) {
        return null;
    }
    const recording = best.recordings?.find((r) => r && r.id);
    if (!recording?.id) {
        return null;
    }
    const artist = recording.artists?.find((a) => a && a.id);
    const releaseGroup = recording.releasegroups?.find((r) => r && r.id);
    return {
        recordingMbid: recording.id,
        artistMbid: artist?.id,
        releaseGroupMbid: releaseGroup?.id,
        title: text(recording.title),
        artist: text(artist?.name),
        score: best.score ?? 0,
    };
}

/** 由 recording 的歌手 credit 取 artistMbid（若 credit 里带 artist.id） */
function artistIdFromCredit(
    credit:
        | Array<string | { name?: string; artist?: { id?: string; name?: string } }>
        | undefined,
): string | undefined {
    return readArtistCredit(credit).artistId;
}

/**
 * 核心入口：按 L0→L1→L2→L3→L4 短路，产出最终身份。
 * 纯函数，不产生副作用；调用方（装配层）负责发起各源请求并回填 inputs。
 */
export function resolveIdentity(inputs: IIdentityInputs): IIdentityResolution {
    const tags = inputs.tags ?? {};
    const localTitle = text(tags.title);
    const localArtist = text(tags.artist);

    // L0：本地缓存
    const cached = inputs.cached;
    if (cached && cached.recordingMbid && cached.method !== "none") {
        return {
            level: "L0",
            method: "cache",
            recordingMbid: cached.recordingMbid,
            artistMbid: cached.artistMbid,
            releaseGroupMbid: cached.releaseGroupMbid,
            title: localTitle || undefined,
            artist: localArtist || undefined,
            confidence:
                typeof cached.confidence === "number" ? cached.confidence : 1,
            needsConfirmation: false,
            degraded: false,
        };
    }

    // L1：ISRC 直查（需要本地标签里有 ISRC，且调用方回填了直查结果）
    const isrc = pickIsrc(tags.isrc);
    if (isrc && Array.isArray(inputs.isrcRecordings) && inputs.isrcRecordings.length) {
        const rec = pickIsrcRecording(inputs.isrcRecordings, tags);
        if (rec?.id) {
            const credit = readArtistCredit(rec["artist-credit"]);
            return {
                level: "L1",
                method: "isrc",
                recordingMbid: rec.id,
                artistMbid: artistIdFromCredit(rec["artist-credit"]),
                title: text(rec.title) || localTitle || undefined,
                artist: credit.name || localArtist || undefined,
                confidence: 0.95,
                needsConfirmation: false,
                degraded: false,
            };
        }
    }

    // L2：AcoustID 音频指纹
    const acoustid = pickAcoustIdIdentity(inputs.acoustidResults);
    if (acoustid) {
        return {
            level: "L2",
            method: "acoustid",
            recordingMbid: acoustid.recordingMbid,
            artistMbid: acoustid.artistMbid,
            releaseGroupMbid: acoustid.releaseGroupMbid,
            title: acoustid.title || localTitle || undefined,
            artist: acoustid.artist || localArtist || undefined,
            // 指纹分数本身就是置信度，范围 0~1
            confidence: Math.min(1, Math.max(0, acoustid.score)),
            needsConfirmation: false,
            degraded: false,
        };
    }

    // L3：文本搜索（需要用户确认；若调用方已回填 confirmedMbid 则视为已确认）
    const confirmed = text(inputs.confirmedMbid);
    const candidate = pickRecordingCandidate(
        inputs.textCandidates,
        localTitle,
        localArtist,
    );
    if (candidate && candidate.candidate.id) {
        const credit = readArtistCredit(candidate.candidate["artist-credit"]);
        const isConfirmed = !!confirmed && confirmed === candidate.candidate.id;
        return {
            level: "L3",
            method: "text",
            recordingMbid: candidate.candidate.id,
            artistMbid: artistIdFromCredit(
                candidate.candidate["artist-credit"],
            ),
            title: text(candidate.candidate.title) || localTitle || undefined,
            artist: credit.name || localArtist || undefined,
            confidence: Math.min(
                1,
                (candidate.titleSimilarity + candidate.artistSimilarity) / 2,
            ),
            needsConfirmation: !isConfirmed,
            degraded: false,
        };
    }
    if (confirmed) {
        // 用户已确认但候选列表没带出（极端兜底），直接采用确认值
        return {
            level: "L3",
            method: "text",
            recordingMbid: confirmed,
            title: localTitle || undefined,
            artist: localArtist || undefined,
            confidence: 0.7,
            needsConfirmation: false,
            degraded: false,
        };
    }

    // L4：降级——仅本地标签，未联网匹配
    return {
        level: "L4",
        method: "none",
        title: localTitle || undefined,
        artist: localArtist || undefined,
        confidence: 0,
        needsConfirmation: false,
        degraded: true,
        note: "no_online_match",
    };
}

/**
 * 生成身份缓存的本地键：文件路径 + 大小 + mtime 的稳定哈希串。
 * 不依赖 crypto，用简单 FNV-1a 32 位哈希（够用且零依赖），
 * 相同输入恒得相同输出；文件被替换（大小或 mtime 变化）则键变化。
 */
export function identityCacheKey(
    path: string,
    size: number,
    mtimeMs: number,
): string {
    const source = `${text(path)}|${Math.trunc(size)}|${Math.trunc(mtimeMs)}`;
    let hash = 0x811c9dc5;
    for (let i = 0; i < source.length; i++) {
        hash ^= source.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `id_${(hash >>> 0).toString(16)}`;
}

/** 是否需要用户确认（用于 UI 开关）——L3 未确认时为 true */
export function needsUserConfirmation(resolution: IIdentityResolution): boolean {
    return resolution.level === "L3" && resolution.needsConfirmation;
}
