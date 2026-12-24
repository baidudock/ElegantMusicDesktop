/**
 * 客户端 IP 相关请求头的提取与合并（纯逻辑，零依赖）。
 *
 * 背景：网页服务端部署在海外，酷狗等国内音源会按来源 IP 风控 ——
 * 容器自身出口 IP 拿到的是「status:1 但 lists:[]」的空结果，
 * 而带着真实访问者 IP 头（Cloudflare / Render 注入）时返回正常数据。
 *
 * 插件直连失败后改走服务端 /api/proxy 时，请求是从容器内发往 127.0.0.1 的，
 * 不带访问者的 IP 头，因此仍会被风控。需要在 /api/plugin/call 时捕获
 * 访问者 IP 头，再交给插件的代理兜底请求带上。
 */

/** 需要从入站请求透传给兜底代理的客户端 IP 头 */
export const CLIENT_IP_HEADERS = [
    "cf-connecting-ip",
    "true-client-ip",
    "x-forwarded-for",
    "cf-ipcountry",
] as const;

export type ClientIpHeaderName = (typeof CLIENT_IP_HEADERS)[number];

export function pickClientIpHeaders(
    headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
    const result: Record<string, string> = {};
    for (const key of CLIENT_IP_HEADERS) {
        const value = headers[key];
        if (typeof value === "string" && value.trim()) {
            result[key] = value.trim();
        } else if (Array.isArray(value) && value[0]?.trim()) {
            result[key] = value[0].trim();
        }
    }
    return result;
}

/**
 * 把客户端 IP 头并入插件兜底请求要发给 /api/proxy 的 headers。
 * 不覆盖插件自己指定的头（例如 user-agent / referer）。
 */
export function mergeClientIpHeaders(
    pluginHeaders: Record<string, string>,
    clientIpHeaders: Record<string, string>,
): Record<string, string> {
    return { ...clientIpHeaders, ...pluginHeaders };
}
