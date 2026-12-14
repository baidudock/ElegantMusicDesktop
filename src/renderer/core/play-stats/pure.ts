/**
 * 播放统计的纯逻辑（零依赖，可被 node:test 直接加载）。
 *
 * 只做「输入 → 输出」的判定与聚合，不碰播放器、不碰 DOM、不碰持久化。
 * 口径见 docs/superpowers/specs/2026-12-06-play-stats-design.md §3。
 *
 * 唯一例外是相对引用同为零依赖的歌名提取纯模块，保证合并口径与展示层一致。
 */

import { extractTrackTitle } from "../track-title/pure.ts";

/** 数据结构版本；读到不认识的版本由 normalizeStats 兜底 */
export const PLAY_STATS_VERSION = 1;

/** 一次「播放」的最低有效秒数（duration 未知时使用） */
export const MIN_EFFECTIVE_SECONDS = 15;

/** 进度增量的合法上限（秒）：超过视为 seek / 挂起 / 跨歌曲，不计入 */
export const MAX_PROGRESS_DELTA = 2;

/** 按日聚合的保留天数，防止 days 无限膨胀 */
export const DAY_KEEP_LIMIT = 400;

/** Top 榜取数上限（保留前 10 页 × 每页 20 首 = 200 首） */
export const TOP_TRACKS_LIMIT = 200;

/** Top 榜每页条数 */
export const TOP_TRACKS_PAGE_SIZE = 20;

export interface ITrackIdentity {
    platform?: unknown;
    id?: unknown;
    title?: unknown;
    artist?: unknown;
    duration?: unknown;
}

export interface ITrackStat {
    platform: string;
    id: string;
    title: string;
    artist: string;
    playCount: number;
    totalSeconds: number;
    lastPlayedAt: number;
}

export interface IDayStat {
    playCount: number;
    totalSeconds: number;
}

export interface IPlayStatsData {
    version: number;
    updatedAt: number;
    tracks: Record<string, ITrackStat>;
    days: Record<string, IDayStat>;
}

export interface IPeriodStat {
    playCount: number;
    totalSeconds: number;
}

export interface IStatsSummary {
    today: IPeriodStat;
    week: IPeriodStat;
    month: IPeriodStat;
    all: IPeriodStat;
    distinctTracks: number;
    activeDays: number;
}

/** 曲目唯一键；platform/id 缺失时用占位，避免 undefined 串进 key */
export function makeTrackKey(platform: unknown, id: unknown): string {
    const p = typeof platform === "string" && platform ? platform : "_";
    const i = id === null || id === undefined || id === "" ? "_" : String(id);
    return `${p}:${i}`;
}

/** 本地日期 YYYY-MM-DD（不用 UTC，避免跨零点错日） */
export function dayKey(timestamp: number): string {
    const d = new Date(timestamp);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

/**
 * 有效播放增量：只在 0 < delta <= MAX_PROGRESS_DELTA 时返回增量，否则 0。
 * 拖进度条回退、AB 循环跳回 A、切歌归零、大跳跃都在这里被过滤。
 */
export function validDelta(previous: number, current: number): number {
    if (!Number.isFinite(previous) || !Number.isFinite(current)) {
        return 0;
    }
    const delta = current - previous;
    return delta > 0 && delta <= MAX_PROGRESS_DELTA ? delta : 0;
}

/** 本次累计有效秒数是否算作「一次播放」 */
export function shouldCountPlay(
    effectiveSeconds: number,
    duration: number,
): boolean {
    const seconds = Number.isFinite(effectiveSeconds) ? effectiveSeconds : 0;
    const threshold =
    Number.isFinite(duration) && duration > 0
        ? Math.min(MIN_EFFECTIVE_SECONDS, duration / 2)
        : MIN_EFFECTIVE_SECONDS;
    return seconds >= threshold;
}

export function emptyStats(): IPlayStatsData {
    return {
        version: PLAY_STATS_VERSION,
        updatedAt: 0,
        tracks: {},
        days: {},
    };
}

function nonNegative(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function asString(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/**
 * 容错解析持久化数据：坏字段 / 老版本 / null 都回退到空或零值，
 * 绝不让统计模块在启动时抛错拖垮应用。
 */
export function normalizeStats(raw: unknown): IPlayStatsData {
    if (!raw || typeof raw !== "object") {
        return emptyStats();
    }
    const source = raw as Partial<IPlayStatsData>;
    const tracks: Record<string, ITrackStat> = {};
    if (source.tracks && typeof source.tracks === "object") {
        for (const [key, value] of Object.entries(source.tracks)) {
            if (!value || typeof value !== "object") {
                continue;
            }
            const v = value as Partial<ITrackStat>;
            tracks[key] = {
                platform: asString(v.platform),
                id: asString(v.id),
                title: asString(v.title),
                artist: asString(v.artist),
                playCount: Math.floor(nonNegative(v.playCount)),
                totalSeconds: nonNegative(v.totalSeconds),
                lastPlayedAt: nonNegative(v.lastPlayedAt),
            };
        }
    }
    const days: Record<string, IDayStat> = {};
    if (source.days && typeof source.days === "object") {
        for (const [key, value] of Object.entries(source.days)) {
            if (!value || typeof value !== "object") {
                continue;
            }
            const v = value as Partial<IDayStat>;
            days[key] = {
                playCount: Math.floor(nonNegative(v.playCount)),
                totalSeconds: nonNegative(v.totalSeconds),
            };
        }
    }
    return {
        version: PLAY_STATS_VERSION,
        updatedAt: nonNegative(source.updatedAt),
        tracks,
        days,
    };
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * 结算一首歌：把本次累计的有效秒数并入曲目与当日聚合（纯函数，返回新对象）。
 *
 * 默认「本次秒数达标 → playCount +1」。定时 flush 会分段结算同一首歌，
 * 因此额外提供两个参数让调用方接管计数：
 * - `countPlay=false`：只累计时长，绝不增加 playCount（flush 时用）；
 * - `countedSeconds`：用「本首歌累计总秒数」而非「本次增量」判定是否达标，
 *   避免分段后每段都不达标导致漏计。
 */
export function mergePlay(
    stats: IPlayStatsData,
    track: ITrackIdentity,
    effectiveSeconds: number,
    now: number,
    countPlay: boolean = true,
    countedSeconds: number = effectiveSeconds,
): IPlayStatsData {
    const seconds = round2(nonNegative(effectiveSeconds));
    const counted =
    countPlay && shouldCountPlay(countedSeconds, Number(track.duration));
    const key = makeTrackKey(track.platform, track.id);
    const previousTrack = stats.tracks[key];
    const nextTrack: ITrackStat = {
        platform: asString(track.platform),
        id: asString(track.id),
        title: asString(track.title),
        artist: asString(track.artist),
        playCount: Math.floor(nonNegative(previousTrack?.playCount)) + (counted ? 1 : 0),
        totalSeconds: round2(nonNegative(previousTrack?.totalSeconds) + seconds),
        lastPlayedAt: now,
    };

    const dk = dayKey(now);
    const previousDay = stats.days[dk];
    const nextDay: IDayStat = {
        playCount: Math.floor(nonNegative(previousDay?.playCount)) + (counted ? 1 : 0),
        totalSeconds: round2(nonNegative(previousDay?.totalSeconds) + seconds),
    };

    return {
        version: PLAY_STATS_VERSION,
        updatedAt: now,
        tracks: { ...stats.tracks, [key]: nextTrack },
        days: { ...stats.days, [dk]: nextDay },
    };
}

/** Top 榜：次数优先，其次累计时长，最后最近播放时间 */
export function topTracks(stats: IPlayStatsData, limit: number): ITrackStat[] {
    const n = Math.max(0, Math.floor(Number(limit) || 0));
    return Object.values(stats.tracks)
        .slice()
        .sort(
            (a, b) =>
                b.playCount - a.playCount ||
                b.totalSeconds - a.totalSeconds ||
                b.lastPlayedAt - a.lastPlayedAt,
        )
        .slice(0, n);
}

/**
 * 分页切片：把有序列表切成第 page 页（1 起），返回该页数据与总页数。
 * 零依赖纯函数；page 越界会钳制到 [1, totalPages]，空列表 totalPages 至少为 1。
 */
export function paginate<T>(items: T[], page: number, pageSize: number): {
    items: T[];
    page: number;
    totalPages: number;
    total: number;
} {
    const size = Math.max(1, Math.floor(Number(pageSize) || 0));
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / size));
    const safePage = Math.min(Math.max(1, Math.floor(Number(page) || 1)), totalPages);
    const start = (safePage - 1) * size;
    return {
        items: items.slice(start, start + size),
        page: safePage,
        totalPages,
        total,
    };
}

function zeroPeriod(): IPeriodStat {
    return { playCount: 0, totalSeconds: 0 };
}

function addPeriod(target: IPeriodStat, day: IDayStat): void {
    target.playCount += day.playCount;
    target.totalSeconds = round2(target.totalSeconds + day.totalSeconds);
}

/** 本周周一的 YYYY-MM-DD（周一为一周起点） */
function weekStartKey(now: number): string {
    const d = new Date(now);
    const mondayOffset = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - mondayOffset);
    return dayKey(d.getTime());
}

function monthPrefix(now: number): string {
    return dayKey(now).slice(0, 7);
}

/** 概览：今日 / 本周 / 本月 / 累计，外加去重曲目数与活跃天数 */
export function summarize(stats: IPlayStatsData, now: number): IStatsSummary {
    const today = zeroPeriod();
    const week = zeroPeriod();
    const month = zeroPeriod();
    const all = zeroPeriod();

    const todayKey = dayKey(now);
    const weekKey = weekStartKey(now);
    const monthKey = monthPrefix(now);

    for (const [key, day] of Object.entries(stats.days)) {
        addPeriod(all, day);
        if (key === todayKey) {
            addPeriod(today, day);
        }
        if (key >= weekKey && key <= todayKey) {
            addPeriod(week, day);
        }
        if (key.startsWith(monthKey) && key <= todayKey) {
            addPeriod(month, day);
        }
    }

    return {
        today,
        week,
        month,
        all,
        distinctTracks: Object.keys(stats.tracks).length,
        activeDays: Object.keys(stats.days).length,
    };
}

/** 保留最近 keepDays 天的按日数据（字符串比较等价于日期比较） */
export function pruneDays(
    stats: IPlayStatsData,
    now: number,
    keepDays: number = DAY_KEEP_LIMIT,
): IPlayStatsData {
    const raw = Number(keepDays);
    const keep =
    Number.isFinite(raw) && raw > 0
        ? Math.max(1, Math.floor(raw))
        : DAY_KEEP_LIMIT;
    const cutoff = dayKey(now - keep * 86_400_000);
    const days: Record<string, IDayStat> = {};
    for (const [key, value] of Object.entries(stats.days)) {
        if (key >= cutoff) {
            days[key] = value;
        }
    }
    return { ...stats, days };
}

function pad2(value: number): string {
    return String(value).padStart(2, "0");
}

/** 纯数字时长，跨语言通用：>=1 小时显示 H:MM:SS，否则 M:SS */
export function formatDuration(seconds: number): string {
    const numeric = Number(seconds);
    const total = Number.isFinite(numeric) ? Math.max(0, Math.floor(numeric)) : 0;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

// ------------------------------------------------------------ 排序与同名合并

/** 榜单可排序的列 */
export type TrackSortKey = "playCount" | "totalSeconds" | "title" | "artist";

/** 排序方向 */
export type SortDirection = "asc" | "desc";

/** 同名歌曲合并口径：off 不合并；normalize 只合并写法差异；aggressive 额外剥离版本标注 */
export type MergeMode = "off" | "normalize" | "aggressive";

/** 合并后的榜单条目：ITrackStat 的超集，额外携带来源信息便于诊断与回滚 */
export interface IMergedTrack extends ITrackStat {
    /** 合并进来的原始条目数；1 表示未发生过合并 */
    mergedCount: number;
    /** 被合并条目的原始 key（platform:id） */
    sourceKeys: string[];
}

/** 文本归一化：NFKC 全半角统一 + 小写 + 空白压缩 + 去首尾装饰符 */
export function normalizeTrackText(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return value
        .normalize("NFKC")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .replace(/^[\s"'“”‘’·.,\-—_/\\|]+|[\s"'“”‘’·.,\-—_/\\|]+$/g, "")
        .trim();
}

/** 歌手归一化：保守，只统一写法，不拆分多歌手（避免不同合唱组合被误并） */
export function normalizeArtist(value: unknown): string {
    return normalizeTrackText(value);
}

/**
 * 标题归一化。
 * - `aggressive=false`：只统一全半角 / 大小写 / 空白 / 首尾装饰符；
 * - `aggressive=true`：额外剥离【前缀标签】、括号内的版本与来源标注
 *   （Live / Remix / 伴奏 / From "…" 等）以及游离的常见版本词。
 *
 * 宽松档会先复用歌名提取（与展示层、统计写入共用同一口径），
 * 这样历史遗留的「视频标题式」脏歌名能和新的干净歌名归到同一组。
 */
export function normalizeTrackTitle(
    value: unknown,
    aggressive: boolean = false,
): string {
    let text = normalizeTrackText(value);
    if (!aggressive || !text) {
        return text;
    }
    const extracted = extractTrackTitle(text);
    if (extracted.changed) {
        text = normalizeTrackText(extracted.title);
    }
    // 【贾斯汀汀布莱克】Justin Timberlake - Cry Me A River
    text = text.replace(/^[【[][^】\]]{0,40}[】\]]\s*/g, "");
    // 括号内一律按版本 / 来源标注处理："(Live)"、"（伴奏）"、"[Remix]"
    text = text.replace(/[（(【[][^）)\]】]*[）)\]】]/g, " ");
    // 没写在括号里的常见版本词
    text = text.replace(
        /(伴奏|纯音乐|试听版|完整版|原版|无损|中英字幕|字幕|动态简谱|演唱|mv版?|live版?|remix版?|remaster(?:ed)?|radio edit|explicit|instrumental|demo|cover)/gi,
        " ",
    );
    return normalizeTrackText(text);
}

/** 生成合并分组键：标题 + 歌手同时相等才允许合并 */
function mergeGroupKey(item: ITrackStat, aggressive: boolean): string {
    let title = normalizeTrackTitle(item.title, aggressive);
    const artist = normalizeArtist(item.artist);
    if (aggressive && artist) {
        // "歌名 - 歌手" 与 "歌手 - 歌名" 在 artist 一致时视为同一首
        if (title.endsWith(` - ${artist}`)) {
            title = title.slice(0, -(artist.length + 3)).trim();
        }
        if (title.startsWith(`${artist} - `)) {
            title = title.slice(artist.length + 3).trim();
        }
    }
    // 归一化后无标题的条目单独成组，避免一堆无名记录被错误聚合
    return title
        ? `${title}|${artist}`
        : `__solo__|${makeTrackKey(item.platform, item.id)}`;
}

/**
 * 展示层合并同名歌曲：只在内存里聚合，不改写持久化数据，可随时关掉回滚。
 * 合并后 playCount / totalSeconds 求和、lastPlayedAt 取最大，
 * 显示名取「播放次数最多 → 时长最长 → 最近播放」的代表条目。
 */
export function mergeEquivalentTracks(
    tracks: ITrackStat[],
    mode: MergeMode,
): IMergedTrack[] {
    const solo = (item: ITrackStat): IMergedTrack => ({
        ...item,
        mergedCount: 1,
        sourceKeys: [makeTrackKey(item.platform, item.id)],
    });
    if (mode === "off") {
        return tracks.map(solo);
    }

    const aggressive = mode === "aggressive";
    const groups = new Map<string, ITrackStat[]>();
    for (const item of tracks) {
        const key = mergeGroupKey(item, aggressive);
        const group = groups.get(key);
        if (group) {
            group.push(item);
        } else {
            groups.set(key, [item]);
        }
    }

    const result: IMergedTrack[] = [];
    for (const group of groups.values()) {
        const representative = group
            .slice()
            .sort(
                (a, b) =>
                    b.playCount - a.playCount ||
                    b.totalSeconds - a.totalSeconds ||
                    b.lastPlayedAt - a.lastPlayedAt,
            )[0];
        let playCount = 0;
        let totalSeconds = 0;
        let lastPlayedAt = 0;
        for (const item of group) {
            playCount += Math.floor(nonNegative(item.playCount));
            totalSeconds = round2(totalSeconds + nonNegative(item.totalSeconds));
            lastPlayedAt = Math.max(lastPlayedAt, nonNegative(item.lastPlayedAt));
        }
        result.push({
            platform: representative.platform,
            id: representative.id,
            title: representative.title,
            artist: representative.artist,
            playCount,
            totalSeconds,
            lastPlayedAt,
            mergedCount: group.length,
            sourceKeys: group.map((item) => makeTrackKey(item.platform, item.id)),
        });
    }
    return result;
}

/** 稳定 tie-break，保证同一批数据每次排序结果一致 */
function trackTieBreak(a: ITrackStat, b: ITrackStat): number {
    return makeTrackKey(a.platform, a.id).localeCompare(
        makeTrackKey(b.platform, b.id),
    );
}

/** 榜单排序；文本列空值恒排最后，不随升降序反转 */
export function sortTracks<T extends ITrackStat>(
    tracks: T[],
    key: TrackSortKey,
    direction: SortDirection = "desc",
): T[] {
    const dir = direction === "asc" ? 1 : -1;
    return tracks.slice().sort((a, b) => {
        let cmp: number;
        if (key === "title" || key === "artist") {
            const av = normalizeTrackText(a[key]);
            const bv = normalizeTrackText(b[key]);
            if (!av || !bv) {
                if (av === bv) {
                    return trackTieBreak(a, b);
                }
                return av ? -1 : 1;
            }
            cmp = av.localeCompare(bv, "zh-Hans-CN", {
                numeric: true,
                sensitivity: "base",
            });
        } else {
            cmp = nonNegative(a[key]) - nonNegative(b[key]);
        }
        return cmp !== 0 ? cmp * dir : trackTieBreak(a, b);
    });
}

// ------------------------------------------------ 矫正后重建统计（持久化口径）

/** 名字解析结果，由装配层注入（尊重 music-meta 覆盖 + 语料库） */
export interface INameResolution {
    title: string;
    artist: string;
}

export interface IStatsRebuildResult {
    /** 重建后的完整统计（可直接替换持久化数据） */
    stats: IPlayStatsData;
    /** 重建前的曲目条数 */
    beforeCount: number;
    /** 重建后的曲目条数 */
    afterCount: number;
    /** 歌名或歌手被刷新（矫正）的条目数 */
    renamedCount: number;
    /** 发生合并的分组数 */
    mergedGroups: number;
    /** 因合并减少的条目数 */
    mergedAway: number;
}

/**
 * 矫正后重建播放统计（零依赖纯函数）。
 *
 * 两步：
 * 1. 用 `resolve(track)` 把每条历史记录的名字刷新到矫正后的值；
 *    resolve 由装配层注入（读 music-meta 覆盖 + 歌名词料库）。
 * 2. 按「歌名 + 歌手名都相同」把记录合并成一条，口径与展示层 normal 档一致：
 *    playCount / totalSeconds 求和、lastPlayedAt 取最大，
 *    显示名取组内播放次数最多的代表条目（矫正后的名字）。
 *
 * 约束：
 * - 按日聚合 days 原样保留（重算歌名不改变每日总量，历史趋势不丢）；
 * - 无标题记录不与其他记录合并（同 mergeGroupKey 的 solo 规则）；
 * - resolve 返回空串时回退到原值，绝不因矫正把历史名字清掉。
 */
export function rebuildStatsAfterCorrection(
    stats: IPlayStatsData,
    resolve: (track: ITrackStat) => INameResolution,
    now: number,
): IStatsRebuildResult {
    const source = Object.values(stats.tracks);
    const groups = new Map<string, ITrackStat[]>();
    let renamedCount = 0;

    for (const track of source) {
        const resolved = resolve(track) ?? { title: "", artist: "" };
        const newTitle = asString(resolved.title) || track.title;
        const newArtist = asString(resolved.artist) || track.artist;
        if (newTitle !== track.title || newArtist !== track.artist) {
            renamedCount++;
        }
        const refreshed: ITrackStat = {
            ...track,
            title: newTitle,
            artist: newArtist,
        };
        const key = mergeGroupKey(refreshed, false);
        const group = groups.get(key);
        if (group) {
            group.push(refreshed);
        } else {
            groups.set(key, [refreshed]);
        }
    }

    const tracks: Record<string, ITrackStat> = {};
    let mergedGroups = 0;
    for (const group of groups.values()) {
        if (group.length > 1) {
            mergedGroups++;
        }
        const representative = group
            .slice()
            .sort(
                (a, b) =>
                    b.playCount - a.playCount ||
                    b.totalSeconds - a.totalSeconds ||
                    b.lastPlayedAt - a.lastPlayedAt ||
                    trackTieBreak(a, b),
            )[0];
        let playCount = 0;
        let totalSeconds = 0;
        let lastPlayedAt = 0;
        for (const item of group) {
            playCount += Math.floor(nonNegative(item.playCount));
            totalSeconds = round2(totalSeconds + nonNegative(item.totalSeconds));
            lastPlayedAt = Math.max(lastPlayedAt, nonNegative(item.lastPlayedAt));
        }
        tracks[makeTrackKey(representative.platform, representative.id)] = {
            platform: representative.platform,
            id: representative.id,
            title: representative.title,
            artist: representative.artist,
            playCount,
            totalSeconds,
            lastPlayedAt,
        };
    }

    return {
        stats: {
            version: PLAY_STATS_VERSION,
            updatedAt: now,
            tracks,
            days: { ...stats.days },
        },
        beforeCount: source.length,
        afterCount: Object.keys(tracks).length,
        renamedCount,
        mergedGroups,
        mergedAway: source.length - Object.keys(tracks).length,
    };
}
