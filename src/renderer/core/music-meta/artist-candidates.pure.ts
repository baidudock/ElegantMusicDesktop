/**
 * 「自动矫正只提取到歌曲名」时的候选歌手收集（零依赖纯模块）。
 *
 * 两个来源：
 * - 本地：原始标题/歌手文本里的残留线索（如《歌名》- 歌手、歌手：xxx、
 *   多歌手合写 / 噪声名混写），以及本地歌单语料库同歌名下的可信歌手；
 * - 在线：音源插件搜索结果里歌名匹配条目的歌手投票（装配层负责取数，
 *   这里只做纯聚合）。
 *
 * 候选只是「给用户的选择」，最终写盘由用户确认；宁可少给也不要给出
 * 明显是歌单/UP 主名的噪声候选（统一用 artistScore >= 0.8 过滤）。
 */

import {
    artistScore,
    cleanArtist,
    extractTrackTitle,
    normalizeTrackKey,
} from "../track-title/pure.ts";

/** 显式歌手标签：「演唱：xxx」「歌手: xxx」「artist: xxx」 */
const LABEL_ARTIST_RE =
    /(?:演唱者|演唱|歌手|原唱|artist|singer)\s*[:：]\s*([^\n\r|｜/]{1,60})/i;
/** 英文署名：「by xxx」 */
const BY_ARTIST_RE = /\bby\s+([^\n\r|｜/]{1,60})/i;
/** 多歌手 / 噪声混写的分隔符 */
const ARTIST_SPLIT_RE =
    /\s*[/／、,，;；|｜]\s*|\s+&\s+|\s+(?:feat\.?|ft\.?|with)\s+/i;
/** 歌名与歌手之间的分隔符：空白包裹的短横/竖线，或右书名号紧跟短横 */
const DASH_SPLIT_RE =
    /\s*[|｜]\s*|\s*[-–—~～]\s+|\s+[-–—~～]\s*|[》」』】)）]\s*[-–—~～]\s*/;

function acceptArtistCandidate(raw: unknown, resolvedTitle: string): string {
    const name = cleanArtist(raw);
    if (!name) {
        return "";
    }
    const key = normalizeTrackKey(name);
    const titleKey = normalizeTrackKey(resolvedTitle);
    if (!key || key.length < 2 || (titleKey && key === titleKey)) {
        return "";
    }
    if (name.length > 40) {
        return "";
    }
    if (artistScore(name, resolvedTitle) < 0.8) {
        return "";
    }
    return name;
}

function pushCandidate(
    list: string[],
    raw: unknown,
    resolvedTitle: string,
): void {
    const name = acceptArtistCandidate(raw, resolvedTitle);
    if (!name) {
        return;
    }
    const key = normalizeTrackKey(name);
    if (list.some((item) => normalizeTrackKey(item) === key)) {
        return;
    }
    list.push(name);
}

/**
 * 从原始标题 / 原始歌手里提取本地候选歌手。
 *
 * @param rawTitle      原始条目标题（可能是视频标题）
 * @param rawArtist     原始条目歌手（可能是歌单/UP 主噪声名）
 * @param resolvedTitle 已提取/矫正后的干净歌名
 */
export function extractLocalArtistCandidates(
    rawTitle: unknown,
    rawArtist: unknown,
    resolvedTitle: unknown,
): string[] {
    const title =
        String(resolvedTitle ?? "").trim() || String(rawTitle ?? "").trim();
    if (!title) {
        return [];
    }
    const result: string[] = [];

    // 1) 原始歌手字段：整体可信直接作为候选；整串不可信（含「音乐/典藏」
    //    等噪声词，如「Shakin' Stevens / 全球典藏音乐」）才按分隔符拆开，
    //    避免把 Simon & Garfunkel 这类合作组合拆散。
    const wholeArtist = cleanArtist(rawArtist);
    if (wholeArtist) {
        const whole = acceptArtistCandidate(wholeArtist, title);
        if (whole) {
            pushCandidate(result, whole, title);
        } else {
            for (const part of wholeArtist.split(ARTIST_SPLIT_RE)) {
                pushCandidate(result, part, title);
            }
        }
    }

    const rawTitleText = String(rawTitle ?? "").trim();
    if (!rawTitleText) {
        return result;
    }

    // 2) 原始标题里的显式标签（演唱：xxx / by xxx）
    const labeled =
        rawTitleText.match(LABEL_ARTIST_RE) ??
        rawTitleText.match(BY_ARTIST_RE);
    if (labeled?.[1]) {
        for (const part of labeled[1].split(ARTIST_SPLIT_RE)) {
            pushCandidate(result, part, title);
        }
    }

    // 3) 原始标题去掉已解析歌名后的残留：只在有明确分隔符时切段，
    //    避免把视频描述（「《歌名》因为我爱你…」）误当成歌手。
    const normalizedRaw = rawTitleText.normalize("NFKC");
    const normalizedTitle = title.normalize("NFKC");
    const index = normalizedRaw
        .toLowerCase()
        .indexOf(normalizedTitle.toLowerCase());
    if (index < 0) {
        return result;
    }
    const residual = (
        normalizedRaw.slice(0, index) +
        " " +
        normalizedRaw.slice(index + normalizedTitle.length)
    )
        .replace(/[《》「」『』【】()（）]/g, " ")
        .replace(/\[|\]/g, " ")
        .trim();
    if (!residual || !DASH_SPLIT_RE.test(residual)) {
        return result;
    }
    for (const segment of residual.split(DASH_SPLIT_RE)) {
        const cleaned = cleanArtist(
            segment
                .replace(LABEL_ARTIST_RE, "")
                .replace(BY_ARTIST_RE, ""),
        );
        pushCandidate(result, cleaned, title);
    }
    return result;
}

export interface ISearchResultItem {
    title?: unknown;
    artist?: unknown;
}

/** 在线候选最多保留多少个，避免刷屏 */
const MAX_ONLINE_CANDIDATES = 8;

/**
 * 把在线音源搜索结果聚合成候选歌手：
 * 只统计歌名（清洗后）与目标歌名归一化键完全一致的条目，
 * 过滤噪声歌手名，按命中次数降序；次数相同按名字字典序稳定排序。
 */
export function aggregateOnlineArtistCandidates(
    resolvedTitle: unknown,
    items: ISearchResultItem[],
): string[] {
    const targetTitle = extractTrackTitle(resolvedTitle).title;
    const targetKey = normalizeTrackKey(targetTitle);
    if (!targetKey || !Array.isArray(items)) {
        return [];
    }
    const tally = new Map<string, { name: string; votes: number }>();
    for (const item of items) {
        if (!item || typeof item !== "object") {
            continue;
        }
        const itemTitle = extractTrackTitle(item.title).title;
        if (normalizeTrackKey(itemTitle) !== targetKey) {
            continue;
        }
        const name = acceptArtistCandidate(item.artist, targetTitle);
        if (!name) {
            continue;
        }
        const key = normalizeTrackKey(name);
        const current = tally.get(key);
        if (current) {
            current.votes += 1;
        } else {
            tally.set(key, { name, votes: 1 });
        }
    }
    return [...tally.values()]
        .sort(
            (a, b) =>
                b.votes - a.votes ||
                (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        )
        .slice(0, MAX_ONLINE_CANDIDATES)
        .map((item) => item.name);
}

/** 合并本地与在线候选：本地优先，按归一化键去重 */
export function mergeArtistCandidates(
    local: unknown,
    online: unknown,
): string[] {
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const source of [local, online]) {
        if (!Array.isArray(source)) {
            continue;
        }
        for (const raw of source) {
            const name = cleanArtist(raw);
            if (!name) {
                continue;
            }
            const key = normalizeTrackKey(name);
            if (!key || seen.has(key)) {
                continue;
            }
            seen.add(key);
            merged.push(name);
        }
    }
    return merged;
}
