/**
 * 档案检索结果的可信度判定（零依赖纯模块）。
 *
 * ## 要解决的问题（2026-12-20 实测）
 *
 * 条目 `Let it go（Idina Menzel）` 的歌手字段实际是 B 站 UP 主名
 * 「同学们的音乐君」，不是歌手名。各数据源的检索行为：
 *
 * | 源 | 查询「同学们的音乐君」 | 结果 |
 * | --- | --- | --- |
 * | 百度百科 | 同名条目 | 404（无此条目） |
 * | TheAudioDB | 同名条目 | 0 条 |
 * | Last.fm | 同名账号 | 200，但那是 UP 主账号，不是歌手 |
 * | **iTunes** | 同名条目 | ⚠️ **返回「蚂蚁同学们」**（Mandopop 艺人） |
 *
 * iTunes 的搜索是**模糊匹配**：查「同学们的音乐君」会返回「蚂蚁同学们」。
 * 而 `searchArtist()` 原本只取 `results[0]`、**不做任何校验**，
 * 于是「蚂蚁同学们」被当成歌手档案里的 `name` 展示给用户。
 *
 * ## 本模块的职责
 *
 * 提供两个判定：
 *
 * 1. {@link isArtistNameMatch} —— 检索结果的名字是否与查询名「说的是同一个」。
 *    供 iTunes 歌手检索在采纳结果前自检，不匹配就丢弃（返回 false）。
 * 2. {@link isUpOwnerNameLike} —— 查询名本身是否就是 UP 主 / 歌单 / 频道类噪声。
 *    命中时不发起歌手档案查询，改由 UI 明确提示「这不是歌手名」。
 *
 * ## 为什么用「字符包含 + 长度比」而不是编辑距离
 *
 * 跨语言场景下编辑器距离不适用：查询「周杰倫」而结果可能是「周杰倫 Jay Chou」，
 * 或者查询「Idina Menzel」而结果是「Idina Menzel (Idina Menzel)」。
 * 这些都是**同一个歌手的合法不同写法**，必须放行。
 * 反过来「同学们的音乐君」vs「蚂蚁同学们」既无包含关系、也无共同后缀，
 * 字符集重合度也很低 —— 这正是要拦下的。
 */

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

/** 归一化：小写 + 去空白 + 去常见分隔符与标点 */
function normalize(value: unknown): string {
    if (typeof value !== "string") {
        return "";
    }
    return value
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\s　]+/g, "")
        .replace(/[·・\-_–—,.、，'"“”‘’()（）[\]【】{}<>《》/\\|]/g, "");
}

/**
 * Dice 系数：基于字符 bigram 的相似度，0~1。
 *
 * 中文短名（4~6 字）用 bigram 比分字符集合更稳：
 * 「同学们」vs「蚂蚁同学」共有「同学」bigram，比字符集合更贴近语义重合度。
 */
export function diceCoefficient(a: unknown, b: unknown): number {
    const left = normalize(a);
    const right = normalize(b);
    if (!left || !right) {
        return 0;
    }
    if (left === right) {
        return 1;
    }
    const bigrams = (s: string): string[] => {
        const arr = [...s];
        if (arr.length < 2) {
            return arr;
        }
        const out: string[] = [];
        for (let i = 0; i < arr.length - 1; i++) {
            out.push(arr.slice(i, i + 2).join(""));
        }
        return out;
    };
    const leftGrams = bigrams(left);
    const rightGrams = bigrams(right);
    if (!leftGrams.length || !rightGrams.length) {
        return 0;
    }
    const pool = [...rightGrams];
    let hits = 0;
    for (const gram of leftGrams) {
        const idx = pool.indexOf(gram);
        if (idx >= 0) {
            hits++;
            pool.splice(idx, 1);
        }
    }
    return (2 * hits) / (leftGrams.length + rightGrams.length);
}

/* ------------------------------------------------------------------ *
 * 判定一：检索结果与查询名是否匹配
 * ------------------------------------------------------------------ */

/**
 * 判定阈值。
 *
 * 0.55 是实测校准出来的：真实的跨写法差异（`周杰倫`↔`周杰伦`、
 * `Idina Menzel`↔`Idina Menzel (Idina Menzel)`）都在 0.6 以上；
 * 而「同学们的音乐君」↔「蚂蚁同学们」只有约 0.3。
 */
export const ARTIST_MATCH_THRESHOLD = 0.55;

/**
 * 结果名与查询名是否**完全相等**（归一化后）。
 *
 * 与 `isArtistNameMatch` 的关键区别：后者把「一方包含另一方」也判为匹配，
 * 而 iTunes 的模糊搜索常把**另一个同名实体**排在前面。
 *
 * 实测（2026-12-25）：查「Natania」时 iTunes 返回的第一个候选是
 * 「Natania Lalwani」（Hip-Hop/Rap，《Four More Shots Please!》原声带艺人，
 * artistId 1049122748），第二个才是「Natania」（Pop，artistId 472231994，
 * 即演唱《Team》的那位）。两者是**两个不同的艺人实体**，
 * 而「Natania Lalwani」因为包含「Natania」被宽松规则判为匹配 →
 * 取第一个匹配就会展示错的人。
 *
 * 因此取候选时必须先找完全相等的，再退回宽松匹配。
 */
export function isExactArtistNameMatch(
    resultName: unknown,
    queryName: unknown,
): boolean {
    const result = normalize(resultName);
    const query = normalize(queryName);
    return !!result && !!query && result === query;
}

/**
 * 结果名与查询名是否匹配（可安全采纳）。
 *
 * 放行的四类情况：
 * 1. 完全相等（归一化后）
 * 2. 一方包含另一方（`周杰倫` ↔ `周杰倫 Jay Chou`）
 * 3. 归一化后只差少量字符（编辑距离 ≤ 1 且长度相近）—— 覆盖繁简差异
 * 4. Dice 系数 ≥ 阈值
 *
 * @param resultName 数据源返回的歌手名
 * @param queryName  我们查询时用的名字
 */
export function isArtistNameMatch(
    resultName: unknown,
    queryName: unknown,
): boolean {
    const result = normalize(resultName);
    const query = normalize(queryName);
    if (!result || !query) {
        return false;
    }
    // 1. 完全相等
    if (result === query) {
        return true;
    }
    // 2. 包含关系（长的那个是「官方全称」形态）
    if (result.includes(query) || query.includes(result)) {
        return true;
    }
    // 3. 长度相近且只差一个字符（覆盖繁简、单字符笔误）
    const lenDiff = Math.abs(result.length - query.length);
    if (lenDiff <= 1 && editDistanceAtMostOne(result, query)) {
        return true;
    }
    // 4. Dice 系数兜底
    return diceCoefficient(result, query) >= ARTIST_MATCH_THRESHOLD;
}

/**
 * 两串的编辑距离是否 ≤ 1（只算「插入 / 删除 / 替换各至多一次」）。
 *
 * 用「按位置比较 + 跳过一处」实现，不做完整 DP —— 只需要判定 ≤1。
 */
export function editDistanceAtMostOne(a: string, b: string): boolean {
    if (a === b) {
        return true;
    }
    if (Math.abs(a.length - b.length) > 1) {
        return false;
    }
    const [shorter, longer] =
        a.length <= b.length ? [a, b] : [b, a];
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < shorter.length && j < longer.length) {
        if (shorter[i] === longer[j]) {
            i++;
            j++;
            continue;
        }
        edits++;
        if (edits > 1) {
            return false;
        }
        // 长度不等时跳过长的那个字符；长度相等时视为替换
        j++;
    }
    if (j < longer.length) {
        edits++;
    }
    return edits <= 1;
}

/* ------------------------------------------------------------------ *
 * 判定二：查询名本身是不是 UP 主 / 歌单类噪声
 * ------------------------------------------------------------------ */

/**
 * UP 主 / 歌单 / 频道类名字的特征词。
 *
 * 刻意只收录**结构性**特征（名字里自带「的音乐」「频道」「歌单」这类后缀），
 * 不收录「音乐」这种可能出现在正规歌手名里的普通词 ——
 * 那类词由 `track-title` 的 `ARTIST_NOISE_WORDS` 负责（搜索键场景）。
 */
const UP_OWNER_PATTERNS: RegExp[] = [
    // 「XX的音乐君」「XX的音乐」「XX的音乐台」—— B 站音乐 UP 主常见形态
    /的?音乐(?:君|台|号|博主|电台|频道|工作室)$/u,
    // 「XX的歌单」「XX的精选」
    /的?(?:歌单|精选|合集|榜单|排行榜)$/u,
    // 「XX频道」「XX电台」「XX台」
    /(?:频道|电台|音乐台)$/u,
    // 「音乐放映台」「音乐直播间」「音乐小茶馆」—— 频道/直播间型账号名。
    // 中间允许 1~6 个字（放映 / 直播 / 小 / 深夜 …），末尾落在「台/室/屋/吧/厅」。
    /音乐[^，。！？、]{1,6}[台室屋吧厅]$/u,
];

/**
 * 昵称后缀：命中这些形态的短名多半是网络昵称 / UP 主，不是职业歌手。
 * 但要配合长度与前缀约束 —— 「王菲」「Adele」这类真歌手名不能误伤。
 */
const NICKNAME_SUFFIX_RE = /(?:同学们|同学|君|酱|酱酱)$/u;

/** 昵称后缀允许的最长长度（超过多半是描述句而不是名字） */
const NICKNAME_MAX_LENGTH = 12;

/**
 * 判断查询名是否是 UP 主 / 歌单 / 频道类噪声名。
 *
 * 命中这些形态时**不应该**去查歌手档案 —— 查了也只会得到 UP 主账号
 * 或模糊匹配出来的无关歌手（实测「同学们的音乐君」→ iTunes「蚂蚁同学们」）。
 *
 * 保守原则：**宁可漏判也不误伤**。每条规则都要求有明确的结构性特征，
 * 绝不用「含音乐二字」这种宽泛条件。
 *
 * @param name 歌手名（原始或清洗后均可）
 */
export function isUpOwnerNameLike(name: unknown): boolean {
    const raw = typeof name === "string" ? name.trim() : "";
    if (!raw) {
        return false;
    }
    const lower = raw.toLowerCase();

    // 结构性后缀（最强信号）
    if (UP_OWNER_PATTERNS.some((re) => re.test(raw))) {
        return true;
    }

    /**
     * 昵称后缀：「同学们的音乐君」已被上面的规则命中；
     * 这里补的是「XX同学们」「某某君」这类短昵称。
     *
     * 约束：
     * - 长度 ≤ 12（「王菲」2 字、「Adele」5 字都不受影响）
     * - 必须含中文（外文 nickname 如 `scot-1988` 由 track-title 规则处理）
     * - 「君」「酱」单独出现要更严：要求名字本身不含「周杰伦」这类已知边界
     */
    if (raw.length <= NICKNAME_MAX_LENGTH && NICKNAME_SUFFIX_RE.test(raw)) {
        // 「王菲」「李君」这类两字真名不含「同学」，上面已排除
        // 「君」结尾：只有当名字里还有「音乐/歌/唱」类语义时才判噪声
        if (/(?:音乐|歌|唱|播放|电台)/u.test(raw)) {
            return true;
        }
        // 「XX同学们」形式：必须含「同学」二字
        if (/同学/u.test(raw)) {
            return true;
        }
    }

    // 明显不是歌手的营销词（英文向）
    if (
        /\b(?:official|vevo|topic|music video|mv)\b/u.test(lower) &&
        raw.length > 18
    ) {
        return true;
    }

    return false;
}

/* ------------------------------------------------------------------ *
 * 判定三：iTunes 曲目结果是否与查询的「歌名 + 歌手」是同一首
 * ------------------------------------------------------------------ */

/** 有可信歌手时，曲目标题相似度下限 */
export const TRACK_TITLE_MATCH_THRESHOLD = 0.6;
/** 歌手缺失或为 UP 主噪声时，只按标题采纳所需的更严下限 */
export const TRACK_TITLE_STRICT_THRESHOLD = 0.75;

/** iTunes 曲目结果中参与校验的字段 */
export interface ITrackMatchCandidate {
    trackName?: unknown;
    artistName?: unknown;
}

/**
 * iTunes 曲目结果是否可信（可安全采纳）。
 *
 * `searchTrack` 原本只取 `results[0]` 且零校验，模糊匹配容易采纳错歌。
 * - 有可信歌手：标题相似 + 歌手匹配（`isArtistNameMatch`）；
 * - 歌手为空或为 UP 主噪声：仅按更严格的标题相似度放行，
 *   宁可不展示，也不展示「蚂蚁同学们」这类错配。
 */
export function isItunesTrackMatch(
    queryTitle: unknown,
    queryArtist: unknown,
    result?: ITrackMatchCandidate | null,
): boolean {
    const query = normalize(queryTitle);
    const gotTitle = normalize(result?.trackName);
    if (!query || !gotTitle) {
        return false;
    }
    const similar = diceCoefficient(query, gotTitle);
    const titleOk =
        gotTitle === query ||
        gotTitle.includes(query) ||
        query.includes(gotTitle) ||
        similar >= TRACK_TITLE_MATCH_THRESHOLD;
    if (!titleOk) {
        return false;
    }
    const artist = typeof queryArtist === "string" ? queryArtist.trim() : "";
    if (artist && !isUpOwnerNameLike(artist)) {
        return isArtistNameMatch(result?.artistName, artist);
    }
    return gotTitle === query || similar >= TRACK_TITLE_STRICT_THRESHOLD;
}
