/**
 * 智能代理编排（主进程）。
 *
 * 把 pure.ts 的分流判定与 discover.ts 的代理发现，应用到两条网络栈：
 *   1. 主进程 axios（插件 API 请求）—— 请求拦截器按域名决定直连/代理；
 *   2. 渲染进程 Chromium（new Audio() 音源直链）—— session.setProxy 用 PAC 脚本。
 *
 * 设计要点：
 * - 拦截器只注册一次，配置变化时更新模块级状态，避免重复注册导致请求被多次改写。
 * - 任何配置异常都降级为全直连，不让播放器因代理配置错误而失效。
 */
import axios, { type InternalAxiosRequestConfig } from "axios";
import { session } from "electron";
import logger from "@shared/logger/main";
import { discoverLocalProxy } from "./discover.ts";
import {
    hostFromUrl,
    isDomesticMusicHost,
    normalizeProxyAddress,
    resolveSmartProxy,
    type ISmartProxyInput,
    type ISmartProxyResult,
} from "./pure.ts";

/** 当前生效的分流结果（供 UI / 日志读取） */
let currentResult: ISmartProxyResult = {
    enabled: false,
    proxyUrl: null,
    source: "none",
    chromium: { mode: "direct" },
    directDomainCount: 0,
};

/** 当前代理地址（host:port），供 axios 拦截器使用 */
let currentProxyUrl: string | null = null;
/** 当前是否启用智能分流 */
let currentSmartEnabled = false;
/** 拦截器是否已注册 */
let interceptorInstalled = false;

/** 获取最近一次分流结果快照 */
export function getProxyStatus() {
    return { ...currentResult };
}

/**
 * 注册 axios 请求拦截器（只调用一次）。
 *
 * 国内音乐域名 → 直连（proxy:false、清空 agent）；
 * 其余域名 → 有代理则走代理，无代理则直连。
 * 注意：config.proxy 显式设置会覆盖 axios.defaults.proxy 与环境变量代理。
 */
function installAxiosInterceptor() {
    if (interceptorInstalled) return;
    interceptorInstalled = true;

    axios.interceptors.request.use((config: InternalAxiosRequestConfig) => {
        const host = hostFromUrl(config.url || config.baseURL || "");
        const domestic = isDomesticMusicHost(host);

        if (domestic || !currentProxyUrl) {
            config.proxy = false;
            (config as unknown as Record<string, unknown>).httpAgent = undefined;
            (config as unknown as Record<string, unknown>).httpsAgent = undefined;
        } else if (currentSmartEnabled) {
            const [hostname, port] = currentProxyUrl.split(":");
            config.proxy = {
                host: hostname,
                port: Number(port) || 80,
                protocol: "http",
            };
            (config as unknown as Record<string, unknown>).httpAgent = undefined;
            (config as unknown as Record<string, unknown>).httpsAgent = undefined;
        } else {
            config.proxy = false;
        }
        return config;
    });
}

/**
 * 应用智能代理配置。
 *
 * @param input 配置输入（手动代理 + 智能开关）
 * @returns 生效的分流结果
 */
export async function applySmartProxy(input: ISmartProxyInput): Promise<ISmartProxyResult> {
    const discovered = await discoverLocalProxy();
    const result = resolveSmartProxy({
        ...input,
        discovered: discovered.address,
    });

    currentResult = result;
    currentProxyUrl = result.proxyUrl;
    currentSmartEnabled = input.smartEnabled;

    // axios：拦截器统一处理请求级分流；清掉旧的全局 agent，避免叠加
    installAxiosInterceptor();
    axios.defaults.httpAgent = undefined;
    axios.defaults.httpsAgent = undefined;
    axios.defaults.proxy = false;

    // Chromium：PAC 脚本按域名动态分流
    try {
        await session.defaultSession.setProxy(result.chromium);
        logger.logInfo("[proxy] 智能分流已生效", {
            mode: result.chromium.mode,
            proxy: result.proxyUrl,
            source: result.source,
            discovery: discovered.source,
            directDomains: result.directDomainCount,
        });
    } catch (e) {
        logger.logError("[proxy] Chromium 代理设置失败，回退直连", e as Error);
        await session.defaultSession
            .setProxy({ mode: "direct" })
            .catch(() => undefined);
        currentResult = { ...result, chromium: { mode: "direct" } };
    }

    return currentResult;
}

/**
 * 自动发现本机代理并立即应用（供渲染层在请求失败时调用）。
 *
 * 场景：档案源（维基百科等）在当前网络不可达，而用户已开启代理软件
 * （Veee / Clash 等）。此时无需用户手填端口 —— 直接发现并下发到
 * Chromium session，之后渲染层的 fetch 会自动走代理。
 *
 * 与用户手动配置的代理互不冲突：手动优先，发现仅在手动未配置时生效。
 *
 * @param force 是否忽略发现缓存强制重新探测
 * @returns 发现与应用结果；未发现代理时 enabled 为 false
 */
export async function autoDetectAndApplyProxy(force = false): Promise<ISmartProxyResult> {
    const discovered = await discoverLocalProxy(force);
    if (!discovered.address) {
        logger.logInfo("[proxy] 自动检测未发现本机代理", {
            source: discovered.source,
        });
        return { ...currentResult };
    }

    // 手动代理优先：用户已填了就别用发现的地址覆盖
    if (currentResult.source === "manual" && currentResult.enabled) {
        logger.logInfo("[proxy] 已配置手动代理，跳过自动检测应用");
        return { ...currentResult };
    }

    const result = await applySmartProxy({
        manualEnabled: false,
        discovered: discovered.address,
        smartEnabled: true,
    });

    logger.logInfo("[proxy] 自动检测已应用本机代理", {
        proxy: result.proxyUrl,
        source: discovered.source,
    });
    return result;
}

/** 手动代理地址归一化（供 UI 展示与配置校验） */
export { normalizeProxyAddress };
