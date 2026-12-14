/**
 * 歌名提取：把互联网音源的「视频标题式」歌名清洗成真正的歌曲名。
 *
 * 背景：不同音源返回的 title 常是视频标题，例如
 *   "奥斯卡金曲！《Because I Love You》因为我爱你，世界顶级音乐，百听不厌"
 * 直接拿去展示会很长，直接写进播放统计会让同一首歌散成多条。
 *
 * 设计底线（保守优先）：
 * - 只在有强信号时提取，其余一律原样回退；
 * - 绝不切坏标点属于歌名本身的条目，如 `RUDE!`、`Yeah!`、`Clean up!`；
 * - 括号里的《》多半是影视标注（`事情是这样的 (《大话西游》片段)`），不当歌名；
 * - 只做「标题派生」，不改写任何持久化数据；用户手动改过的标题优先级最高。
 *
 * 零依赖纯模块，展示层与播放统计共用同一口径。
 */

export type TitleExtractStrategy =
    | "quoted" //《》「」『』包裹的歌名
    | "labeled" // 【标签】/ [标签] 前缀
    | "noise" // 视频营销 / 画质 / 字幕短语
    | "none"; // 原样回退

export interface ITitleExtractResult {
    /** 有效标题：提取成功时为干净歌名，否则为原始标题 */
    title: string;
    /** 原始标题（仅去首尾空白） */
    originalTitle: string;
    strategy: TitleExtractStrategy;
    /** 0~1，供诊断与 UI 展示置信度 */
    confidence: number;
    changed: boolean;
}

/**
 * 明确属于「视频标题噪声」的短语（短语级，不是单词级）。
 * 刻意不收录「经典」「原唱」这类可能构成歌名一部分的单词，
 * 避免把 `欧美经典` 切成 `欧美`。
 */
export const TITLE_NOISE_PHRASES = [
    "奥斯卡金曲",
    "欧美金曲",
    "经典金曲",
    "世界顶级音乐",
    "顶级音乐",
    "百听不厌",
    "单曲循环",
    "循环播放",
    "值得收藏",
    "超好听",
    "无损音质",
    "高音质",
    "4k60fps",
    "60fps",
    "1080p",
    "720p",
    "中英字幕",
    "双语字幕",
    "动态歌词",
    "歌词排版",
    "核能现场",
    "摇滚万岁",
    "官方mv",
    "官方版",
    "现场版",
    "完整版",
    "纯音乐",
    "伴奏",
] as const;

/** 括号内的版本 / 来源标注，及游离的常见版本词 */
const VERSION_TAG_RE = /[（(【[][^）)\]】]*[）)\]】]/g;
const FREE_VERSION_WORDS =
    /(伴奏|纯音乐|试听版|完整版|原版|无损|中英字幕|字幕|动态简谱|mv版?|live版?|remix版?|remaster(?:ed)?|radio edit|explicit|instrumental|demo|cover)/gi;
/** 《》「」『』包裹的候选歌名 */
const QUOTED_RE = /[《「『]([^》」』]{1,80})[》」』]/g;
/** 书名号内容明显是影视 / 片段标注而非歌名 */
const QUOTED_REJECT =
    /(片段|电影|电视剧|剪辑|预告|花絮|合集|精选|ost|原声带|主题曲|插曲)/i;
/** 【标签】/ [标签] 前缀 */
const LABEL_PREFIX_RE = /^[【[][^】\]]{1,40}[】\]]\s*/;
/** 首尾装饰符 */
const EDGE_DECORATION = /^[\s"'“”‘’·.,\-—_/\\|]+|[\s"'“”‘’·.,\-—_/\\|]+$/g;

const NOISE_PHRASE_RE = new RegExp(
    TITLE_NOISE_PHRASES.join("|"),
    "gi",
);

function toText(value: unknown): string {
    if (typeof value === "string") {
        return value.trim();
    }
    return value === null || value === undefined ? "" : String(value).trim();
}

/** NFKC 只用于内部检测（统一全半角），不改变返回给 UI 的原始标题 */
function nfkc(value: string): string {
    return value.normalize("NFKC").replace(/\s+/g, " ");
}

/** 等长空格遮住括号内容，让书名号检测跳过括号内的影视标注 */
function maskBracketed(value: string): string {
    return value.replace(/[（([][^）)\]]*[）)\]]/g, (match) =>
        " ".repeat(match.length),
    );
}

/** 剥掉括号版本标注与游离版本词，保留歌名主体 */
function stripVersionTags(value: string): string {
    return nfkc(value)
        .replace(VERSION_TAG_RE, " ")
        .replace(FREE_VERSION_WORDS, " ")
        .replace(/\s+/g, " ")
        .replace(EDGE_DECORATION, "")
        .trim();
}

function originalResult(originalTitle: string): ITitleExtractResult {
    return {
        title: originalTitle,
        originalTitle,
        strategy: "none",
        confidence: 0,
        changed: false,
    };
}

function acceptedResult(
    originalTitle: string,
    candidate: string,
    strategy: TitleExtractStrategy,
    confidence: number,
): ITitleExtractResult {
    const title = stripVersionTags(candidate);
    // 保守门控：剥完为空 / 过短 / 过长 / 明显是影视标注 / 与原串相同，一律回退
    if (
        !title ||
        title.length < 2 ||
        title.length > 80 ||
        !normalizeTrackKey(title) || // 只剩标点 / 装饰符（如 "《》"）不算歌名
        QUOTED_REJECT.test(title) ||
        nfkc(title) === nfkc(originalTitle)
    ) {
        return originalResult(originalTitle);
    }
    return {
        title,
        originalTitle,
        strategy,
        confidence,
        changed: true,
    };
}

/**
 * 从可能带噪声的标题里提取歌名，返回结构化结果（含策略与置信度）。
 * 无任何强信号时返回 `strategy: "none"` 且 `title === originalTitle`。
 */
export function extractTrackTitle(raw: unknown): ITitleExtractResult {
    const originalTitle = toText(raw);
    if (!originalTitle) {
        return originalResult("");
    }
    const detected = nfkc(originalTitle);
    const masked = maskBracketed(detected);

    // 1) 最强信号：书名号包裹。多个书名号视为歧义，保守回退。
    const quoted = [...masked.matchAll(QUOTED_RE)];
    if (quoted.length === 1) {
        const inner = stripVersionTags(quoted[0][1]);
        if (inner && !QUOTED_REJECT.test(inner)) {
            return acceptedResult(
                originalTitle,
                quoted[0][1],
                "quoted",
                0.95,
            );
        }
    }

    // 2) 【标签】/ [标签] 前缀：去掉标签后再清一遍噪声短语
    if (LABEL_PREFIX_RE.test(detected)) {
        const withoutLabel = detected.replace(LABEL_PREFIX_RE, "");
        return acceptedResult(
            originalTitle,
            stripNoisePhrases(withoutLabel),
            "labeled",
            0.8,
        );
    }

    // 3) 没有书名号也没有标签，但含明确视频营销 / 画质 / 字幕短语
    NOISE_PHRASE_RE.lastIndex = 0;
    if (NOISE_PHRASE_RE.test(detected)) {
        return acceptedResult(
            originalTitle,
            stripNoisePhrases(detected),
            "noise",
            0.65,
        );
    }

    return originalResult(originalTitle);
}

/**
 * 去掉噪声短语；调用方保证只在命中噪声短语时使用。
 * 刻意不动中间的连字符：`Justin Timberlake - Cry Me A River` 里的 `-`
 * 是歌名与歌手的分隔，不能当噪声清掉。
 */
function stripNoisePhrases(value: string): string {
    NOISE_PHRASE_RE.lastIndex = 0;
    return value
        .replace(NOISE_PHRASE_RE, " ")
        .replace(/\s+/g, " ")
        .replace(EDGE_DECORATION, "")
        .trim();
}

/**
 * 统一的有效标题出口：展示层与播放统计共用。
 * - `metaTitle`：用户手动改过的标题，优先级最高且不再参与提取；
 * - `enabled`：设置页开关，关闭时原样返回。
 */
export function getEffectiveTitle(
    rawTitle: unknown,
    metaTitle?: unknown,
    enabled: boolean = true,
): string {
    const meta = toText(metaTitle);
    if (meta) {
        return meta;
    }
    const original = toText(rawTitle);
    if (!enabled || !original) {
        return original;
    }
    return extractTrackTitle(original).title;
}

/* ------------------------------------------------------------------ *
 * 本地自适应语料库
 *
 * 用户的歌单 / 收藏 / 本地音乐本身就是一份多源平行语料：同一首歌在
 * 不同音源下的 (title, artist) 互为标准答案，投票即可得到规范歌名与歌手。
 * 这里只放纯逻辑，索引的构建与数据源在 index.ts 装配层。
 * ------------------------------------------------------------------ */

export interface ICorpusEntry {
    title: string;
    artist?: string;
    /** 权重（如出现次数），默认 1 */
    weight?: number;
}

export interface ICorpusGroup {
    /** 歌名写法 -> 票数 */
    variants: Map<string, number>;
    /** 歌手写法 -> 票数 */
    artists: Map<string, number>;
}

export interface ITitleCorpus {
    /** normalizeTrackKey(title) -> 聚合信息 */
    groups: Map<string, ICorpusGroup>;
}

export interface ICorpusHit {
    /** 规范歌名 */
    title: string;
    /** 规范歌手；没有可信歌手时为空串 */
    artist: string;
    /** 0~1 */
    confidence: number;
    /** 是否精确键命中（false 表示模糊命中） */
    exact: boolean;
}

/** 明显不是歌手、而是歌单 / 频道 / UP 主名的特征词 */
export const ARTIST_NOISE_WORDS = [
    "音乐",
    "典藏",
    "歌单",
    "精选",
    "热门",
    "排行榜",
    "官方",
    "频道",
    "合集",
    "经典",
    "推荐",
    "盘点",
    "必听",
    "怀旧",
    "无损",
    "音质",
    "字幕",
    "现场",
    "various artists",
    "unknown",
    "未知",
    "群星",
] as const;

/** 归一化成紧凑键：NFKC + 小写 + 只保留字母数字与中日韩文字 */
export function normalizeTrackKey(value: unknown): string {
    return nfkc(toText(value))
        .toLowerCase()
        .replace(/[^a-z0-9一-鿿぀-ヿ가-힯]/g, "");
}

/** 二元组集合，用于 Dice 相似度 */
function bigrams(key: string): Set<string> {
    const result = new Set<string>();
    if (key.length === 1) {
        result.add(key);
        return result;
    }
    for (let i = 0; i < key.length - 1; i++) {
        result.add(key.slice(i, i + 2));
    }
    return result;
}

function dice(a: Set<string>, b: Set<string>): number {
    if (!a.size || !b.size) {
        return 0;
    }
    let intersection = 0;
    a.forEach((item) => {
        if (b.has(item)) {
            intersection++;
        }
    });
    return (2 * intersection) / (a.size + b.size);
}

/** 歌手写法保守清洗：去首尾装饰符、尾随连字符、压缩空白 */
export function cleanArtist(value: unknown): string {
    const text = nfkc(toText(value))
        .replace(EDGE_DECORATION, "")
        .replace(/[\s\-–—_]+$/, "")
        .replace(/\s+/g, " ")
        .trim();
    return text;
}

/**
 * 「像不像歌手名」的分数，用于投票时压过 UP 主 / 歌单名。
 * 0 表示明确不可用（与歌名相同、Various Artists、含平台特征词等）。
 */
export function artistScore(artist: unknown, title: unknown): number {
    const name = cleanArtist(artist);
    if (!name) {
        return 0;
    }
    const key = normalizeTrackKey(name);
    if (!key || key === normalizeTrackKey(title)) {
        return 0;
    }
    const lower = name.toLowerCase();
    if (ARTIST_NOISE_WORDS.some((word) => lower.includes(word))) {
        return 0.05;
    }
    // 多歌手合写是合法写法，略低于单人；要先判，避免长合写被当成描述
    if (/[/&、,，]|feat\.?|ft\.?/i.test(name)) {
        return 0.85;
    }
    // 太长的一串中文多半是视频描述而不是人名
    if (name.length > 24) {
        return 0.1;
    }
    return 1;
}

/** 从 entries 构建语料索引；标题先经提取清洗，歌手先经保守清洗 */
export function buildTitleCorpus(entries: ICorpusEntry[]): ITitleCorpus {
    const groups = new Map<string, ICorpusGroup>();
    for (const entry of entries ?? []) {
        const title = getEffectiveTitle(entry?.title);
        const key = normalizeTrackKey(title);
        if (!key) {
            continue;
        }
        let group = groups.get(key);
        if (!group) {
            group = { variants: new Map(), artists: new Map() };
            groups.set(key, group);
        }
        const weight =
            Number.isFinite(entry?.weight) && Number(entry.weight) > 0
                ? Number(entry.weight)
                : 1;
        group.variants.set(title, (group.variants.get(title) ?? 0) + weight);
        const artist = cleanArtist(entry?.artist);
        if (artist && artistScore(artist, title) > 0) {
            group.artists.set(
                artist,
                (group.artists.get(artist) ?? 0) + weight,
            );
        }
    }
    return { groups };
}

/** 组内选规范写法：票数优先，票数相同取更短、再按字典序稳定 */
function pickVariant(variants: Map<string, number>): string {
    let best = "";
    let bestScore = -1;
    for (const [value, count] of variants) {
        if (count > bestScore || (count === bestScore && value < best)) {
            best = value;
            bestScore = count;
        }
    }
    return best;
}

/** 组内选规范歌手：先按可信度过滤，再按票数加权；宁可留空也不确认 UP 主名 */
function pickArtist(artists: Map<string, number>, title: string): string {
    let best = "";
    let bestScore = 0;
    for (const [name, count] of artists) {
        const credibility = artistScore(name, title);
        // 0.05 的歌单名即便出现很多次也不能加权成可信歌手
        if (credibility < 0.8) {
            continue;
        }
        const score = count * credibility;
        if (score > bestScore || (score === bestScore && name < best)) {
            best = name;
            bestScore = score;
        }
    }
    return bestScore > 0 ? best : "";
}

/**
 * 用语料库解析歌名与歌手。精确键优先，未命中再做 bigram Dice 模糊匹配。
 * 低于 minScore 一律返回 null（交由启发式提取兜底）。
 */
export function resolveTitleCorpus(
    corpus: ITitleCorpus | null,
    title: unknown,
    minScore: number = 0.82,
): ICorpusHit | null {
    if (!corpus?.groups?.size) {
        return null;
    }
    const key = normalizeTrackKey(title);
    if (!key) {
        return null;
    }
    const threshold = Number.isFinite(minScore) ? Math.max(0, Math.min(1, minScore)) : 0.82;

    const exact = corpus.groups.get(key);
    if (exact) {
        const canonical = pickVariant(exact.variants);
        return {
            title: canonical || toText(title),
            artist: pickArtist(exact.artists, canonical),
            confidence: 1,
            exact: true,
        };
    }

    const query = bigrams(key);
    let bestKey = "";
    let bestScore = 0;
    for (const groupKey of corpus.groups.keys()) {
        const score = dice(query, bigrams(groupKey));
        if (score > bestScore) {
            bestScore = score;
            bestKey = groupKey;
        }
    }
    if (!bestKey || bestScore < threshold) {
        return null;
    }
    const group = corpus.groups.get(bestKey);
    if (!group) {
        return null;
    }
    const canonical = pickVariant(group.variants);
    return {
        title: canonical || toText(title),
        artist: pickArtist(group.artists, canonical),
        confidence: 0.6 + 0.4 * bestScore,
        exact: false,
    };
}

export interface ICorpusArtistCandidate {
    name: string;
    votes: number;
}

/**
 * 列出语料库中同一歌名下的全部可信歌手候选（按票数降序），供人工选择。
 * 与 resolveTitleCorpus 使用同一套命中规则（精确键优先、bigram 模糊兜底），
 * 但不只返回胜出者——噪声歌手（artistScore < 0.8）按设计被排除。
 */
export function listCorpusArtistCandidates(
    corpus: ITitleCorpus | null,
    title: unknown,
): ICorpusArtistCandidate[] {
    if (!corpus?.groups?.size) {
        return [];
    }
    const key = normalizeTrackKey(title);
    if (!key) {
        return [];
    }
    let group = corpus.groups.get(key);
    if (!group) {
        const query = bigrams(key);
        let bestScore = 0;
        for (const groupKey of corpus.groups.keys()) {
            const score = dice(query, bigrams(groupKey));
            if (score > bestScore) {
                bestScore = score;
                group = corpus.groups.get(groupKey);
            }
        }
        if (bestScore < 0.82) {
            return [];
        }
    }
    if (!group) {
        return [];
    }
    const canonical = pickVariant(group.variants);
    const list: ICorpusArtistCandidate[] = [];
    for (const [name, votes] of group.artists) {
        if (artistScore(name, canonical) < 0.8) {
            continue;
        }
        list.push({ name, votes });
    }
    return list.sort(
        (a, b) =>
            b.votes - a.votes ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}

export type TitleResolveSource = "meta" | "corpus" | "extract" | "raw";

export interface IEffectiveMusic {
    title: string;
    artist: string;
    originalTitle: string;
    originalArtist: string;
    source: TitleResolveSource;
    confidence: number;
}

export interface IResolveOptions {
    enabled?: boolean;
    metaTitle?: unknown;
    metaArtist?: unknown;
    corpus?: ITitleCorpus | null;
    minScore?: number;
}

/**
 * 统一解析出口：展示层与播放统计共用，保证「标题栏」与统计口径一致。
 * 优先级：用户手动改过的 meta > 语料库命中 > 启发式提取 > 原样。
 * 歌手只在语料库给出可信结果时才统一，避免给新歌编造歌手。
 */
export function resolveEffectiveMusic(
    rawTitle: unknown,
    rawArtist: unknown,
    options: IResolveOptions = {},
): IEffectiveMusic {
    const originalTitle = toText(rawTitle);
    const originalArtist = cleanArtist(rawArtist);
    const enabled = options.enabled !== false;
    // 区分「字段没设置」与「显式清空为空字符串」：自动矫正会把明显的噪声歌手
    // （如「全球典藏音乐」）清空为 ""，此时必须让 "" 生效，不能用 || 回退到
    // 原始噪声值，否则表现为「写了覆盖但显示没变」。undefined 才表示未设置。
    const hasMetaTitle = options.metaTitle !== undefined && options.metaTitle !== null;
    const hasMetaArtist = options.metaArtist !== undefined && options.metaArtist !== null;
    const metaTitle = toText(options.metaTitle);
    const metaArtist = cleanArtist(options.metaArtist);

    if (hasMetaTitle || hasMetaArtist) {
        return {
            title: hasMetaTitle ? metaTitle : originalTitle,
            artist: hasMetaArtist ? metaArtist : originalArtist,
            originalTitle,
            originalArtist,
            source: "meta",
            confidence: 1,
        };
    }
    if (!enabled || !originalTitle) {
        return {
            title: originalTitle,
            artist: originalArtist,
            originalTitle,
            originalArtist,
            source: "raw",
            confidence: 0,
        };
    }

    const extracted = extractTrackTitle(originalTitle);
    const hit = resolveTitleCorpus(
        options.corpus ?? null,
        extracted.title,
        options.minScore,
    );
    if (hit) {
        return {
            title: hit.title,
            artist: hit.artist || originalArtist,
            originalTitle,
            originalArtist,
            source: "corpus",
            confidence: hit.confidence,
        };
    }
    return {
        title: extracted.title,
        artist: originalArtist,
        originalTitle,
        originalArtist,
        source: extracted.changed ? "extract" : "raw",
        confidence: extracted.confidence,
    };
}
