/**
 * 代理配置归一化（纯逻辑，零依赖）。
 *
 * 背景：智能模式的 VPN 只在 WinINET（系统代理）层面挂了代理，Chromium 默认跟随它。
 * 主进程的 axios 走 Node 网络栈，不受 WinINET 影响；但渲染进程用 `new Audio()`
 * 加载音源直链，走的是 Chromium 网络栈 —— 于是开 VPN 时「搜索/取链正常、播放失效」。
 *
 * 解决办法：让应用自己接管 Chromium 的代理设置：
 * - 「网络代理」关闭 → 强制 direct，忽略 WinINET 系统代理（即智能模式下绕过 VPN）；
 * - 「网络代理」开启 → 按用户填写的 host/port 走代理，与 axios 行为一致。
 *
 * 这里只做配置对象的纯计算，不碰 electron / axios，方便单测。
 */

/** Electron `session.setProxy` 的配置，只取需要的字段 */
export interface IChromiumProxyConfig {
    mode: "direct" | "fixed_servers" | "pac_script";
    proxyRules?: string;
    proxyBypassRules?: string;
    pacScript?: string;
}

/** 代理输入：与 AppConfig 的 network.proxy.* 一一对应 */
export interface IProxyInput {
    enabled: boolean;
    host?: string | null;
    port?: string | null;
    username?: string | null;
    password?: string | null;
}

/** 本机地址始终直连：避免代理软件自身、本地服务被打回代理造成回环 */
export const LOCAL_BYPASS_RULES = "<local>;localhost;127.*;10.*;172.16.*;192.168.*";

/**
 * 计算 Chromium 代理配置。
 *
 * 无效配置（关闭、或开启但 host 为空/非法 URL）一律返回 direct ——
 * 宁可直连，也不要让 Chromium 静默跟随一个用户已经关掉的系统代理。
 */
export function resolveChromiumProxy(input: IProxyInput): IChromiumProxyConfig {
    if (!input.enabled || !input.host) {
        return { mode: "direct" };
    }

    // 用户填写的 host 可能没有协议（如 "127.0.0.1"）。
    // new URL 对这种输入不会抛错，但会解析出奇怪的 protocol 与空 hostname，
    // 因此先按协议判断，必要时补 http:// 再解析。
    const looksAbsolute = /^https?:\/\//i.test(input.host);
    let url: URL;
    try {
        url = new URL(looksAbsolute ? input.host : `http://${input.host}`);
    } catch {
        return { mode: "direct" };
    }

    if (!url.hostname) {
        return { mode: "direct" };
    }

    if (input.port) {
        url.port = input.port;
    }
    if (input.username) {
        url.username = encodeURIComponent(input.username);
    }
    if (input.password) {
        url.password = encodeURIComponent(input.password);
    }

    return {
        mode: "fixed_servers",
        proxyRules: url.toString().replace(/\/$/, ""),
        proxyBypassRules: LOCAL_BYPASS_RULES,
    };
}

/**
 * 计算 axios 是否应强制不使用环境变量代理（HTTP_PROXY / HTTPS_PROXY）。
 *
 * 关闭时必须为 true：axios 在 Node 下会通过 proxy-from-env 读环境变量，
 * 若不显式关闭，即使 UI 显示「代理已关闭」仍可能走沙箱/系统注入的代理。
 * 开启时也为 true：此时代理由显式的 httpsAgent 指定，不能再叠加环境变量代理。
 */
export function shouldBypassEnvProxy(_input: IProxyInput): boolean {
    return true;
}

/* ------------------------------------------------------------------ *
 * 智能分流：域名白名单
 * ------------------------------------------------------------------ */

/**
 * 国内音乐域名后缀白名单。命中即直连（DIRECT），不走代理。
 *
 * 依据 2026-12-03 实测：Veee 智能模式未对音乐域名分流，全部送海外出口；
 * 而国内音乐 API 直连耗时 0.4–1.35 s，明显优于经代理。这些域名必须直连。
 *
 * 2026-12-23 补 `music.163.com`：网易云的搜索与歌词接口全在这个域
 * （`/api/search/get`、`/api/cloudsearch/pc`、`/api/song/lyric`），
 * 而音源直链在 `music.126.net`。白名单原先只有 `126.net` / `netease.com`，
 * 于是开智能分流后音源能播、检索却被送到海外出口，被网易按 IP 分级风控
 * 挡成 400 / code=-462 —— 表现即「搜索歌词里网易音乐总是空」。
 * 这里用 `music.163.com` 后缀而非 `163.com` 全域，避免把邮箱等非音乐域名一并直连。
 */
export const DOMESTIC_MUSIC_DOMAINS: ReadonlyArray<string> = [
    "qq.com",
    "gtimg.cn",
    "qmusic.qq.com",
    "qqmusic.qq.com",
    "kugou.com",
    "kugoucdn.com",
    "kuwo.cn",
    "126.net",
    "music.126.net",
    "music.163.com",
    "netease.com",
    "vkeys.cn",
    "injahow.cn",
    "bilibili.com",
    "bilivideo.com",
    "bilibiliapi.com",
];

/**
 * 判定 host 是否属于国内音乐域名（白名单）。
 *
 * 规则：完全相等，或以 `.` + 后缀结尾（避免 `notqq.com` 误命中 `qq.com`）。
 * host 参数应为纯主机名（不含端口、协议、路径）；传入含端口时会先剥掉。
 */
export function isDomesticMusicHost(host: string): boolean {
    if (!host) return false;
    const clean = host
        .trim()
        .toLowerCase()
        .replace(/^[a-z]+:\/\//, "")
        .replace(/\/.*$/, "")
        .replace(/:\d+$/, "");
    return DOMESTIC_MUSIC_DOMAINS.some(
        (suffix) => clean === suffix || clean.endsWith(`.${suffix}`),
    );
}

/** 从 URL 中安全提取主机名；非法 URL 返回空串 */
export function hostFromUrl(url: string): string {
    try {
        return new URL(url).hostname.toLowerCase();
    } catch {
        return "";
    }
}

/* ------------------------------------------------------------------ *
 * PAC 脚本：Chromium 按域名动态分流
 * ------------------------------------------------------------------ */

/**
 * 生成 Chromium PAC（Proxy Auto-Config）脚本。
 *
 * - 国内音乐白名单 → DIRECT
 * - 本机/内网地址 → DIRECT
 * - 其余域名 → proxyUrl（仅当代理可用时传入）；proxyUrl 为空则全部 DIRECT
 *
 * 用 JSON.stringify 注入字面量，避免域名或代理地址中的特殊字符破坏脚本语法。
 */
export function buildPacScript(proxyUrl: string | null): string {
    const domestic = JSON.stringify(DOMESTIC_MUSIC_DOMAINS);
    const proxy = proxyUrl ? JSON.stringify(proxyUrl) : "null";

    return `function FindProxyForURL(url, host) {
  var domestic = ${domestic};
  var proxy = ${proxy};
  var lower = (host || "").toLowerCase();
  if (isHostname(lower, "localhost") || shExpMatch(lower, "127.*") ||
      shExpMatch(lower, "10.*") || shExpMatch(lower, "172.16.*") ||
      shExpMatch(lower, "192.168.*") || isInNet(host, "10.0.0.0", "255.0.0.0") ||
      isInNet(host, "192.168.0.0", "255.255.0.0")) {
    return "DIRECT";
  }
  for (var i = 0; i < domestic.length; i++) {
    var suffix = domestic[i];
    if (lower === suffix || lower.slice(-(suffix.length + 1)) === "." + suffix) {
      return "DIRECT";
    }
  }
  if (proxy) {
    return "PROXY " + proxy;
  }
  return "DIRECT";
}`;
}

/** 智能分流配置输入 */
export interface ISmartProxyInput {
    /** 用户是否在应用内手动开启了代理（手动优先于自动发现） */
    manualEnabled: boolean;
    /** 应用内手动代理地址（host:port 或 URL） */
    manualHost?: string | null;
    manualPort?: string | null;
    manualUsername?: string | null;
    manualPassword?: string | null;
    /** 自动发现的代理地址（来自 discover.ts），格式 host:port 或 URL */
    discovered?: string | null;
    /** 是否启用智能分流（设置项 network.proxy.smartEnabled） */
    smartEnabled: boolean;
}

/** 智能分流解析结果 */
export interface ISmartProxyResult {
    /** 是否启用代理（false = 全直连） */
    enabled: boolean;
    /** PAC 脚本中的代理目标（host:port），null = 无代理 */
    proxyUrl: string | null;
    /** 代理来源，用于 UI 展示 */
    source: "manual" | "discovered" | "none";
    /** Chromium session.setProxy 配置 */
    chromium: IChromiumProxyConfig;
    /** 直连域名数量（UI 展示） */
    directDomainCount: number;
}

/**
 * 解析智能代理配置。
 *
 * 优先级：手动代理 > 自动发现 > 无代理。
 * 未启用智能分流时退化为原行为：手动代理全局走代理，无代理全直连。
 */
export function resolveSmartProxy(input: ISmartProxyInput): ISmartProxyResult {
    const manual = normalizeProxyAddress(
        input.manualHost,
        input.manualPort,
        input.manualUsername,
        input.manualPassword,
    );
    const discovered = normalizeProxyAddress(input.discovered);

    let proxyUrl: string | null = null;
    let source: ISmartProxyResult["source"] = "none";

    if (input.manualEnabled && manual) {
        proxyUrl = manual;
        source = "manual";
    } else if (input.smartEnabled && discovered) {
        proxyUrl = discovered;
        source = "discovered";
    }

    if (!input.smartEnabled) {
        // 关闭智能分流：原行为，能走代理就整体走代理
        return {
            enabled: !!proxyUrl,
            proxyUrl,
            source,
            chromium: proxyUrl
                ? { mode: "fixed_servers", proxyRules: proxyUrl, proxyBypassRules: LOCAL_BYPASS_RULES }
                : { mode: "direct" },
            directDomainCount: 0,
        };
    }

    return {
        enabled: !!proxyUrl,
        proxyUrl,
        source,
        chromium: { mode: "pac_script", pacScript: buildPacScript(proxyUrl) },
        directDomainCount: DOMESTIC_MUSIC_DOMAINS.length,
    };
}

/** 把 host/port/认证归一化为 PAC 可识别的 host:port；非法输入返回 null */
export function normalizeProxyAddress(
    host?: string | null,
    port?: string | null,
    username?: string | null,
    password?: string | null,
): string | null {
    if (!host) return null;
    const trimmed = host.trim();
    if (!trimmed) return null;

    const looksAbsolute = /^https?:\/\//i.test(trimmed);
    let url: URL;
    try {
        url = new URL(looksAbsolute ? trimmed : `http://${trimmed}`);
    } catch {
        return null;
    }
    if (!url.hostname) return null;

    if (port) url.port = port;
    if (username) url.username = encodeURIComponent(username);
    if (password) url.password = encodeURIComponent(password);

    // PAC 的 PROXY 只接受 host:port，不接受 http:// 前缀与尾部斜杠
    const auth = url.username
        ? `${url.username}${url.password ? ":" + url.password : ""}@`
        : "";
    const portPart = url.port || (url.protocol === "https:" ? "443" : "80");
    return `${auth}${url.hostname}:${portPart}`;
}
