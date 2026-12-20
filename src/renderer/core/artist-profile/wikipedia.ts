/**
 * 维基百科客户端（装配层）。
 *
 * 维基的传记质量最好、覆盖最广（含简体条目），且匿名免费无限量。
 * 但部分网络环境到 Wikimedia 全域不可达（实测 zh / en / simple / api /
 * wikidata / wmflabs 全部超时），因此需要支持注入代理。
 *
 * 接口：MediaWiki API action=query&prop=extracts&exintro=1&explaintext=1
 *   - exintro=1 只要首段（导言），避免拉全文
 *   - explaintext=1 返回纯文本而非 HTML
 *
 * 许可：正文为 CC BY-SA 3.0，必须署名并给出原文链接。
 */

import type { IEncyclopediaRaw } from "./profile-merge.pure.ts";

/** 维基百科 API 基础地址（按语言分域） */
export const WIKIPEDIA_API_BASE = "https://zh.wikipedia.org/w/api.php";
export const WIKIPEDIA_EN_API_BASE = "https://en.wikipedia.org/w/api.php";

/** 维基要求的 User-Agent（官方要求含联系方式或项目地址） */
export const WIKIPEDIA_UA =
    "MusicFreeDesktop/1.0 (+https://github.com/baidudock/ElegantMusicFreeDesktop; artist-profile)";

/**
 * 注入的 HTTP GET。
 * 与百度百科一致，统一用标准 fetch（axios 的 Node adapter 对部分站点会 ECONNRESET）。
 */
export type WikiGet = (
    url: string,
    headers: Record<string, string>,
) => Promise<unknown>;

/** 构造摘要查询 URL */
export function buildExtractUrl(
    title: string,
    lang: "zh" | "en" = "zh",
): string {
    const base =
        lang === "en" ? WIKIPEDIA_EN_API_BASE : WIKIPEDIA_API_BASE;
    const params = [
        "action=query",
        "format=json",
        "prop=extracts",
        "exintro=1",
        "explaintext=1",
        "redirects=1",
        `titles=${encodeURIComponent(String(title ?? "").trim())}`,
    ];
    return `${base}?${params.join("&")}`;
}

/** 构造原文链接 */
export function buildWikiLink(title: string, lang: "zh" | "en" = "zh"): string {
    const host = lang === "en" ? "en.wikipedia.org" : "zh.wikipedia.org";
    return `https://${host}/wiki/${encodeURIComponent(
        String(title ?? "").trim().replace(/ /g, "_"),
    )}`;
}

/**
 * 按标题查询维基摘要。
 * @param title 条目标题（不区分大小写，服务端会重定向）
 * @param lang 语言版本
 */
export async function lookupWikiSummary(
    get: WikiGet,
    title: string,
    lang: "zh" | "en" = "zh",
): Promise<IEncyclopediaRaw | null> {
    const key = String(title ?? "").trim();
    if (!key) {
        return null;
    }
    try {
        const data = (await get(buildExtractUrl(key, lang), {
            "User-Agent": WIKIPEDIA_UA,
            Accept: "application/json",
        })) as {
            query?: {
                pages?: Record<string, { title?: string; extract?: string }>;
            };
        };
        const pages = data?.query?.pages ?? {};
        const first = Object.values(pages)[0];
        const extract = String(first?.extract ?? "").trim();
        if (!extract) {
            return null;
        }
        return {
            summary: extract,
            title: first?.title || key,
            link: buildWikiLink(first?.title || key, lang),
        };
    } catch {
        return null;
    }
}
