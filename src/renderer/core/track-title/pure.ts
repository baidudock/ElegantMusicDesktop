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
    | "artistSuffix" // 「歌名 - 歌手」尾部格式，拆出歌名
    | "tailTag" // 尾部括号标注（版本 / 来源 / feat），独立剥离
    | "corpus" // 命中本地歌单语料库
    | "none"; // 原样回退

export interface ITitleExtractResult {
    /** 有效标题：提取成功时为干净歌名，否则为原始标题 */
    title: string;
    /**
     * 从标题里**拆出来**的歌手（`artistSuffix` 策略才有）。
     *
     * 例：`Thats Why You Go Away - Michael Learns To Rock`
     * → title=`Thats Why You Go Away`、artist=`Michael Learns To Rock`。
     *
     * 不设时（其它策略）表示「没拆出歌手」，调用方应保留原始 artist 字段。
     */
    artist?: string;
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
    // B 站试听类视频的统一前缀：`百万级装备试听Fix You- Coldplay 酷玩【Hi-Res】`
    "百万级装备试听",
    "百万级装备听",
    "百万级装备",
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
/**
 * 游离在括号外的版本 / 来源词。
 * 刻意不收录「经典」「原唱」「钢琴版」「吉他版」这类可能构成歌名一部分的词，
 * 避免把 `欧美经典` 切成 `欧美`、把 `卡农（经典钢琴版）` 切坏。
 */
const FREE_VERSION_WORDS =
    /(伴奏|纯音乐|试听版|完整版|原版|无损|中英字幕|字幕|动态简谱|mv版?|live版?|remix版?|remaster(?:ed)?|radio edit|explicit|instrumental|demo|cover|extended mix|extended|extendedmix|edit版?|mix版?|slowed|sped up|reverb|网友改编|改编版|翻唱版|填词版|remix)/gi;

/** 《》「」『』包裹的候选歌名 */
const QUOTED_RE = /[《「『]([^》」』]{1,80})[》」』]/g;
/**
 * 「歌名 - 歌手」格式：`Hung Up- Madonna`、`Beauty and the Beast-Disney`。
 *
 * 关键难点：连字符**无法可靠区分方向**——真实数据里
 * `Apologize-Timbaland _ OneRepublic`（歌名在前）与
 * `Madonna - Hung Up`（歌手在前）都存在，判错就会把歌名当歌手。
 *
 * 因此判定必须依赖「尾部片段像不像歌手」这一特征：
 *   - 尾部片段要通过歌手可信度评分（排除 Various Artists / 歌单名 / UP 主名）；
 *   - 歌名段本身要像歌名（不含歌手名的标点特征）；
 *   - 两段都要够长，太短的对（`A - B`）一律不动。
 *
 * 注意：`Happy - Oh Wonder` 这类「歌名 - 歌手」同样成立，但仓库既有契约
 * 要求它原样保留（连字符被视为歌名的一部分）。为避免误伤既有行为，
 * 只有当**尾部片段确实是已知可识别的歌手形态**时才拆分。
 */
/**
 * 连字符两侧至少要有一侧是空白，才算「歌名 - 歌手」的分隔符。
 * 无空白的 `Loopty-Loo`、`T-Shirt` 是歌名自身的连字符，不能拆。
 * 允许连续两个连字符（`--Dana Winner演唱`）：B 站标题常用 `--` 接歌手，
 * 第二个连字符后可以不带空白。
 */
const TRAILING_ARTIST_RE =
    /^(.+?)(?:\s+[-–—]{1,2}\s*|[-–—]\s+|[-–—]{2}\s*)([^-–—]{1,40})$/;

/** 尾部片段看起来像歌手名的形态：纯字母/汉字/数字与空格，不含括号与标点（允许间隔号 ·） */
const ARTIST_LIKE_RE = /^[\p{L}\p{N}][\p{L}\p{N} '’&.\-·]{0,38}$/u;
/**
 * 尾部同时带英文名与中文译名：`Coldplay 酷玩`、`Pink Floyd 平克·弗洛伊德`。
 * 只保留前面的拉丁文原名，中文译名（含间隔号）不进歌手字段。
 */
const ARTIST_WITH_CJK_ALIAS_RE =
    /^([A-Za-z][A-Za-z0-9 .'’&-]*?)\s+[\p{Script=Han}·]{2,12}$/u;
/**
 * 歌手名尾随的「表演标注」：`Dana Winner演唱`、`Marc Terenzi演唱`、`许美静原唱`。
 * 这类后缀是视频标题的演唱说明，不是歌手名的一部分；不剥会让
 * `isNoiseArtistLike` 把整个歌手名判成噪声，进而误弹「选择歌手」。
 */
const ARTIST_PERFORMANCE_SUFFIX_RE =
    /(?:演唱者|演唱|原唱|主唱|翻唱|cover(?:ed)?(?:\s+by)?|sung\s+by)\s*$/i;
/** 歌名尾随的中文译名括号：`Moonlight Shadow（月光之影）` */
const HEAD_CJK_TRANSLATION_RE = /\s*[(（][\p{Script=Han}·]{2,12}[)）]\s*$/u;
/** 尾部「--动态简谱 / --简谱 / --教学」等 B 站曲谱与演示标注 */
const TRAILING_NOTE_TAG_RE =
    /\s*[-–—]{1,2}\s*(?:动态简谱|简谱|吉他谱|钢琴谱|乐谱|曲谱|动态歌词|歌词|字幕|教学|示范)\s*$/;
/**
 * 直角引号作**分类标签前缀**：`「R&B经典」The Loneliness - Babyface`。
 *
 * 只认「引号后紧跟拉丁字母/数字开头的内容」这一形态：真实歌名引号后
 * 接的通常是中文歌手名（`「我怀念的」孙燕姿`），不会被当标签剥掉。
 */
const CORNER_LABEL_PREFIX_RE =
    /^[「『][^」』]{1,40}[」』]\s*(?=[A-Za-z0-9])/;
/** 书名号内容明显是影视 / 片段标注而非歌名 */
const QUOTED_REJECT =
    /(片段|电影|电视剧|剪辑|预告|花絮|合集|精选|原声带|主题曲|插曲)|\bost\b/i;
/**
 * 尾部括号里的「已知信号 + 未知词」标注。
 *
 * 与 `stripTailTag` 既有的纯版本词表互补：那些是完整的已知版本词
 * （`Live`、`Remix`、`网友改编`），而这些是**夹带未知内容**的写法 ——
 * `(DJ小白版)` 里 `小白` 是未知词但 `DJ…版` 是已知版本形态，
 * `(《大话西游》片段)` 里 `大话西游` 是未知内容但 `片段` 是已知影视标注。
 *
 * 只用于判定「该不该剥这整个尾部括号」，不参与歌名主体的切分，
 * 因此不会碰到 `《完整的我》` 这类书名号包裹的真实歌名。
 */
const TAIL_TAG_MIXED_SIGNAL =
    /\bdj\b[^)）\]】]{0,12}版|片段|剪辑|预告|花絮|原声带|主题曲|插曲|\bost\b|电视剧|电影/i;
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
    artist?: string,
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
    const result: ITitleExtractResult = {
        title,
        originalTitle,
        strategy,
        confidence,
        changed: true,
    };
    if (artist) {
        result.artist = artist;
    }
    return result;
}

/**
 * 明显不是歌手、而是歌单 / 频道 / UP 主名的特征词。
 * 提前到「尾部 - 歌手」判定之前声明：那里要靠它排除噪声歌手。
 */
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

/**
 * 判断「歌名 - 歌手」格式是否成立，并给出拆分结果。
 *
 * **口径（2026-12-17 用户确认）：两段式也直接拆，不再要求语料库佐证。**
 * 默认「左 = 歌名，右 = 歌手」。
 *
 * 语料库（`corpus`）现在只用于一处：三段式剥版本尾段时，
 * 确认尾段**不是**已知歌手（避免把 `歌名 - 歌手 - Live Band` 的歌手段当噪音剥掉）。
 *
 * 保留的形态护栏（不依赖语料库）：长度下限、歌名段不含连字符、歌手段像人名、
 * 歌手段不是噪声名、歌手段不过长、`artistScore` 反向判定（首段更像歌手则不拆）。
 *
 * ⚠️ 代价（已知取舍）：`Justin Timberlake - Cry Me A River` 这种
 * **「歌手 - 歌名」写法会被拆反**（得到歌名 `Justin Timberlake`、歌手 `Cry Me A River`）。
 * 这是放宽门控的必然结果 —— 用户要求「直接直拆」。
 */
export function splitTrailingArtist(
    value: unknown,
    corpus?: ITitleCorpus | null,
): {
    title: string;
    artist: string;
} | null {
    const text = toText(value);
    if (!text) {
        return null;
    }
    /**
     * 三段式：`歌名 - 歌手 - 版本描述`。
     *
     * 典型样本（用户 2026-12-17 反馈）：
     * `Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice`
     *
     * 尾部那段 `remix drum score no drum voice` 是版本/制作描述，不是歌手。
     * 直接走 TRAILING_ARTIST_RE 会匹配失败（该正则的尾段不允许含连字符），
     * 于是整串被原样返回 —— 歌名与歌手都提取不出来。
     *
     * 先剥掉这段明确是版本描述的尾巴，让串退化回两段式再走原逻辑。
     * 判据严格（见 {@link stripTrailingVersionSegment}）：宁漏勿错。
     */
    // 先剥 B 站曲谱/演示尾注（如 `--动态简谱`），让串退化回两段式
    const withoutNoteTag = text.replace(TRAILING_NOTE_TAG_RE, "").trim();
    const strippedTail = stripTrailingVersionSegment(withoutNoteTag, corpus);
    const textForSplit = strippedTail ?? withoutNoteTag;
    const matched = TRAILING_ARTIST_RE.exec(textForSplit);
    if (!matched) {
        return null;
    }
    const head = matched[1].trim();
    const tail = matched[2].trim();
    if (!head || !tail) {
        return null;
    }
    // 两段都要够长，避免 `A - B` 这类短对被拆坏
    if (head.length < 3 || tail.length < 2) {
        return null;
    }
    // 歌名段里还有连字符 → 多连字符结构，一律不动
    if (/[-–—]/.test(head)) {
        return null;
    }
    // 尾部片段不像歌手名（含括号 / 斜杠 / 逗号等）→ 不拆
    if (!ARTIST_LIKE_RE.test(tail)) {
        return null;
    }
    // `Dana Winner演唱` / `许美静原唱`：先剥表演标注，再剥中文译名
    const performanceStripped = tail
        .replace(ARTIST_PERFORMANCE_SUFFIX_RE, "")
        .trim();
    // `Coldplay 酷玩` / `Pink Floyd 平克·弗洛伊德`：去掉尾随中文译名，只留原名
    const aliasMatched = ARTIST_WITH_CJK_ALIAS_RE.exec(performanceStripped);
    const artist = aliasMatched
        ? aliasMatched[1].trim()
        : performanceStripped;
    // 尾部是明显的噪声 / 占位名 → 不拆
    const lowerTail = artist.toLowerCase();
    if (ARTIST_NOISE_WORDS.some((word) => lowerTail.includes(word))) {
        return null;
    }
    // 尾部太长，多半是描述文字
    if (artist.length > 24) {
        return null;
    }
    // 首段明显更像歌手（`Madonna - Hung Up`）→ 方向是「歌手 - 歌名」，不拆
    if (artistScore(head, artist) >= 0.8 && artistScore(artist, head) < 0.8) {
        return null;
    }
    /**
     * 语料库门控：**已按用户 2026-12-17 要求放宽** —— 两段式也直接拆。
     *
     * 此前要求「尾部片段必须在语料库里作为歌手出现过 + 歌名必须在库里存在」
     * 才敢拆（防 `Justin Timberlake - Cry Me A River` 这类「歌手 - 歌名」被拆错）。
     * 用户明确要求「两段式也放宽语料库，直接直拆」。
     *
     * 现在的口径：**默认「左 = 歌名，右 = 歌手」**，不再依赖语料库佐证。
     *
     * 仍保留的护栏（形态层，不依赖语料库）：
     * - 歌名段 / 歌手段长度下限（`A - B` 短对不拆）；
     * - 歌名段不含连字符（多连字符结构不拆）；
     * - 歌手段形态像人名（`ARTIST_LIKE_RE`：纯字母/汉字/数字与空格）；
     * - 歌手段不是噪声名（`ARTIST_NOISE_WORDS`：全球典藏音乐、各类 Artists 等）；
     * - 歌手段不过长（> 24 字符多半是描述文字）；
     * - `artistScore` 反向判定：首段明显更像歌手且尾段不像 → 判为「歌手 - 歌名」，不拆。
     *
     * 语料库仍参与，但只作为**加分项**：命中时歌名/歌手用库里的规范写法
     * （由 `resolveTitleCorpus` 在上层完成），这里不再用它做准入门槛。
     */
    // `Moonlight Shadow（月光之影）` 里的中文译名括号不是歌名主体
    return { title: head.replace(HEAD_CJK_TRANSLATION_RE, "").trim(), artist };
}

/**
 * 判断尾部括号标注是否值得剥离（见 {@link stripTailTag}）。
 *
 * 只处理**尾部**的括号标注：`(网友改编)`、`(feat. Bo Bruce)`、`(Extended Mix)`，
 * 以及 2026-12-19 扩展的「已知信号 + 未知词」写法（`DJ小白版`、`《大话西游》片段`）。
 * 尾部标注是版本 / 来源 / 影视信息，不是歌名主体；**中间位置**的括号仍不动。
 */
/**
 * 剥掉「歌名 - 歌手 - 版本描述」里的**版本描述尾段**。
 *
 * 典型样本（用户 2026-12-17 反馈）：
 * `Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice`
 *
 * 判据（严格，宁漏勿错）：
 * 1. 至少有两段连字符结构（三段式才有「多余尾巴」可剥）；
 * 2. 尾段**不含**已知歌手名（语料库佐证 —— 若尾段本身就是歌手，绝不能当噪音剥掉）；
 * 3. 尾段必须命中明确的版本/制作描述信号（`remix`/`drum`/`score`/`cover`/`instrumental` 等），
 *    不能是随便一段英文短语 —— 避免把 `歌名 - 歌手 - 某英文词` 误剥。
 *
 * 返回剥掉尾巴后的串；不该剥时返回 null。
 */
export function stripTrailingVersionSegment(
    value: unknown,
    corpus?: ITitleCorpus | null,
): string | null {
    const text = toText(value);
    if (!text) {
        return null;
    }
    // 按连字符切段（与 TRAILING_ARTIST_RE 同口径的连字符集合）
    const segments = text.split(/\s*[-–—]\s*/);
    if (segments.length < 3) {
        return null;
    }
    const tail = segments[segments.length - 1].trim();
    if (!tail || tail.length < 3) {
        return null;
    }
    /**
     * 尾段若是**已知歌手**（语料库有这个名字），绝不能当描述剥掉。
     * 例如 `歌名 - 歌手 - Live Band` 里 `Live Band` 可能是歌手名。
     */
    const knownArtists = corpus?.artistNames;
    if (knownArtists?.has(normalizeTrackKey(tail))) {
        return null;
    }
    /**
     * 尾段必须是「版本/制作描述」—— 命中英文版本词。
     *
     * 判据同时要求：整段只由 ASCII 字母/数字/空格组成（描述性短语的形态），
     * 且命中至少一个版本词。这样 `remix drum score no drum voice` 命中，
     * 而 `Michael Learns To Rock`（无版本词）不会命中。
     */
    const VERSION_SEGMENT_WORDS =
        /\b(remix|remaster(?:ed)?|drum|score|instrumental|karaoke|cover|live|demo|edit|mix|slowed|reverb|acoustic|piano|guitar|bass|synth|beat|loop|vocal|voice|backing|track|version|extended)\b/i;
    if (!VERSION_SEGMENT_WORDS.test(tail)) {
        return null;
    }
    // 描述性尾段应当是纯 ASCII（版本词几乎都是拉丁文）
    if (!/^[\x20-\x7E]+$/.test(tail)) {
        return null;
    }
    const rebuilt = segments.slice(0, -1).join(" - ").trim();
    if (!rebuilt || rebuilt === text) {
        return null;
    }
    return rebuilt;
}

export function stripTailTag(value: unknown): string | null {
    const text = toText(value);
    if (!text) {
        return null;
    }
    // 尾部连续多个括号标注：`(feat. Bo Bruce) (Extended Mix)`、`[Remix]`
    const matched =
        /(?:\s*[(（[【][^()（）\]】]{1,60}[)）\]】]){1,3}\s*$/.exec(text);
    if (!matched) {
        return null;
    }
    const head = text.slice(0, matched.index).trim();
    if (!head) {
        return null;
    }
    // 尾部标注里必须含明确的版本/来源信号，否则不动（例如 `(Live)` 也算版本词）。
    // 2026-12-19 扩展：括号内夹带未知词但含**已知信号**时也剥 ——
    // `(DJ小白版)`、`(《大话西游》片段)` 这类 B 站型标注不是歌名主体。
    const tagText = matched[0];
    const hasSignal =
        /(feat|ft)\b\.?|remix|extended|edit|mix|version|伴奏|纯音乐|完整版|原版|无损|试听版|live|remaster|radio|explicit|instrumental|demo|cover|改编|翻唱|填词|slowed|sped|reverb|演唱会|巡回|音乐会|现场版|歌友会|见面会|音乐节|专场|巡演|演出|hi-?res|高解析|母带/i.test(
            tagText,
        ) || TAIL_TAG_MIXED_SIGNAL.test(tagText);
    if (!hasSignal) {
        return null;
    }
    return head;
}

/**
 * 从可能带噪声的标题里提取歌名，返回结构化结果（含策略与置信度）。
 * 无任何强信号时返回 `strategy: "none"` 且 `title === originalTitle`。
 */
export function extractTrackTitle(
    raw: unknown,
    corpus?: ITitleCorpus | null,
): ITitleExtractResult {
    const originalTitle = toText(raw);
    if (!originalTitle) {
        return originalResult("");
    }
    const detected = nfkc(originalTitle);
    /**
     * 直角引号分类标签前缀先剥掉再走后续流水线：
     * `「R&B经典」The Loneliness - Babyface` → `The Loneliness - Babyface`。
     * 之后仍可能命中语料库 / 尾部歌手拆分，不能在这里提前返回。
     */
    let working = detected;
    let strippedCornerLabel = false;
    if (CORNER_LABEL_PREFIX_RE.test(working)) {
        working = working.replace(CORNER_LABEL_PREFIX_RE, "").trim();
        strippedCornerLabel = !!working;
    }

    /**
     * 0) **语料库优先**（2026-12-17 用户确认「两段式也直接拆」后的配套修正）。
     *
     * 放宽语料库门控后，直拆默认「左=歌名、右=歌手」，
     * 会把 `Madonna - Hung Up`（歌手在前）拆反。
     *
     * 语料库的 `resolveTitleCorpus` 能**双向**匹配（它同时处理
     * 「歌名 - 歌手」与「歌手 - 歌名」），所以有库时必须让它先判，
     * 否则会丢掉这个能力。
     *
     * 无库时（冷启动）才走下面的直拆兜底。
     */
    const corpusHit = resolveTitleCorpus(
        corpus ?? null,
        working,
    );
    if (corpusHit) {
        return acceptedResult(
            originalTitle,
            corpusHit.title,
            "corpus",
            corpusHit.confidence,
            corpusHit.artist,
        );
    }

    // 1) 最强信号：书名号包裹。多个书名号视为歧义，保守回退。
    const masked = maskBracketed(working);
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
    if (LABEL_PREFIX_RE.test(working)) {
        const withoutLabel = stripNoisePhrases(
            working.replace(LABEL_PREFIX_RE, ""),
        );
        /**
         * 标签后若还带「歌名 -- 歌手演唱--动态简谱」，歌手信息在标签之后，
         * 继续拆；否则维持既有 labeled 行为，保留「歌手 - 歌名」连字符
         * （如 `【贾斯汀汀布莱克】Justin Timberlake - Cry Me A River 中英字幕`）。
         */
        const noteStripped = withoutLabel
            .replace(TRAILING_NOTE_TAG_RE, "")
            .trim();
        const lastSegment = noteStripped.split(/[-–—]{1,2}/).pop() ?? "";
        const labeledSplit =
            ARTIST_PERFORMANCE_SUFFIX_RE.test(lastSegment)
                ? splitTrailingArtist(noteStripped, corpus)
                : null;
        if (labeledSplit) {
            return acceptedResult(
                originalTitle,
                labeledSplit.title,
                "artistSuffix",
                0.7,
                labeledSplit.artist,
            );
        }
        return acceptedResult(
            originalTitle,
            withoutLabel,
            "labeled",
            0.8,
        );
    }

    // 3) 尾部括号标注：`(网友改编)`、`(feat. Bo Bruce) (Extended Mix)`、`[Hi-Res无损音质]`
    //    这类版本/来源信息不是歌名主体，独立于其它信号剥离。
    //    剥完之后仍要继续尝试「歌名 - 歌手」拆分：`歌名 - 歌手 [Hi-Res无损音质]`
    //    的歌手信息在方括号前面，不能只剥后缀就把带歌手的串原样返回。
    let withoutTail = stripTailTag(working);
    if (!withoutTail) {
        /**
         * 尾部带游离噪声词的写法：`...【Hi-Res】百万级装备试听`。
         * 先清掉噪声短语，让方括号标注回到串尾，再按尾部标注剥离。
         */
        const noiseStripped = stripNoisePhrases(working);
        if (noiseStripped && noiseStripped !== working) {
            withoutTail = stripTailTag(noiseStripped);
        }
    }
    if (withoutTail) {
        const headClean = stripNoisePhrases(withoutTail);
        const headHit = resolveTitleCorpus(corpus ?? null, headClean);
        if (headHit) {
            return acceptedResult(
                originalTitle,
                headHit.title,
                "corpus",
                headHit.confidence,
                headHit.artist,
            );
        }
        const headSplit = splitTrailingArtist(headClean, corpus);
        if (headSplit) {
            return acceptedResult(
                originalTitle,
                headSplit.title,
                "artistSuffix",
                0.7,
                headSplit.artist,
            );
        }
        return acceptedResult(
            originalTitle,
            headClean,
            "tailTag",
            0.75,
        );
    }

    // 4) 尾部「- 歌手」：`Hung Up- Madonna` → `Hung Up`
    //    只在连字符位于尾部、且语料库确认尾部片段确实是歌手时才拆
    //    （三段式 `歌名 - 歌手 - 版本描述` 例外：剥掉版本尾段后可直接拆，
    //      见 splitTrailingArtist 里的说明）。
    const split = splitTrailingArtist(working, corpus);
    if (split) {
        return acceptedResult(
            originalTitle,
            split.title,
            "artistSuffix",
            0.7,
            // 把拆出来的歌手带出去 —— 否则搜索键拿不到它（回落 originalArtist）
            split.artist,
        );
    }

    // 5) 没有书名号也没有标签，但含明确视频营销 / 画质 / 字幕短语
    NOISE_PHRASE_RE.lastIndex = 0;
    if (NOISE_PHRASE_RE.test(working)) {
        return acceptedResult(
            originalTitle,
            stripNoisePhrases(working),
            "noise",
            0.65,
        );
    }

    // 6) 只剥掉了直角引号分类标签（没有其它可提取的信号）
    if (strippedCornerLabel) {
        return acceptedResult(
            originalTitle,
            stripNoisePhrases(working),
            "labeled",
            0.8,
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
    corpus?: ITitleCorpus | null,
): string {
    const meta = toText(metaTitle);
    if (meta) {
        return meta;
    }
    const original = toText(rawTitle);
    if (!enabled || !original) {
        return original;
    }
    return extractTrackTitle(original, corpus).title;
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
    /**
     * 语料库里出现过的**所有**歌手写法（含被噪声过滤掉的原始写法）。
     * 用途：判断「歌名 - 歌手」连字符格式里尾部片段到底是不是歌手。
     * 这是纯语法区分不了的情况（`Happy - Oh Wonder` 与 `Hung Up- Madonna`
     * 结构完全相同），只能靠「这个歌手在库里出现过」来判断。
     */
    artistNames: Set<string>;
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
 * 明显的「不是歌手名」形态判定（2026-12-19 P1）。
 *
 * 与 {@link artistScore} 的分工：artistScore 是**可信度打分**，还会因
 * 「与歌名相同」「过长」「多歌手合写」等尺度问题降级；这些降级不宜用来
 * 清空歌手 —— 真实英文乐队名常超过 24 字符（`The Jimi Hendrix Experience`、
 * `Deutschland Sucht Den Superstar`），清空它们就是误伤。
 *
 * 这里只判两类可解释的**形态**，供搜索键决定「要不要把这个歌手丢掉」：
 *   1. 平台特征词（`ARTIST_NOISE_WORDS`：音乐 / 典藏 / Various Artists / 群星…）；
 *   2. UP 主名与翻唱说明（`scot-1988`、`飞翔的石头s`、`翻自张碧晨`）。
 *
 * 空串不算「噪声」，它表示「没有歌手」，由装配层补歌手逻辑处理。
 */
export function isNoiseArtistLike(artist: unknown): boolean {
    const name = cleanArtist(artist);
    if (!name) {
        return false;
    }
    const lower = name.toLowerCase();
    if (ARTIST_NOISE_WORDS.some((word) => lower.includes(word))) {
        return true;
    }
    return (
        // 分隔符 + 4 位以上数字收尾：B 站 ID 式 UP 主名（`scot-1988`）；
        // `Blink-182` 只有 3 位，不受影响
        /[-–—_]\d{4,}$/u.test(name) ||
        // 中文含「的」且尾随 1~2 个拉丁字符（`飞翔的石头s`）
        /[一-鿿]的[一-鿿]+[a-z0-9]{1,2}$/iu.test(name) ||
        // 翻自 / 翻唱说明，必须在「多歌手合写」之前判
        /(翻自|翻唱|演唱|cover)/i.test(name)
    );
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
    /**
     * 2026-12-19：UP 主名 / 翻唱说明形态降级（见 {@link isNoiseArtistLike}）。
     * 语料库投票（pickArtist）与自动矫正都靠 artistScore >= 0.8 判可信，
     * 这些名字此前拿到 1 分，被当成可信歌手一路传导到搜索词里。
     * 只降到 0.1（与「过长的视频描述」同档），不返回 0，
     * 保留 `buildTitleCorpus` 把写法记进 artistNames 的能力。
     */
    if (isNoiseArtistLike(name)) {
        return 0.1;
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
/**
 * 从 entries 构建语料索引；标题先经提取清洗，歌手先经保守清洗。
 *
 * 两遍扫描：
 *   1) 先收集全部歌手写法（歌手名集合），用于判定「歌名 - 歌手」的连字符方向；
 *   2) 再用这份歌手集合清洗歌名，让 `Hung Up- Madonna` 与 `Hung Up`
 *      落到同一个归一化键下，投票时才能互相印证歌手。
 */
export function buildTitleCorpus(entries: ICorpusEntry[]): ITitleCorpus {
    const groups = new Map<string, ICorpusGroup>();
    const artistNames = new Set<string>();
    const list = entries ?? [];

    for (const entry of list) {
        const artist = cleanArtist(entry?.artist);
        if (artist) {
            // 所有写法都记进歌手名集合（哪怕被噪声过滤），
            // 供「歌名 - 歌手」方向判定使用。
            artistNames.add(normalizeTrackKey(artist));
        }
    }
    const corpus: ITitleCorpus = { groups, artistNames };

    for (const entry of list) {
        const extracted = extractTrackTitle(entry?.title, corpus);
        const title = extracted.title;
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
        /**
         * 歌手投票优先用**标题里拆出来的歌手**：
         * `百万级装备试听Fix You- Coldplay 酷玩【Hi-Res】` 的 artist 字段是
         * UP 主名 `JLRS日落fm`，拆出来的 `Coldplay` 才是真歌手。
         * 只采信 `artistSuffix` 策略拆出的歌手；`corpus` 策略的歌手来自
         * 半成品语料，若采信会把先扫到的条目歌手错记到后面同名的条目上。
         */
        const splitArtist =
            extracted.strategy === "artistSuffix"
                ? cleanArtist(extracted.artist)
                : "";
        const artist = splitArtist || cleanArtist(entry?.artist);
        if (artist && artistScore(artist, title) > 0) {
            group.artists.set(
                artist,
                (group.artists.get(artist) ?? 0) + weight,
            );
        }
    }
    return corpus;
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
 * 判断一个语料库键能否作为「前缀/后缀匹配」的歌名候选。
 *
 * 背景（2026-12-28 用户反馈「虫儿飞 郑伊健」不触发自动搜索）：
 * 原实现统一要求 `groupKey.length >= 4`，本意是避免 `Hey`、`Bad` 这类
 * 过短的英文键抢走匹配。但**三字中文歌名极其常见**（虫儿飞、吻别、海阔天空
 * 之外的「那些年」「小幸运」「后来」……），一律被排除 → 语料库明明有
 * 「虫儿飞 + 郑伊健」，却匹配不上「虫儿飞 郑伊健」这种写法。
 *
 * 收紧后的判据（宁漏勿错）：
 * - 长度 ≥ 4：**直接放行**（原行为不变）；
 * - 长度 3：**仅当全为 CJK 汉字时放行** —— 中文三字歌名是主流，
 *   而 `Hey` / `Bad` / `Let` 这类三字母英文词仍被排除；
 * - 长度 ≤ 2：一律排除。
 *
 * 之所以敢放宽到 3：匹配成立还需另外两道闸门 ——
 * 多出来的部分必须是**语料库里已知的歌手名**（`knownArtists.has(rest)`），
 * 且该歌手名长度 ≥ 3。短键 + 已知歌手名的组合在中日韩曲库里指向明确。
 */
function isAffixCandidateKey(groupKey: string): boolean {
    if (groupKey.length >= 4) {
        return true;
    }
    if (groupKey.length === 3) {
        // 三字且全为 CJK 汉字（不含数字与拉丁字母）
        return /^[\p{Script=Han}]{3}$/u.test(groupKey);
    }
    return false;
}

/**
 * 找出「库键是查询键前缀」或「库键是查询键后缀」的最佳匹配。
 *
 * 用于处理两种连字符写法：
 *   - `Hung Up- Madonna` → 键 `hungupmadonna`，库键 `hungup` 是**前缀**；
 *   - `Madonna - Hung Up` → 键 `madonnahungup`，库键 `hungup` 是**后缀**。
 * 尾部/前缀多出来的部分必须是库里已知的歌手名，否则不敢匹配。
 * 只取最长的那个库键，避免 `Hung` 抢走 `Hung Up`。
 */
function findAffixedMatch(
    corpus: ITitleCorpus,
    key: string,
): string | null {
    const knownArtists = corpus.artistNames;
    if (!knownArtists || !knownArtists.size) {
        return null;
    }
    let best = "";
    for (const groupKey of corpus.groups.keys()) {
        if (!isAffixCandidateKey(groupKey)) {
            continue;
        }
        let rest = "";
        if (key.startsWith(groupKey)) {
            // 歌名 - 歌手
            rest = key.slice(groupKey.length);
        } else if (key.endsWith(groupKey)) {
            // 歌手 - 歌名
            rest = key.slice(0, key.length - groupKey.length);
        } else {
            continue;
        }
        if (rest.length < 3) {
            continue;
        }
        // 多出来的尾部必须是已知歌手名
        if (!knownArtists.has(rest)) {
            continue;
        }
        if (groupKey.length > best.length) {
            best = groupKey;
        }
    }
    return best || null;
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

    // 尾部多出歌手名的写法：`Hung Up- Madonna` 的键是 `hungupmadonna`，
    // 而库里的规范写法是 `hungup`。前缀能对上，说明尾部就是多出来的歌手名。
    // 这种情况下用库里的规范写法 + 歌手，比模糊匹配更准。
    const prefixed = findAffixedMatch(corpus, key);
    if (prefixed) {
        const group = corpus.groups.get(prefixed);
        if (group) {
            const canonical = pickVariant(group.variants);
            return {
                title: canonical || toText(title),
                artist: pickArtist(group.artists, canonical),
                confidence: 0.9,
                exact: false,
            };
        }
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

    // 优先用「尾部括号标注剥离」的结果查库：`All I Want (feat. ...)` 这种
    // 剥离后正是库里的规范写法，能直接命中并连歌手一起统一。
    const extracted = extractTrackTitle(originalTitle, options.corpus ?? null);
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
        // `artistSuffix` 策略会把「歌名 - 歌手」里的歌手拆出来；
        // 那时必须采信它 —— 否则搜索键拿到的是空 artist（回落 originalArtist）。
        artist: extracted.artist || originalArtist,
        originalTitle,
        originalArtist,
        source: extracted.changed ? "extract" : "raw",
        confidence: extracted.confidence,
    };
}

/**
 * 覆盖层里的标题是不是上一版自动矫正留下的「歌名 - 歌手」脏值。
 *
 * 背景：旧版自动矫正把 `「R&B经典」The Loneliness - Babyface` 写成了
 * `title: "he Loneliness - Babyface"`。meta 优先级最高，之后无论再点几次
 * 「自动矫正」，`resolveEffectiveMusic` 都把这段脏 meta 当成用户手改值原样
 * 返回，表现为「没法自动提取歌曲名和歌手」。
 *
 * 判定刻意保守：只有 meta 标题尾部能拆出**可信歌手**（原始标题重新提取也
 * 拆出同一歌手、与原始 artist 字段同名，或语料库里作为歌手出现过）才算脏
 * meta，避免把用户手改的普通标题误当脏值。
 * 仅在显式「自动矫正」动作里使用；展示层仍严格尊重 meta 优先级。
 */
export function isStaleArtistSuffixMeta(
    metaTitle: unknown,
    rawTitle: unknown,
    rawArtist: unknown,
    corpus?: ITitleCorpus | null,
): boolean {
    const title = toText(metaTitle);
    if (!title) {
        return false;
    }
    const split = splitTrailingArtist(title, corpus ?? null);
    if (!split) {
        return false;
    }
    const tailKey = normalizeTrackKey(split.artist);
    if (!tailKey) {
        return false;
    }
    if (tailKey === normalizeTrackKey(rawArtist)) {
        return true;
    }
    /**
     * 原始标题重新提取也拆出**同一个歌手** —— 说明覆盖层里的标题就是
     * 同一串「歌名 - 歌手」，只是旧版没拆开。用无语料提取避免被脏语料带偏。
     */
    const rawExt = extractTrackTitle(toText(rawTitle), null);
    if (
        rawExt.strategy === "artistSuffix" &&
        normalizeTrackKey(rawExt.artist) === tailKey
    ) {
        return true;
    }
    return corpus?.artistNames?.has(tailKey) ?? false;
}
