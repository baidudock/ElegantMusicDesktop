/**
 * 三源字段合并（零依赖纯模块）。
 *
 * 把 MusicBrainz / TheAudioDB / Last.fm 的原始响应压成统一的
 * ArtistProfile / SongProfile，并处理跨源冲突。只做纯计算，不做网络、
 * 不读盘、不依赖别名 —— 便于 node:test 直接断言。
 *
 * 字段裁决原则（与接入方案第四节一致）：
 * - 年份：优先 MusicBrainz 最早发行日期，其次 TheAudioDB intFormedYear
 * - 传记：优先 TheAudioDB 中文传记，其次 Last.fm 中文简介
 * - 封面：仅取 TheAudioDB（需带来源标注）
 * - 每个展示字段都带来源标注，避免把社区内容冒充权威
 * - 获奖记录无免费结构化源：不伪造，字段留空并标记 notAvailable
 */

import { toSimplifiedChinese } from "./zh-convert.pure.ts";

/* ------------------------------------------------------------------ *
 * 统一输出结构
 * ------------------------------------------------------------------ */

/** 字段来源标注 */
export type FieldSource =
    | "musicbrainz"
    | "theaudiodb"
    | "lastfm"
    | "itunes"
    | "baike"
    | "wikipedia"
    | "local"
    | "none";

/** 带来源的文本字段 */
export interface ITextField {
    value: string;
    /** 原文链接（百科类来源用于合规回链） */
    link?: string;
    source: FieldSource;
}

/** 带来源的数值字段 */
export interface INumberField {
    value: number;
    source: FieldSource;
}

/** 统一歌手档案 */
export interface IArtistProfile {
    /** MusicBrainz artist MBID（若有） */
    artistMbid?: string;
    name: string;
    /** 传记：中文优先（TheAudioDB CN → Last.fm），来源随值标注 */
    bio?: ITextField;
    /** 风格 / 流派（合并去重，来源取首个提供者） */
    genres: ITextField[];
    /** 成立 / 出道年份 */
    formedYear?: INumberField;
    /** 国家 / 地区 */
    country?: ITextField;
    /** 封面 / 海报图（仅 TheAudioDB，需标注来源） */
    images: Array<{ url: string; kind: "fanart" | "thumb" | "logo" | "banner"; source: FieldSource }>;
    /** 相似艺人（Last.fm） */
    similar: Array<{ name: string; mbid?: string; source: FieldSource }>;
    /** 收听数 / 听众数（Last.fm） */
    listeners?: INumberField;
    playcount?: INumberField;
    /** 标签（Last.fm） */
    tags: ITextField[];
    /** 各源是否命中，供 UI 显示「暂无资料」 */
    availability: {
        musicbrainz: boolean;
        theaudiodb: boolean;
        lastfm: boolean;
        itunes: boolean;
        baike: boolean;
        wikipedia: boolean;
    };
}

/** 统一歌曲档案 */
export interface ISongProfile {
    /** MusicBrainz recording MBID */
    recordingMbid?: string;
    artistMbid?: string;
    releaseGroupMbid?: string;
    title: string;
    artist: string;
    /** 最早发行 / 创作年份 */
    year?: INumberField;
    /** 发行日期（YYYY 或 YYYY-MM-DD） */
    releaseDate?: ITextField;
    /** 创作背景（MusicBrainz annotation 或 Last.fm wiki；标注来源） */
    background?: ITextField;
    /** 词曲作者（MusicBrainz work-rels 展开） */
    writers: ITextField[];
    /** 流派 / 风格 */
    genres: ITextField[];
    /** 获奖记录：三源均无结构化字段，恒为 null 并标注 */
    awards: { available: false; note: string };
    /** 各源是否命中 */
    availability: {
        musicbrainz: boolean;
        theaudiodb: boolean;
        lastfm: boolean;
        itunes: boolean;
        baike: boolean;
        wikipedia: boolean;
    };
}

/* ------------------------------------------------------------------ *
 * 三源原始输入（只取本模块关心的字段）
 * ------------------------------------------------------------------ */

/** MusicBrainz recording 原始（精简） */
export interface IMbRecordingRaw {
    id?: string;
    title?: string;
    /** artist-credit[].name */
    "artist-credit"?: Array<
        string | { name?: string; artist?: { id?: string; name?: string } }
    >;
    /** 发行日期列表（来自 releases[].date） */
    releases?: Array<{ date?: string }>;
    /** 注解文本 */
    annotation?: string;
    /** 流派 */
    genres?: Array<{ name?: string }>;
    /** 作品关系展开出的词曲作者（已由装配层 flatten） */
    writers?: string[];
}

/** MusicBrainz artist 原始（精简） */
export interface IMbArtistRaw {
    id?: string;
    name?: string;
    country?: string;
    /** 成立/出道年（life-span.begin 的年份或类似字段） */
    formedYear?: number;
    genres?: Array<{ name?: string }>;
}

/** TheAudioDB artist 原始（精简） */
export interface ITheAudioDbArtistRaw {
    strArtist?: string;
    strBiographyCN?: string;
    strBiographyEN?: string;
    strStyle?: string;
    strGenre?: string;
    strMood?: string;
    intFormedYear?: string;
    strCountry?: string;
    strArtistFanart?: string;
    strArtistThumb?: string;
    strArtistLogo?: string;
    strArtistBanner?: string;
}

/** TheAudioDB track 原始（精简） */
export interface ITheAudioDbTrackRaw {
    strTrack?: string;
    strArtist?: string;
    strGenre?: string;
    strStyle?: string;
    strMood?: string;
}

/** Last.fm artist.getinfo 原始（精简） */
export interface ILastFmArtistRaw {
    name?: string;
    mbid?: string;
    bio?: { summary?: string; content?: string };
    stats?: { listeners?: string | number; playcount?: string | number };
    similar?: { artist?: Array<{ name?: string; mbid?: string }> };
    tags?: { tag?: Array<{ name?: string }> };
}

/** Last.fm track.getinfo 原始（精简） */
export interface ILastFmTrackRaw {
    name?: string;
    artist?: { name?: string; mbid?: string };
    wiki?: { summary?: string; content?: string };
    listeners?: string | number;
    playcount?: string | number;
}

/** iTunes artist 原始（精简） */
export interface IItunesArtistRaw {
    artistId?: number;
    artistName?: string;
    primaryGenreName?: string;
    primaryGenreId?: number;
    amgArtistId?: number;
    artistLinkUrl?: string;
}

/** iTunes track 原始（精简） */
export interface IItunesTrackRaw {
    trackId?: number;
    trackName?: string;
    artistId?: number;
    artistName?: string;
    collectionId?: number;
    collectionName?: string;
    primaryGenreName?: string;
    releaseDate?: string;
    trackTimeMillis?: number;
    artworkUrl100?: string;
    artworkUrl60?: string;
}

/** 百科类来源原始（百度百科 / 维基百科摘要） */
export interface IEncyclopediaRaw {
    /** 摘要正文（缺省表示该源未命中） */
    summary?: string;
    /** 条目标题 */
    title?: string;
    /** 原文链接（合规回链用） */
    link?: string;
}

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function text(value: unknown): string {
    if (typeof value === "string") {
        return value.normalize("NFKC").trim();
    }
    if (typeof value === "number") {
        return String(value);
    }
    return "";
}

/** Last.fm 的 wiki/bio 文本常带 HTML 与「Read more on Last.fm」尾巴，清掉 */
export function cleanWikiText(raw: unknown): string {
    let value = text(raw);
    if (!value) {
        return "";
    }
    // 去掉 HTML 标签
    value = value.replace(/<[^>]*>/g, " ");
    // 去掉 Last.fm 常见尾巴
    value = value.replace(/\s*Read more on Last\.fm.*$/i, "");
    value = value.replace(/\s*User-contributed text is available.*$/i, "");
    value = value.replace(/\s+/g, " ").trim();
    return value;
}

/** 取最早的非空日期字符串（YYYY 或 YYYY-MM-DD） */
export function earliestDate(dates: unknown[]): string {
    const valid = dates
        .map((d) => text(d))
        .filter((d) => /^\d{4}(-\d{2}(-\d{2})?)?$/.test(d));
    if (!valid.length) {
        return "";
    }
    // 字符串字典序即时间序（补零后）
    valid.sort();
    return valid[0];
}

/** 从最早日期里取年份（number），取不到返回 undefined */
export function yearFromDate(date: string): number | undefined {
    const match = /^(\d{4})/.exec(text(date));
    if (!match) {
        return undefined;
    }
    const year = Number(match[1]);
    return Number.isFinite(year) ? year : undefined;
}

/** 解析 TheAudioDB 的 intFormedYear（可能是 "1996" 或 ""） */
export function parseYear(value: unknown): number | undefined {
    const raw = text(value);
    if (!/^\d{4}$/.test(raw)) {
        return undefined;
    }
    const year = Number(raw);
    return Number.isFinite(year) ? year : undefined;
}

/** 字符串数字 → number（Last.fm 统计常为字符串） */
export function parseCount(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isFinite(value)) {
        return value;
    }
    const raw = text(value).replace(/,/g, "");
    if (!/^\d+$/.test(raw)) {
        return undefined;
    }
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
}

/** 去重（按文本归一化键），保留首个来源 */
function pushUniqueField(list: ITextField[], value: unknown, source: FieldSource): void {
    const v = text(value);
    if (!v) {
        return;
    }
    const key = v.toLowerCase();
    if (list.some((item) => item.value.toLowerCase() === key)) {
        return;
    }
    list.push({ value: v, source });
}

/* ------------------------------------------------------------------ *
 * 合并：歌手档案
 * ------------------------------------------------------------------ */

/** 合并三源为歌手档案 */
export function mergeArtistProfile(input: {
    mb?: IMbArtistRaw;
    theaudiodb?: ITheAudioDbArtistRaw;
    lastfm?: ILastFmArtistRaw;
    itunes?: IItunesArtistRaw;
    baike?: IEncyclopediaRaw;
    wikipedia?: IEncyclopediaRaw;
}): IArtistProfile {
    const mb = input.mb ?? {};
    const adb = input.theaudiodb ?? {};
    const lfm = input.lastfm ?? {};
    const it = input.itunes ?? {};
    const baike: IEncyclopediaRaw = input.baike ?? {};
    const wiki: IEncyclopediaRaw = input.wikipedia ?? {};

    const name =
        text(adb.strArtist) ||
        text(mb.name) ||
        text(lfm.name) ||
        text(it.artistName) ||
        "";

    // 传记优先级：百度百科 → 维基百科 → TheAudioDB 中文 → Last.fm → TheAudioDB 英文
    // 百科优先的原因：实测 TheAudioDB 免费层搜「周杰伦」0 条，中文传记几乎缺失；
    // 百科摘要已是简体（维基为繁体，需转简），且带原文链接便于合规回链。
    let bio: ITextField | undefined;
    if (text(baike.summary)) {
        bio = {
            value: text(baike.summary),
            source: "baike",
            link: text(baike.link) || undefined,
        };
    } else if (text(wiki.summary)) {
        bio = {
            // 维基中文站多为繁体，转成简体显示
            value: toSimplifiedChinese(text(wiki.summary)),
            source: "wikipedia",
            link: text(wiki.link) || undefined,
        };
    } else if (text(adb.strBiographyCN)) {
        // TheAudioDB 的 CN 传记是繁体，应用界面为简体，转简后再展示
        bio = {
            value: toSimplifiedChinese(text(adb.strBiographyCN)),
            source: "theaudiodb",
        };
    } else if (text(lfm.bio?.summary) || text(lfm.bio?.content)) {
        const summary = cleanWikiText(lfm.bio?.summary || lfm.bio?.content);
        if (summary) {
            bio = { value: summary, source: "lastfm" };
        }
    } else if (text(adb.strBiographyEN)) {
        bio = { value: text(adb.strBiographyEN), source: "theaudiodb" };
    }

    // 流派：MusicBrainz genres → TheAudioDB style/genre → Last.fm tags → iTunes
    const genres: ITextField[] = [];
    (mb.genres ?? []).forEach((g) => pushUniqueField(genres, g?.name, "musicbrainz"));
    pushUniqueField(genres, adb.strStyle, "theaudiodb");
    pushUniqueField(genres, adb.strGenre, "theaudiodb");
    (lfm.tags?.tag ?? []).forEach((t) => pushUniqueField(genres, t?.name, "lastfm"));
    // iTunes 是中文歌手的最后兜底（MB / ADB / Last.fm 对中文覆盖差）
    pushUniqueField(genres, it.primaryGenreName, "itunes");

    // 年份：MusicBrainz formedYear → TheAudioDB intFormedYear
    let formedYear: INumberField | undefined;
    if (typeof mb.formedYear === "number" && Number.isFinite(mb.formedYear)) {
        formedYear = { value: mb.formedYear, source: "musicbrainz" };
    } else {
        const parsed = parseYear(adb.intFormedYear);
        if (parsed !== undefined) {
            formedYear = { value: parsed, source: "theaudiodb" };
        }
    }

    // 国家：MusicBrainz → TheAudioDB
    let country: ITextField | undefined;
    if (text(mb.country)) {
        country = { value: text(mb.country), source: "musicbrainz" };
    } else if (text(adb.strCountry)) {
        country = { value: text(adb.strCountry), source: "theaudiodb" };
    }

    // 图片：仅 TheAudioDB
    const images: IArtistProfile["images"] = [];
    const pushImage = (
        url: unknown,
        kind: IArtistProfile["images"][number]["kind"],
    ) => {
        const v = text(url);
        if (v) {
            images.push({ url: v, kind, source: "theaudiodb" });
        }
    };
    pushImage(adb.strArtistFanart, "fanart");
    pushImage(adb.strArtistThumb, "thumb");
    pushImage(adb.strArtistLogo, "logo");
    pushImage(adb.strArtistBanner, "banner");

    // 相似艺人
    const similar: IArtistProfile["similar"] = [];
    (lfm.similar?.artist ?? []).forEach((a) => {
        const n = text(a?.name);
        if (n) {
            similar.push({ name: n, mbid: text(a?.mbid) || undefined, source: "lastfm" });
        }
    });

    // 统计
    let listeners: INumberField | undefined;
    let playcount: INumberField | undefined;
    const l = parseCount(lfm.stats?.listeners);
    if (l !== undefined) {
        listeners = { value: l, source: "lastfm" };
    }
    const p = parseCount(lfm.stats?.playcount);
    if (p !== undefined) {
        playcount = { value: p, source: "lastfm" };
    }

    const tags: ITextField[] = [];
    (lfm.tags?.tag ?? []).forEach((t) => pushUniqueField(tags, t?.name, "lastfm"));

    return {
        artistMbid: text(mb.id) || text(lfm.mbid) || undefined,
        name,
        bio,
        genres,
        formedYear,
        country,
        images,
        similar,
        listeners,
        playcount,
        tags,
        availability: {
            musicbrainz: Boolean(mb.id || mb.name || mb.genres?.length),
            theaudiodb: Boolean(text(adb.strArtist) || text(adb.strBiographyCN) || text(adb.strBiographyEN)),
            lastfm: Boolean(text(lfm.name) || lfm.stats || lfm.similar || lfm.tags),
            itunes: Boolean(text(it.artistName) || text(it.primaryGenreName)),
            baike: Boolean(text(baike.summary)),
            wikipedia: Boolean(text(wiki.summary)),
        },
    };
}

/* ------------------------------------------------------------------ *
 * 合并：歌曲档案
 * ------------------------------------------------------------------ */

/** 合并三源为歌曲档案 */
export function mergeSongProfile(input: {
    mb?: IMbRecordingRaw;
    theaudiodb?: ITheAudioDbTrackRaw;
    lastfm?: ILastFmTrackRaw;
    itunes?: IItunesTrackRaw;
}): ISongProfile {
    const mb = input.mb ?? {};
    const adb = input.theaudiodb ?? {};
    const lfm = input.lastfm ?? {};
    const it = input.itunes ?? {};

    // 标题 / 歌手：MB 优先，TheAudioDB、Last.fm、iTunes 兜底
    const title =
        text(mb.title) ||
        text(adb.strTrack) ||
        text(lfm.name) ||
        text(it.trackName) ||
        "";
    const credit = Array.isArray(mb["artist-credit"])
        ? mb["artist-credit"]
            .map((c) =>
                typeof c === "string" ? c : text(c?.name) || text(c?.artist?.name),
            )
            .filter(Boolean)
            .join(" ")
        : "";
    const artist =
        credit.trim() ||
        text(adb.strArtist) ||
        text(lfm.artist?.name) ||
        text(it.artistName) ||
        "";

    // 年份 / 发行日期：MusicBrainz 最早 release.date → iTunes releaseDate
    const releaseDate = earliestDate((mb.releases ?? []).map((r) => r?.date));
    let year: INumberField | undefined;
    const y = yearFromDate(releaseDate);
    if (y !== undefined) {
        year = { value: y, source: "musicbrainz" };
    } else {
        const itYear = yearFromDate(text(it.releaseDate));
        if (itYear !== undefined) {
            year = { value: itYear, source: "itunes" };
        }
    }

    // 创作背景：MusicBrainz annotation → Last.fm wiki
    let background: ITextField | undefined;
    if (text(mb.annotation)) {
        background = { value: text(mb.annotation), source: "musicbrainz" };
    } else {
        const wiki = cleanWikiText(lfm.wiki?.summary || lfm.wiki?.content);
        if (wiki) {
            background = { value: wiki, source: "lastfm" };
        }
    }

    // 词曲作者：MusicBrainz work-rels 展开
    const writers: ITextField[] = [];
    (mb.writers ?? []).forEach((w) => pushUniqueField(writers, w, "musicbrainz"));

    // 流派：MB genres → TheAudioDB genre/style → iTunes genre
    const genres: ITextField[] = [];
    (mb.genres ?? []).forEach((g) => pushUniqueField(genres, g?.name, "musicbrainz"));
    pushUniqueField(genres, adb.strGenre, "theaudiodb");
    pushUniqueField(genres, adb.strStyle, "theaudiodb");
    pushUniqueField(genres, it.primaryGenreName, "itunes");

    // artistMbid：取 artist-credit 中首个带 artist.id 的项
    const credits = mb["artist-credit"];
    let artistMbid: string | undefined;
    if (Array.isArray(credits)) {
        for (const c of credits) {
            if (c && typeof c === "object" && c.artist?.id) {
                artistMbid = c.artist.id;
                break;
            }
        }
    }

    return {
        recordingMbid: text(mb.id) || undefined,
        artistMbid,
        title,
        artist,
        year,
        releaseDate: releaseDate ? { value: releaseDate, source: "musicbrainz" } : undefined,
        background,
        writers,
        genres,
        // 三源均无获奖结构化字段：不伪造，明确标注
        awards: {
            available: false,
            note: "三源无免费结构化获奖字段，需商业授权或人工补充",
        },
        availability: {
            musicbrainz: Boolean(mb.id || mb.title || mb.releases?.length),
            theaudiodb: Boolean(text(adb.strTrack) || text(adb.strArtist)),
            lastfm: Boolean(text(lfm.name) || lfm.wiki || lfm.listeners !== undefined),
            itunes: Boolean(text(it.trackName) || text(it.artistName)),
            baike: false,
            wikipedia: false,
        },
    };
}

/**
 * 合并结果里是否真的有可用资料。
 *
 * 供「MB 身份没命中 → 降级走 iTunes / Last.fm 兜底」判定：
 * 兜底也没拿到任何字段时，UI 才显示「未匹配到这首歌」。
 */
export function hasSongProfileData(
    profile?: Pick<ISongProfile, "background" | "year" | "writers" | "genres" | "availability"> | null,
): boolean {
    if (!profile) {
        return false;
    }
    const a = profile.availability;
    return Boolean(
        a?.musicbrainz ||
            a?.theaudiodb ||
            a?.lastfm ||
            a?.itunes ||
            a?.baike ||
            a?.wikipedia ||
            profile.background?.value ||
            profile.year ||
            profile.writers?.length ||
            profile.genres?.length,
    );
}
