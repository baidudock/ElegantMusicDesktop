/**
 * 搜索词清洗（纯逻辑，零依赖）。
 *
 * 背景：用户经常把从别处复制来的歌名直接丢进搜索框，于是搜索词里夹着
 * 「【无损高音质】」「(Live版)」「(电视剧《夏至未至》插曲)」这类标签。
 * 这些词会**把平台搜索带偏**——实测网易云搜「【无损高音质】夜曲」返回的是
 * 完全无关的「时光的礼物」，剥掉标签后才能搜到「夜曲」。
 *
 * 但**歌手名不能剥**。平台搜索是联合匹配，「歌名 + 歌手」命中的是
 * 「原唱/翻唱/演奏版」的聚合条目；剥掉歌手反而会让正版沉底。
 * 实测搜「孤勇者 - 陈奕迅」首条就是正版《孤勇者/陈奕迅》，
 * 而搜「孤勇者」首条仍是正版但次条变成《孤勇者(童声版)/王静瑶》。
 *
 * 所以本模块只剥**噪音标签**，保留歌手与歌名主体：
 * 1. 画质 / 营销词：【无损高音质】、[4K]、完整版、独家…
 * 2. 版本标注：(Live版)、(钢琴版)、(伴奏)、(纯音乐)…
 * 3. 影视综艺标注：(电视剧《xxx》插曲)、(电影原声)…
 *
 * 保守原则：任何看不懂的结构一律原样返回，绝不为了「干净」而误伤歌名。
 */

/* ------------------------------ 词表 ------------------------------ */

/** 画质 / 品质 / 营销类标签词 */
const QUALITY_WORDS = [
    "无损",
    "高音质",
    "超高音质",
    "高画质",
    "超高画质",
    "超清",
    "高清",
    "超高清",
    "臻品音质",
    "臻品音质",
    "hi-res",
    "hires",
    "hd",
    "4k",
    "8k",
    "hdr",
    "flac",
    "ape",
    "wav",
    "完整版",
    "全攻略",
    "独家",
    "首发",
    "完整",
    "高品音质",
    "最高音质",
    "超高品音质",
    "臻品",
    "母带",
    "hi-fi",
    "hifi",
    "无损音质",
    "官方版",
    "原版",
    "抢先听",
    "试听",
    "限时",
    "热播",
    "320k",
    "128k",
    "动态歌词",
    "歌词版",
    "官方",
];

/** 版本 / 演绎形式标注词 */
const VERSION_WORDS = [
    "live",
    "live版",
    "现场版",
    "现场",
    "钢琴版",
    "钢琴伴奏",
    "钢琴演奏",
    "纯钢琴",
    "纯音乐",
    "吉他版",
    "吉他",
    "伴奏",
    "伴奏版",
    "纯人声",
    "人声",
    "翻唱版",
    "翻唱",
    "童声版",
    "童声",
    "女声版",
    "男声版",
    "电音版",
    "remix",
    "dj版",
    "加速版",
    "慢速版",
    "原唱版",
    "原唱",
    "演唱版",
    "cover",
    "instrumental",
    "karaoke",
    "伴奏纯音乐",
    "钢琴纯音乐",
    "录音室版",
    "纯歌",
    "人声伴奏",
    "清唱版",
    "吉他弹唱",
    "钢琴弹唱",
    "女声",
    "男声",
    "童声",
    "remastered",
    "remaster",
    "explicit",
    "lossless",
    "acoustic",
];

/** 影视 / 综艺 / 剧集等出处标注词 */
const MEDIA_WORDS = [
    "电视剧",
    "电影",
    "动漫",
    "动画",
    "综艺",
    "纪录片",
    "连续剧",
    "影视剧",
    "插曲",
    "片尾曲",
    "片头曲",
    "主题曲",
    "宣传曲",
    "推广曲",
    "电台版",
    "ost",
    "tv",
    "soundtrack",
];

/* ------------------------------ 正则 ------------------------------ */

/**
 * 匹配成对的括号标签（含内容），兼容半角 () 与全角 （）。
 * 方括号与圆括号分开处理：圆括号里可能是歌名的一部分，
 * 只在内容被判定为「全是标签词」时才剥。
 */
const BRACKET_TAG_RE = /[【[（(]([^【】[\]（）()]*)[】\]）)]/g;

/**
 * 影视 / 综艺标注：内容里可能夹书名号，如 `(电视剧《夏至未至》插曲)`。
 * 只要内容中**出现任一媒体词**就整体剥掉。
 */
const MEDIA_RE = new RegExp(
    MEDIA_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
    "i",
);

/** 标签词之间允许的分隔符 */
const TAG_SEP_RE = /^[\s\-–—/·、,，+&|]+$|^(?:和|与|and|&)$/i;

/** 标签词可以带的后缀：`Live版`、`伴奏版`、`钢琴演奏` 里的「版」等 */
const TAG_SUFFIX_RE = /^(?:版|版本|演奏|版演绎)$/;

/**
 * 判断一段内容是否**全部由标签词构成**。
 *
 * 做法：逐词从开头剥离（词与词之间可无分隔或有分隔符），
 * 剥完后必须只剩下分隔符或「版」这类后缀，否则整体不认。
 * 这样 `4K高画质`、`Live版`、`DJ Remix` 能命中，
 * 而 `电视剧《夏至未至》插曲`（含非标签字符）不会被误判。
 */
function isAllTagWords(content: string, words: Set<string>): boolean {
    let rest = content.trim();
    if (!rest) {
        return false;
    }
    let matched = false;
    // 最多剥 5 轮，防止异常输入导致死循环
    for (let round = 0; round < 5; round++) {
        let hit = false;
        for (const word of words) {
            if (!word) {
                continue;
            }
            const lower = rest.toLowerCase();
            if (lower.startsWith(word.toLowerCase())) {
                rest = rest.slice(word.length).trim();
                hit = true;
                matched = true;
                break;
            }
        }
        if (hit) {
            // 词后面可能紧跟「版」这类后缀，一并吃掉
            const suffix = rest.match(TAG_SUFFIX_RE);
            if (suffix) {
                rest = rest.slice(suffix[0].length).trim();
            }
            continue;
        }
        break;
    }
    return matched && (!rest || TAG_SEP_RE.test(rest));
}

/** 归一化空白（含中文空格） */
const WS_RE = /\s+/g;

/** 剥完之后的残留括号内容里若还有书名号之类噪音，做最后一道清理 */
const RESIDUAL_TAG_RE = /[【[（(]\s*[】\]）)]/g;

/* ------------------------------ 主函数 ------------------------------ */

export interface ISearchQueryResult {
    /** 清洗后的搜索词；与原词相同表示没做任何改动 */
    query: string;
    /** 原词 */
    original: string;
    /** 是否发生了清洗 */
    cleaned: boolean;
    /** 剥掉的标签，按出现顺序 */
    removed: string[];
}

/**
 * 清洗搜索词：只剥噪音标签，保留歌手名与歌名主体。
 *
 * @param input 用户输入的原始搜索词
 */
export function extractSearchQuery(input: unknown): ISearchQueryResult {
    const original = typeof input === "string" ? input.trim() : "";
    if (!original) {
        return { query: "", original: "", cleaned: false, removed: [] };
    }

    const removed: string[] = [];
    const collect = (matched: string) => {
        const text = matched.trim();
        if (text) {
            removed.push(text);
        }
    };

    const qualitySet = new Set(QUALITY_WORDS);
    const versionSet = new Set(VERSION_WORDS);

    // 逐个匹配成对括号，按内容判定属于哪一类标签
    let work = original.replace(BRACKET_TAG_RE, (whole, content: string) => {
        const text = String(content ?? "").trim();
        if (!text) {
            return whole;
        }
        // 影视 / 综艺类：内容里出现媒体词即整体剥掉
        if (MEDIA_RE.test(text)) {
            collect(whole);
            return " ";
        }
        // 画质 / 营销类
        if (isAllTagWords(text, qualitySet)) {
            collect(whole);
            return " ";
        }
        // 版本标注类
        if (isAllTagWords(text, versionSet)) {
            collect(whole);
            return " ";
        }
        // 不认识的括号内容 → 原样保留（可能是歌名的一部分）
        return whole;
    });

    // 清掉剥剩下的空括号
    work = work.replace(RESIDUAL_TAG_RE, " ");

    // 归一化空白
    work = work.replace(WS_RE, " ").trim();

    // 剥完什么都不剩 → 保留原词（说明整句都是标签，剥了反而搜不到）
    if (!work) {
        return { query: original, original, cleaned: false, removed: [] };
    }

    // 只剩歌手名之类、没有歌名主体 → 保留原词
    if (work.length < 2) {
        return { query: original, original, cleaned: false, removed: [] };
    }

    return {
        query: work,
        original,
        cleaned: work !== original,
        removed,
    };
}
