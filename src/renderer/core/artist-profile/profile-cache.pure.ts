/**
 * 档案缓存的纯逻辑（零依赖）。
 *
 * 只做四件事：生成缓存键、判断 TTL 是否新鲜、判断档案是否「有料可存」、
 * 判断缓存里的歌手档案是否与查询名对得上。
 * 不碰 Dexie、不碰网络、不读系统时间（now 由调用方传入）——
 * 便于 node:test 直接断言，符合项目 pure 模块约定。
 */

import { isArtistNameMatch } from "./match-quality.pure.ts";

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
 *
 * ⚠️ `:v2` 是 2026-12-25 的取数口径修正带来的版本位：
 * iTunes / TheAudioDB 的模糊搜索会把**同名实体**排在前面
 * （实测查「Natania」命中的是另一个人「Natania Lalwani」）。
 * 修正后的取数只优先采纳完全相等的候选，但**旧版本写入的错配记录**
 * 读路径校验（`isCachedArtistProfileValid` 用宽松的 `isArtistNameMatch`）
 * 仍会判为有效 —— 字符串关系上「Natania Lalwani」与「Natania」
 * 无法与「Idina Menzel (Idina Menzel)」这类合法写法区分。
 * 因此直接给缓存键升版，让旧错配记录一次性失效、重新按新口径取数。
 * 代价是升级后所有歌手档案缓存重建一次（每个条目一次请求）。
 */
export function artistCacheKey(input: {
    artistMbid?: string;
    artistName?: string;
    includeSimilar?: boolean;
}): string {
    const mbid = String(input.artistMbid ?? "").trim();
    const suffix = input.includeSimilar ? ":similar" : "";
    if (mbid) {
        return `artist:mb:${mbid.toLowerCase()}${suffix}:v2`;
    }
    return `artist:text:${normalizeCacheText(input.artistName)}${suffix}:v2`;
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
 * 缓存里的歌手档案是否**与查询名对得上**。
 *
 * ## 为什么需要这一层（2026-12-20）
 *
 * 修复前的实现把「查到的第一个结果」直接当成查询对象写进缓存。
 * iTunes 的搜索是模糊匹配：查「同学们的音乐君」（B 站 UP 主名）返回
 * **「蚂蚁同学们」**（Mandopop 艺人），于是缓存里存下了
 * `cacheKey = artist:text:同学们的音乐君:similar`
 * → `profile.name = 蚂蚁同学们` 的错配记录。
 *
 * 修复后新增的**写盘前**校验（`isArtistNameMatch`）挡住了新产生的错配，
 * 但**已经写进缓存的旧记录仍在** —— 读路径不做任何校验，
 * 30 天 TTL 内每次打开歌手档案都会命中那条错记录。
 *
 * 所以读路径也要验一次：缓存里的 `profile.name` 必须与查询名匹配，
 * 否则视为无效缓存（返回 null，走重新查询）。
 *
 * @param profile    缓存里的档案对象
 * @param queryName  查询时用的歌手名（有 MBID 时传 undefined，跳过校验）
 */
export function isCachedArtistProfileValid(
    profile: unknown,
    queryName: unknown,
): boolean {
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
        return false;
    }
    const name = (profile as Record<string, unknown>).name;
    // 缓存里没有名字（理论上不该发生）→ 视为无效
    if (typeof name !== "string" || !name.trim()) {
        return false;
    }
    const query = typeof queryName === "string" ? queryName.trim() : "";
    // 没有查询名（按 MBID 命中）→ 无法比对，放行
    if (!query) {
        return true;
    }
    return isArtistNameMatch(name, query);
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
