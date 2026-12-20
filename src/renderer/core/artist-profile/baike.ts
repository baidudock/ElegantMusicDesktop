/**
 * 百度百科客户端（装配层）。
 *
 * 为什么需要它：MusicBrainz / TheAudioDB 对中文歌手的传记覆盖很差
 * （实测 TheAudioDB 搜「周杰伦」0 条），而维基百科在部分网络环境不可达。
 * 百度百科移动端是少数可用的中文传记源，且内容已是简体。
 *
 * 端点选择（实测 2026-12-19）：
 * - baike.baidu.com/item  → 返回「百度安全验证」，需 JS 挑战，不可用
 * - 官方 openapi          → errno 6，接口已停用
 * - wapbaike.baidu.com    → 正常返回，且无安全验证 —— 唯一可用端点
 *
 * 页面结构注意：百度百科是 React 版，类名带构建 hash（如
 * index_summary__urC1H），改版即失效。因此定位摘要一律用
 * data-region="summary" 属性，不用类名。
 *
 * 许可：百度百科未提供明确的对外授权协议（非 CC BY-SA）。使用方必须
 * 展示来源与原文链接，且提供关闭开关。代码层面只取首段摘要，不批量抓取。
 */

import type { IEncyclopediaRaw } from "./profile-merge.pure.ts";

/** 移动端条目页基础地址 */
export const BAIKE_WAP_BASE = "https://wapbaike.baidu.com/item";

/** 桌面端条目页地址（用于生成原文链接，便于用户核对与合规回链） */
export const BAIKE_DESKTOP_BASE = "https://baike.baidu.com/item";

/**
 * 移动端 UA。
 * 实测桌面 UA 会触发「百度安全验证」，移动端 UA 可正常取到内容。
 */
export const BAIKE_MOBILE_UA =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) " +
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 " +
    "Mobile/15E148 Safari/604.1";

/**
 * 注入的 HTTP GET。
 *
 * 注意：这里刻意不用 axios。实测（2026-12-19）axios 的 Node http adapter
 * 请求百度百科会被 ECONNRESET（同环境下原生 fetch 正常返回 200）。
 * 档案层在渲染进程运行，Web 标准 fetch 在浏览器与 Electron 渲染层均原生可用，
 * 且不受该问题影响，因此统一用 fetch。
 */
export type BaikeGet = (
    url: string,
    headers: Record<string, string>,
) => Promise<string>;

/** 构造条目页 URL */
export function buildBaikeUrl(name: string): string {
    return `${BAIKE_WAP_BASE}/${encodeURIComponent(String(name ?? "").trim())}`;
}

/** 构造原文链接（桌面端，规范化展示用） */
export function buildBaikeLink(name: string): string {
    return `${BAIKE_DESKTOP_BASE}/${encodeURIComponent(String(name ?? "").trim())}`;
}

/** 去掉 HTML 标签并解码常见实体 */
export function stripHtml(html: string): string {
    return html
        .replace(/<script[\s\S]*?<\/script>/g, " ")
        .replace(/<style[\s\S]*?<\/style>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .trim();
}

/**
 * 清洗摘要正文。
 * - 去掉引用上标数字（百度百科的参考资料角标，如「淡江中学 1 。」）
 * - 去掉「讨论」段落标记
 * - 去掉中英文之间的多余空格（百科模板会插空格）
 * - 折叠空白
 */
export function cleanBaikeText(raw: string): string {
    if (!raw) {
        return "";
    }
    let text = raw;
    // 引用角标：百科的参考资料上标，形态是「词 12 。」或「词 12」
    // 必须连同前导空格一起删，否则会留下「毕业于 淡江中学 。」这种断句
    text = text.replace(/\s+\d{1,3}(?=\s*[。，、；：）)]|\s|$)/g, "");
    // 段落标记
    text = text.replace(/讨论/g, "");
    // 百科模板会在链接前后插空格（中文之间也有），一并去掉；
    // 中文与拉丁/数字之间的空格同样去掉，但保留纯英文单词间的空格。
    text = text.replace(/([\u4e00-\u9fff])[\s\u3000]+(?=[\u4e00-\u9fff])/g, "$1");
    text = text.replace(/([\u4e00-\u9fff])[\s\u3000]+([A-Za-z0-9])/g, "$1$2");
    text = text.replace(/([A-Za-z0-9])[\s\u3000]+([\u4e00-\u9fff])/g, "$1$2");
    // 标点前的空格（含全角空格 U+3000）
    text = text.replace(/[\s\u3000]+([，。、；：！？）】》])/g, "$1");
    // 成对符号内侧的空格：「《 Jay》」→「《Jay》」、「“ 杰威尔音乐有限公司 ”」→「“杰威尔音乐有限公司”」
    text = text.replace(/([《（【“‘])[\s\u3000]+/g, "$1");
    text = text.replace(/[\s\u3000]+([》）】”』])/g, "$1");
    // 折叠空白（含全角空格）
    text = text.replace(/[\s\u3000]+/g, " ").trim();
    return text;
}

/**
 * 从 HTML 中提取摘要正文。
 *
 * 定位策略（按可靠性排序）：
 * 1. data-region="summary" 属性 —— React 版稳定契约
 * 2. <meta name="description"> —— 兜底，只有首句
 *
 * @returns 纯文本摘要；页面无条目或无摘要时返回空串
 */
export function extractBaikeSummary(html: string): string {
    if (!html) {
        return "";
    }
    // 条目不存在：百度返回 error.html
    if (html.includes("error.html") || /<title>百度百科——全球领先的中文百科全书<\/title>/.test(html)) {
        return "";
    }

    let segment = "";
    const idx = html.indexOf("data-region=\"summary\"");
    if (idx >= 0) {
        // 从容器起点截取一段，够覆盖摘要段落即可（实测摘要约 500–900 字）
        segment = html.slice(idx, idx + 8000);
    } else {
        const meta = html.match(
            /<meta\s+name="description"\s+content="([^"]*)"/i,
        );
        if (meta?.[1]) {
            return cleanBaikeText(meta[1]);
        }
        return "";
    }

    const text = cleanBaikeText(stripHtml(segment));
    // 去掉属性残片（容器起点到首个 > 之间的内容会混进纯文本）
    return text.replace(/^[^]*?data-region="summary"\s*>\s*/, "");
}

/**
 * 按歌手名查询百度百科。
 * @param name 歌手名（建议先经 query-name.pure 拆成候选名）
 */
export async function lookupArtistByBaike(
    get: BaikeGet,
    name: string,
): Promise<IEncyclopediaRaw | null> {
    const key = String(name ?? "").trim();
    if (!key) {
        return null;
    }
    try {
        const html = await get(buildBaikeUrl(key), {
            "User-Agent": BAIKE_MOBILE_UA,
            Accept: "text/html,application/xhtml+xml",
        });
        const summary = extractBaikeSummary(html);
        if (!summary) {
            return null;
        }
        return {
            summary,
            title: key,
            link: buildBaikeLink(key),
        };
    } catch {
        return null;
    }
}
