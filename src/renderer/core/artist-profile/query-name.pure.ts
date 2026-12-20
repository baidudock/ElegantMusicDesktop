/**
 * 查询名归一（零依赖纯逻辑）。
 *
 * 实际问题：本地标签里的歌手名常是「伊莲（Hélène Rollès）」这种
 * 「中文名（外文名）」写法。原样丢给任何搜索接口都匹配不到 ——
 * 实测 MusicBrainz / TheAudioDB / iTunes 对该全名均返回 0 条，
 * 而只取括号内的「Hélène Rollès」即可命中。
 *
 * 这里把一个原始名展开成有序候选名列表，调用方依次尝试、命中即停。
 * 顺序遵循「信息量从大到小」：原名（可能已被平台收录）→ 括号内
 * （通常是正名/外文名）→ 括号外（通常是中文名/译名）→ 去空格拉丁名。
 */

/** 括号对（含全角） */
const PAREN_PAIRS: Array<[string, string]> = [
    ["（", "）"],
    ["(", ")"],
    ["【", "】"],
    ["[", "]"],
    ["《", "》"],
];

/** 拉丁字母（含带重音的字母）：用于识别「外文名」片段 */
const LATIN_RE = /[A-Za-zÀ-ɏ]/;

/** CJK 汉字：用于判断片段是否含中文（中文名片段不做去重音变体） */
const CJK_RE = /[㐀-䶿一-鿿]/;

/** 是否含 CJK 汉字 */
function hasCJK(raw: string): boolean {
    return CJK_RE.test(raw);
}

/** 拉丁字母（含重音）转写：é→e、è→e 等，用于「去重音」候选 */
const ACCENT_MAP: Record<string, string> = {
    à: "a", á: "a", â: "a", ã: "a", ä: "a", å: "a", ā: "a", ă: "a", ą: "a",
    ç: "c", ć: "c", č: "c", ĉ: "c", ċ: "c",
    ď: "d",
    è: "e", é: "e", ê: "e", ë: "e", ē: "e", ĕ: "e", ė: "e", ę: "e", ě: "e",
    ĝ: "g", ğ: "g", ġ: "g", ģ: "g",
    ĥ: "h", ħ: "h",
    ì: "i", í: "i", î: "i", ï: "i", ĩ: "i", ī: "i", ĭ: "i", į: "i", ı: "i",
    ĵ: "j",
    ķ: "k",
    ĺ: "l", ļ: "l", ľ: "l", ł: "l",
    ñ: "n", ń: "n", ņ: "n", ň: "n",
    ò: "o", ó: "o", ô: "o", õ: "o", ö: "o", ø: "o", ō: "o", ŏ: "o", ő: "o",
    ŕ: "r", ŗ: "r", ř: "r",
    ś: "s", ŝ: "s", ş: "s", š: "s",
    ţ: "t", ť: "t", ŧ: "t",
    ù: "u", ú: "u", û: "u", ü: "u", ũ: "u", ū: "u", ŭ: "u", ů: "u", ű: "u", ų: "u",
    ŵ: "w",
    ý: "y", ÿ: "y", ŷ: "y",
    ź: "z", ż: "z", ž: "z",
};

/** 去掉拉丁字母上的重音符号（é→e、è→e…） */
export function stripAccents(raw: unknown): string {
    if (typeof raw !== "string" || !raw) {
        return "";
    }
    let out = "";
    for (const ch of raw) {
        out += ACCENT_MAP[ch.toLowerCase()] ?? ch;
    }
    return out;
}

/** 是否包含拉丁字母（用于判断是否为外文名片段） */
export function hasLatin(raw: unknown): boolean {
    return typeof raw === "string" && LATIN_RE.test(raw);
}

/**
 * 从原名中拆出括号内的内容与括号外的内容。
 * 支持多组括号，结果按出现顺序排列。
 */
export function splitParenParts(raw: unknown): {
    inner: string[];
    outer: string;
} {
    if (typeof raw !== "string" || !raw) {
        return { inner: [], outer: "" };
    }
    const inner: string[] = [];
    let outer = raw;

    for (const [open, close] of PAREN_PAIRS) {
        // 反复剥离，直到没有该类型括号
        for (;;) {
            const start = outer.indexOf(open);
            if (start < 0) {
                break;
            }
            const end = outer.indexOf(close, start + 1);
            if (end < 0) {
                break;
            }
            inner.push(outer.slice(start + 1, end));
            outer = outer.slice(0, start) + outer.slice(end + 1);
        }
    }

    return {
        inner: inner.map((s) => s.trim()).filter(Boolean),
        outer: outer.trim(),
    };
}

/** 候选名排序偏好 */
export type QueryNamePreference = "raw" | "clean";

/**
 * 生成有序候选名列表（去重、去空）。
 *
 * 例：'伊莲（Hélène Rollès）'
 *   → ['伊莲（Hélène Rollès）', 'Hélène Rollès', '伊莲',
 *      'Helene Rolles']
 *
 * @param preference
 *   - "raw"（默认）：原名优先。适合可能收录「中文名（外文名）」写法的平台
 *     （实测 MusicBrainz、iTunes 都会收录这种写法）。
 *   - "clean"：拆分后的干净名优先。适合条目名不带括号的平台
 *     （百度百科的条目名永远是「周杰伦」而非「伊莲（...）」）。
 */
export function buildQueryNameCandidates(
    raw: unknown,
    preference: QueryNamePreference = "raw",
): string[] {
    if (typeof raw !== "string") {
        return [];
    }
    const original = raw.trim();
    if (!original) {
        return [];
    }

    const { inner, outer } = splitParenParts(original);
    const candidates: string[] = [];

    const push = (value: string) => {
        const v = value.trim();
        if (v && !candidates.includes(v)) {
            candidates.push(v);
        }
    };

    if (preference === "clean") {
        // 干净名优先：括号外（中文名）→ 括号内（正名/外文名）→ 原名兜底
        push(outer);
        inner.forEach(push);
        push(original);
    } else {
        // 原名优先：原名 → 括号内（正名 / 外文名）→ 括号外（中文名 / 译名）
        push(original);
        inner.forEach(push);
        push(outer);
    }
    // 4. 括号内外去重音后的拉丁名（「Hélène Rollès」→「Helene Rolles」）
    //    只对「纯拉丁片段」做去重音：像「伊莲（Helene Rolles）」这种中文+括号
    //    的混合形式没有检索价值，反而多一次无效请求。
    const isPureLatin = (v: string) => hasLatin(v) && !hasCJK(v);
    if (isPureLatin(original)) {
        push(stripAccents(original));
    }
    inner.forEach((v) => {
        if (isPureLatin(v)) {
            push(stripAccents(v));
        }
    });
    if (isPureLatin(outer)) {
        push(stripAccents(outer));
    }

    return candidates;
}
