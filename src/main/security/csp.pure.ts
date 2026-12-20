/**
 * 内容安全策略（CSP）
 *
 * ⚠️ 落点说明（2026-12-20 真机实测确定）：
 * **必须用 HTML meta 标签，不能用 HTTP 响应头。**
 * 原因：应用窗口加载的是 `file://` 本地页面，Chromium 的 webRequest API
 * （onHeadersReceived）**不处理 file:// 协议** —— 真机实测响应头里根本
 * 没有注入的 CSP（页面能正常加载，但策略零效果）。
 * meta 标签则实测生效（React 正常挂载，脚本成功加载）。
 *
 * meta CSP 的已知限制（接受）：优先级低于响应头 CSP、无法表达
 * `frame-ancestors`。后者由主进程侧另行保证（见 csp.ts）。
 *
 * 策略设计依据（每一项都对应仓库里的真实用法，不是拍脑袋）：
 * - `script-src 'self'`：webpack 产物，无内联脚本、无 eval、无 WASM；
 *   style-loader 4.0.0 已确认不使用 `new Function`，故不需要 'unsafe-eval'。
 * - `style-src 'self' 'unsafe-inline'`：① 28 个文件用 React `style={{}}`；
 *   ② 主题包用 `style.innerHTML = css` 注入（src/shared/themepack/preload.ts）。
 * - `img-src 'self' data: blob: https: http:`：封面图是跨域 URL（插件返回），
 *   data: 用于内置图片，blob: 用于本地文件封面。
 * - `media-src 'self' data: blob: https: http:`：音源跨域；blob: 用于
 *   audio-controller.ts 的本地文件转存。
 * - `connect-src 'self' https: http: ws: wss:`：渲染层有跨域 fetch/axios
 *   （音源探测、听歌识曲、LastFM、AB 导出）。
 * - `font-src 'self' data:`：字体资源。
 * - `frame-src 'self' data: blob: http: https:`：主题包支持 iframe 能力
 *   （src/types/common.d.ts 的 IThemePack.iframe），当前仓库主题包未使用，
 *   但保留能力，不能设 'none' 把它打死。
 *
 * 关键约束：`connect-src` / `img-src` / `media-src` 允许 http:/https: 是
 * 「插件生态能工作」的必要条件 —— 本应用的核心价值就是播放第三方音源，
 * 收紧到 'self' 等于把产品功能打死。真正的防护目标是**脚本注入**
 * （script-src 'self'），这已达成。
 */

/** 允许注入 CSP 的资源类型 */
export type CspResourceKind = "script" | "style" | "font" | "image" | "media";

/**
 * 判断某个 URL 是否是应用自己的本地页面（需要注入 CSP 的页面）。
 *
 * 只对本地应用页面加 CSP；外部请求（音源 API、封面 CDN 等）的响应头
 * 由对端服务器决定，我们不应改写 —— 改写既无效也会破坏跨域语义。
 */
export function shouldApplyCsp(url: string): boolean {
    if (typeof url !== "string" || url.length === 0) {
        return false;
    }
    // 应用页面都是 file:// 下的本地 html
    if (!url.startsWith("file://")) {
        return false;
    }
    // 只认 html 页面
    return /\.html(\?|#|$)/i.test(url);
}

/**
 * 生成 CSP meta 标签的完整 HTML 片段。
 *
 * 四个窗口的 HTML 模板都靠它保持一致 —— 策略文本只有这一个来源，
 * 校验脚本 `scripts/verify-csp-consistency.js` 会比对四处模板与本函数
 * 的输出是否一致，防止改策略时漏改某个窗口。
 */
export function buildCspMetaTag(): string {
    return (
        `<meta http-equiv="Content-Security-Policy" content="${buildCspHeaderValue()}">`
    );
}

/**
 * 生成 CSP 响应头值。
 *
 * @param kind 资源类型（主窗口 / 歌词窗口 / 迷你模式 / 可视化窗口）
 */
export function buildCspHeaderValue(kind: CspResourceKind = "script"): string {
    const directives: string[] = [];

    // baseline：除下面显式放开的外，一律只允许同源
    directives.push("default-src 'self'");

    // 脚本：只允许同源加载。应用没有任何内联脚本 / eval 需求，
    // 这是 CSP 最有价值的一条 —— 挡住注入型 XSS 的执行环节。
    directives.push("script-src 'self'");

    // 样式：需要 unsafe-inline（React style 属性 + 主题包 innerHTML 注入）
    directives.push("style-src 'self' 'unsafe-inline'");

    // 字体：内置字体走 asset/resource，data: 用于内联字体
    directives.push("font-src 'self' data:");

    // 图片：跨域封面是产品必需能力
    directives.push("img-src 'self' data: blob: https: http:");

    // 媒体：跨域音源 + 本地文件 blob:
    directives.push("media-src 'self' data: blob: https: http:");

    // 网络请求：音源探测 / 听歌识曲 / LastFM / AB 导出都要跨域
    directives.push("connect-src 'self' https: http: ws: wss:");

    // iframe：主题包能力（当前未使用，但不能打死）
    directives.push("frame-src 'self' data: blob: http: https:");

    // 禁止被嵌套进他人页面。
    // 注意：frame-ancestors 只在 **响应头** 里有效，meta 标签中会被浏览器忽略
    // （并产生一条控制台告警）。应用窗口是本地应用、没有嵌入场景，
    // 故这里不写 frame-ancestors —— 写了反而是"看起来有防护、实际无效"。
    // 真正防止嵌套的是 Electron 侧不提供 webview 嵌入本窗口的能力。

    // 刻意**不加** upgrade-insecure-requests：
    // 它会把页面里所有 http:// 资源强行升级为 https://，包括第三方插件
    // 自己写死的接口地址（实测 PlaylistOut 插件用的是
    // http://playlistout.lengxiqwq.com）。这类源站未必所有路径都支持 https，
    // 升级后可能直接「插件搜不到歌」—— 属于产品功能回归。
    // 明文 http 的风险由「只从插件仓库安装插件」来控制，
    // 不靠 CSP 改写用户插件的请求目标。

    // Web Worker：downloader / local-file-watcher 走本地 worker 脚本
    directives.push("worker-src 'self' blob:");

    // 禁止 manifest / 其他资源类型意外外联
    directives.push("object-src 'none'");

    void kind;

    return directives.join("; ");
}
