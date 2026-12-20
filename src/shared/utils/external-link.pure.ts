/**
 * 外部链接安全判定（纯逻辑，零依赖）
 *
 * 背景：`shell.openExternal(url)` 直接把 URL 交给操作系统，
 * 而 URL 可能来自插件返回的数据（MV 链接、封面链接、作者主页等）。
 * 若不限制 scheme，插件可以塞进 `file://`、`javascript:`、`smb://`
 * 之类的 scheme，让操作系统执行本不该执行的动作。
 *
 * Electron 自身的 `shell.openExternal` 对 `javascript:` 之类会直接拒绝，
 * 但 `file://` / `smb://` / 任意自定义 scheme 是会照做的 —— 校验必须自己做。
 *
 * 本模块**不依赖任何运行时环境**（无 electron / 无 DOM / 无别名），
 * 便于单测直接覆盖判定分支。
 */

/** 允许通过 shell.openExternal 打开的 scheme */
const ALLOWED_EXTERNAL_SCHEMES = new Set([
    "http:",
    "https:",
    "mailto:",
]);

/**
 * 允许在本机回环地址上打开的 scheme（开发调试用）。
 * 与插件供应链的判定口径保持一致：仅限精确的本机回环，
 * 不能用「前缀碰瓷」绕过（见 plugin-manager/main/pure.ts 的 decideRemoteInstallUrl）。
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** 本机文件 scheme：允许在文件管理器里打开目录/文件，但不允许经 openExternal */
const FILE_SCHEME = "file:";

export type ExternalLinkDecision =
    | { ok: true; reason: "allowed" }
    | { ok: false; reason: "empty" }
    | { ok: false; reason: "not-absolute-url" }
    | { ok: false; reason: "scheme-not-allowed" }
    | { ok: false; reason: "malformed-url" };

/**
 * 判断一个 URL 是否允许交给 `shell.openExternal`。
 *
 * 规则（自严而不自宽）：
 * 1. 空值 → 拒绝
 * 2. 无法解析为绝对 URL → 拒绝（相对路径、`javascript:void(0)` 之类）
 * 3. scheme 不在白名单 → 拒绝
 *    - `file:` 单独处理：允许用户显式操作本地文件时用，
 *      但**不允许**经 openExternal 走这个 scheme（可被指向任意本地路径）
 * 4. http/https 且 host 为本机回环 → 放行（开发调试，与插件供应链口径一致）
 * 5. 其余按 scheme 白名单放行
 */
export function decideExternalLink(url: unknown): ExternalLinkDecision {
    if (typeof url !== "string") {
        return { ok: false, reason: "empty" };
    }
    const trimmed = url.trim();
    if (trimmed.length === 0) {
        return { ok: false, reason: "empty" };
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, reason: "not-absolute-url" };
    }

    const scheme = parsed.protocol.toLowerCase();

    if (scheme === FILE_SCHEME) {
        // 明确拒绝经 openExternal 打开 file://
        return { ok: false, reason: "scheme-not-allowed" };
    }

    if (!ALLOWED_EXTERNAL_SCHEMES.has(scheme)) {
        return { ok: false, reason: "scheme-not-allowed" };
    }

    if (
        (scheme === "http:" || scheme === "https:") &&
        LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    ) {
        // 本机回环：http/https 一律放行（含明文 http://127.0.0.1）
        return { ok: true, reason: "allowed" };
    }

    return { ok: true, reason: "allowed" };
}

/**
 * 判断一个路径是否允许交给 `shell.openPath`（在文件管理器里打开）。
 *
 * 与 openExternal 不同：openPath 只把路径交给操作系统文件管理器，
 * 不会「执行」什么，所以不按 scheme 限制；但仍要求是一个绝对路径，
 * 避免把空串或相对路径当成目录打开。
 */
export function decideOpenPath(path: unknown): { ok: boolean; reason: string } {
    if (typeof path !== "string") {
        return { ok: false, reason: "not-a-string" };
    }
    const trimmed = path.trim();
    if (trimmed.length === 0) {
        return { ok: false, reason: "empty" };
    }
    // 绝对路径判定：Windows 盘符（C:\ / C:/）或 UNC（\\server\share）或 POSIX 根（/）
    const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmed);
    const isUncAbsolute = /^\\\\[^\\/]+/.test(trimmed);
    const isPosixAbsolute = trimmed.startsWith("/");
    if (!isWindowsAbsolute && !isUncAbsolute && !isPosixAbsolute) {
        return { ok: false, reason: "not-absolute-path" };
    }
    return { ok: true, reason: "allowed" };
}
