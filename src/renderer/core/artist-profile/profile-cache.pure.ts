/**
 * 档案缓存的纯逻辑（零依赖）。
 *
 * 只做三件事：生成缓存键、判断 TTL 是否新鲜、判断档案是否「有料可存」。
 * 不碰 Dexie、不碰网络、不读系统时间（now 由调用方传入）——
 * 便于 node:test 直接断言，符合项目 pure 模块约定。
 */

/** 档案缓存保留时长：30 天（毫秒） */
export const PROFILE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** 归一化文本：去首尾空白、折叠内部空白、转小写 */
export function normalizeCacheText(value: string | undefined): string {
    return String(value ?? "")
        .trim()
        .replace(/\s+/g, " ")
        .toLowerCase();
}

/** 歌曲档案缓存键：有 MBID 用 MBID，否则用归一化的标题 + 歌手 */
export function songCacheKey(input: {
    recordingMbid?: string;
    title?: string;
    artist?: string;
}): string {
    const mbid = String(input.recordingMbid ?? "").trim();
    if (mbid) {
        return `song:mb:${mbid.toLowerCase()}`;
    }
    return `song:text:${normalizeCacheText(input.title)}|${normalizeCacheText(
        input.artist,
    )}`;
}

/**
 * 歌手档案缓存键：有 MBID 用 MBID，否则用归一化的歌手名。
 * includeSimilar 会多拉一次 Last.fm，结果不同，故用后缀区分，避免混用。
 */
export function artistCacheKey(input: {
    artistMbid?: string;
    artistName?: string;
    includeSimilar?: boolean;
}): string {
    const mbid = String(input.artistMbid ?? "").trim();
    const suffix = input.includeSimilar ? ":similar" : "";
    if (mbid) {
        return `artist:mb:${mbid.toLowerCase()}${suffix}`;
    }
    return `artist:text:${normalizeCacheText(input.artistName)}${suffix}`;
}

/**
 * 缓存是否新鲜（未过期）。
 * 边界：恰好等于 TTL 视为仍新鲜（与 source-fallback 的 > TTL 判过期一致）。
 */
export function isFresh(at: number, now: number): boolean {
    if (!Number.isFinite(at) || !Number.isFinite(now) || at <= 0) {
        return false;
    }
    return now - at <= PROFILE_TTL_MS;
}

/**
 * 档案是否有实质内容，值得缓存。
 *
 * 三源全失败时 merge 仍会回显输入的 title / name，但 availability 全 false、
 * 各字段数组为空 —— 这种「空壳」不缓存，否则会长期占据缓存、挡住后续重试。
 */
export function hasProfileContent(
    profile: unknown,
    kind: "song" | "artist",
): boolean {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
        return false;
    }
    const p = profile as Record<string, unknown>;

    // 任一数据源命中即视为有内容（最可靠信号）
    const avail = p.availability;
    if (avail && typeof avail === "object") {
        const a = avail as Record<string, unknown>;
        if (a.musicbrainz === true || a.theaudiodb === true || a.lastfm === true) {
            return true;
        }
    }

    // 兜底：结构化字段确有内容
    const listKeys =
        kind === "song"
            ? ["writers", "genres"]
            : ["genres", "similar", "tags", "images"];
    for (const key of listKeys) {
        const v = p[key];
        if (Array.isArray(v) && v.length > 0) {
            return true;
        }
    }

    const fieldKeys =
        kind === "song"
            ? ["background", "releaseDate", "year"]
            : ["bio", "formedYear", "country", "listeners", "playcount"];
    for (const key of fieldKeys) {
        const v = p[key];
        if (!v || typeof v !== "object") {
            continue;
        }
        const val = (v as Record<string, unknown>).value;
        if (
            (typeof val === "string" && val.trim().length > 0) ||
            (typeof val === "number" && val > 0)
        ) {
            return true;
        }
    }

    return false;
}
