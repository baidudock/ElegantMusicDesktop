/**
 * 插件子进程入口（D 阶段 M1）。
 *
 * 这个文件**跑在 `utilityProcess` 子进程里**，是插件代码的执行环境。
 *
 * 与主进程的区别（这就是隔离的全部意义）：
 *   - 没有 `electron` 模块 —— 拿不到 `ipcMain` / `BrowserWindow` / `app`；
 *   - 没有真实 `process.mainModule` —— 拿不到主进程的模块加载器；
 *   - `require` 只认白名单里的 Tier 0 包（网络与纯计算）；
 *   - 一切宿主能力（storage / env / fs / dialog）都经 RPC 走主进程，
 *     **由主进程侧判定授权**。
 *
 * 启动参数（主进程通过 `utilityProcess.fork` 的 `args` 传入）：
 *   `pluginHostEntry.js <pluginCodePath> <pluginHash>`
 *
 * 插件代码怎么传进来？**走文件，不走 argv**：
 *   argv 在 Windows 上有长度上限（约 32K），插件动辄上百 KB。
 *   主进程把插件代码写到临时文件，子进程读文件 —— 与现有「插件以 .js 文件
 *   存在于 userData 目录」的形态一致。
 */

import fs from "fs/promises";
import path from "path";

import CryptoJs from "crypto-js";
import dayjs from "dayjs";
import axios from "axios";
import bigInt from "big-integer";
import qs from "qs";
import he from "he";
import * as cheerio from "cheerio";
import * as webdav from "webdav";

import {
    checkArgsTransferable,
    checkReturnValueTransferable,
    validateFrame,
    type IRpcCallFrame,
    type IRpcFrame,
    type IRpcHostRequestFrame,
} from "./rpc-protocol.pure.ts";
import {
    DEFAULT_PLUGIN_PROCESS_LIMITS,
    resolveRequestTimeout,
} from "./process-limits.pure.ts";

/**
 * 子进程内的网络限额（2026-12-28）。
 *
 * 主进程的 legacy 分支设了 `axios.defaults.timeout = 15000`，子进程这边原本**没有** ——
 * 插件发起一个永不返回的请求时，子进程里的 promise 永远 pending，
 * 只能等主进程侧的 RPC 超时（30s）才收场。
 *
 * 这里统一设上默认超时，并且**不让插件取消它**：
 * 插件可以设更短（更严格），但设 0 / Infinity 一律按宿主上限算 ——
 * 取消超时等于给插件开了一条「无限挂起」的通道，那正是要堵的洞。
 */
const HOST_NETWORK_TIMEOUT_MS = DEFAULT_PLUGIN_PROCESS_LIMITS.networkTimeoutMs;
axios.defaults.timeout = HOST_NETWORK_TIMEOUT_MS;

/**
 * 封死「插件取消超时」的两条路。
 *
 * 只设 `axios.defaults.timeout` 不够 —— axios 的 config 合并顺序是
 * `defaults < instance.defaults < 请求级 config`，请求级 config 能盖掉一切。
 * 只加拦截器也不够 —— **`axios.create()` 派生的实例不继承拦截器**
 * （实测 `derived.interceptors.request.handlers.length === 0`），
 * 而插件自建实例是常见写法（实测「免费音乐聚合」就用了 `axios.create()`）。
 *
 * 所以主防线是包装 `Axios.prototype.request` ——
 * 所有实例（含派生）最终都走它，一次包装覆盖全部。
 * 拦截器作为补充，处理「插件改了 defaults.timeout」的路径。
 */
const originalRequest = axios.Axios.prototype.request;
axios.Axios.prototype.request = function patchedRequest(
    this: any,
    config?: any,
) {
    const cfg = config ?? {};
    // 请求级 config.timeout 优先判定：0 / Infinity / NaN 都视为「试图取消」
    if (cfg.timeout === 0 || !Number.isFinite(cfg.timeout)) {
        cfg.timeout = HOST_NETWORK_TIMEOUT_MS;
    } else {
        cfg.timeout = resolveRequestTimeout(
            cfg.timeout,
            HOST_NETWORK_TIMEOUT_MS,
        );
    }
    return originalRequest.call(this, cfg);
} as typeof axios.Axios.prototype.request;

// 补充防线：插件若在运行时改了 axios.defaults.timeout，拦截器再压一次
axios.interceptors.request.use((config) => {
    config.timeout = resolveRequestTimeout(
        config.timeout,
        HOST_NETWORK_TIMEOUT_MS,
    );
    return config;
});

/**
 * cookies 的子进程代理。
 *
 * 主进程侧的实现依赖 `electron.session`，子进程拿不到 electron ——
 * 所以这三个操作必须回主进程做（cookie 属于宿主状态，不是插件状态）。
 */
const cookiesProxy = {
    set: (url: string, cookie: Record<string, unknown>) =>
        requestHostCapability("cookies.set", [url, cookie]),
    get: (url: string) => requestHostCapability("cookies.get", [url]),
    flush: () => requestHostCapability("cookies.flush", []),
};

/**
 * Tier 0 白名单：纯计算与网络包，子进程内直接 require。
 *
 * 与主进程 legacy 分支的白名单保持一致（D 阶段方案 §3.3）——
 * 两处差别：
 *   - `musicfree/storage`：有状态对象，跨进程不能克隆 → 走 `host.storage` 代理；
 *   - `@react-native-cookies/cookies`：依赖 electron 的 session → 走 RPC 代理。
 */
const TIER0_PACKAGES: Record<string, any> = {
    cheerio,
    "crypto-js": CryptoJs,
    axios,
    dayjs,
    "big-integer": bigInt,
    qs,
    he,
    webdav,
    "@react-native-cookies/cookies": cookiesProxy,
};

/**
 * 子进程侧的 `require` 替身。
 *
 * 关键：**不在白名单里的一律返回 null**（与主进程 legacy 分支的行为一致），
 * 而不是抛错 —— 老插件普遍写 `try { require('fs') } catch {}`，
 * 抛错会改变它们的控制流。
 */
function safeRequire(packageName: string): any {
    const pkg = TIER0_PACKAGES[packageName];
    if (!pkg) {
        return null;
    }
    pkg.default = pkg;
    return pkg;
}

/** 子进程侧的 console：转发到主进程日志（不直接写 stdout，避免污染协议流） */
const pluginConsole = {
    log: (...args: unknown[]) => postLog("info", args),
    info: (...args: unknown[]) => postLog("info", args),
    warn: (...args: unknown[]) => postLog("warn", args),
    error: (...args: unknown[]) => postLog("error", args),
    debug: (...args: unknown[]) => postLog("info", args),
};

function postLog(level: "info" | "warn" | "error", args: unknown[]) {
    const message = args
        .map((a) => {
            if (typeof a === "string") return a;
            try {
                return JSON.stringify(a);
            } catch {
                return String(a);
            }
        })
        .join(" ");
    send({ type: "log", level, message });
}

/** 向主进程发消息 */
function send(frame: IRpcFrame) {
    const port = (process as any).parentPort;
    if (port) {
        port.postMessage(frame);
    }
}

/** 待处理的宿主能力请求 */
const pendingHostRequests = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: any) => void; timer: NodeJS.Timeout }
>();

let nextHostRequestId = 1;

/**
 * 向主进程请求宿主能力。
 *
 * 子进程侧**不做任何授权判定** —— 判定全在主进程。
 * 这正是隔离的核心：插件无法自己给自己放行。
 */
function requestHostCapability(
    capability: string,
    args: unknown[],
    timeoutMs = 15_000,
): Promise<any> {
    const id = nextHostRequestId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendingHostRequests.delete(id);
            reject(new Error(`宿主能力请求超时：${capability}`));
        }, timeoutMs);
        pendingHostRequests.set(id, { resolve, reject, timer });
        send({ type: "host-request", id, capability, args });
    });
}

/**
 * 子进程侧的 `host` 能力对象。
 *
 * 与主进程 legacy 分支注入的 `__musicfree_host` **同名同构** ——
 * 插件代码不需要知道自己跑在哪个分支里。
 */
const host = {
    /** Tier 1：插件私有存储（有状态对象，必须走代理） */
    storage: {
        getItem: (key: string) => requestHostCapability("storage.getItem", [key]),
        setItem: (key: string, value: unknown) =>
            requestHostCapability("storage.setItem", [key, value]),
        removeItem: (key: string) => requestHostCapability("storage.removeItem", [key]),
    },
    /** Tier 1：用户变量 */
    env: {
        getUserVariables: () => requestHostCapability("env.getUserVariables", []),
    },
    /** Tier 1：音源健康状态 */
    getSourceHealth: () => requestHostCapability("getSourceHealth", []),
    /** Tier 2：受限文件读取 */
    fs: {
        read: (filePath: string) => requestHostCapability("fs.read", [filePath]),
        write: (filePath: string, content: string) =>
            requestHostCapability("fs.write", [filePath, content]),
    },
    /** Tier 3：文件选择 */
    dialog: {
        showOpenDialog: (options?: unknown) =>
            requestHostCapability("dialog.showOpenDialog", [options ?? {}]),
    },
    /**
     * Tier 3：结果补救注册。
     *
     * **子进程内不可用** —— handler 是函数，跨进程传不过去。
     * 与其静默失效，不如明确报错：插件能知道这个能力在隔离环境下不存在。
     * 迁出主进程的前提之一就是把这个回调改写成「宿主可执行的声明」（M2）。
     */
    registerResultRescue: (registration: unknown) =>
        Promise.reject(
            new Error(
                "结果补救钩子无法在隔离的插件子进程中注册：" +
                    "回调函数不能跨进程传递。" +
                    "请改为声明式策略（由宿主执行），或等待该插件完成 M2 迁移。",
            ),
        ),
};

/** 插件实例 */
let pluginInstance: any = null;

/** 加载插件代码并求值 */
async function loadPlugin(codePath: string): Promise<{ platform?: string }> {
    const code = await fs.readFile(codePath, "utf-8");

    const env = {
        // 子进程内没有真实 process.env 的完整语义，但保留平台信息
        os: process.platform,
        appVersion: process.env.MUSICFREE_APP_VERSION ?? "",
        lang: process.env.MUSICFREE_LANG ?? "",
        getUserVariables: () => requestHostCapability("env.getUserVariables", []),
        getSourceHealth: () => requestHostCapability("getSourceHealth", []),
    };

    const fakeProcess = {
        platform: process.platform,
        version: process.env.MUSICFREE_APP_VERSION ?? "",
        env,
        // 子进程里**没有** mainModule —— 逃逸路径在这里就断了
    };

    const moduleShim: any = { exports: {}, loaded: false };

    const factory = new Function(`
        'use strict';
        return function(require, __musicfree_require, module, exports, console, env, process, __musicfree_host) {
            ${code}
        }
    `) as any;

    const result = factory()(
        safeRequire,
        safeRequire,
        moduleShim,
        moduleShim.exports,
        pluginConsole,
        env,
        fakeProcess,
        host,
    );

    let instance = result;
    if (moduleShim.exports?.default) {
        instance = moduleShim.exports.default;
    } else if (moduleShim.exports && Object.keys(moduleShim.exports).length) {
        instance = moduleShim.exports;
    }
    pluginInstance = instance;
    moduleShim.loaded = true;
    return { platform: instance?.platform };
}

/** 处理主进程发来的调用帧 */
async function handleCall(frame: IRpcCallFrame) {
    const { id, method, args } = frame;
    try {
        const fn = pluginInstance?.[method];
        if (typeof fn !== "function") {
            send({
                type: "error",
                id,
                message: `插件未实现方法 ${method}`,
                name: "MethodNotFound",
            });
            return;
        }
        const argCheck = checkArgsTransferable(args);
        if (!argCheck.ok) {
            send({
                type: "error",
                id,
                message: argCheck.reason,
                name: "ArgumentNotTransferable",
            });
            return;
        }
        const result = await fn.apply(pluginInstance, args);
        const retCheck = checkReturnValueTransferable(result);
        if (!retCheck.ok) {
            send({
                type: "error",
                id,
                message: retCheck.reason,
                name: "ResultNotTransferable",
            });
            return;
        }
        send({ type: "result", id, result });
    } catch (e: any) {
        send({
            type: "error",
            id,
            message: String(e?.message ?? e),
            name: e?.name,
            stack: e?.stack,
        });
    }
}

/** 主入口 */
async function main() {
    const codePath = process.argv[2];
    const pluginHash = process.argv[3] ?? "";

    const port = (process as any).parentPort;
    if (!port) {
        // 没有 parentPort 说明不是以 utilityProcess 方式启动 —— 直接退出，
        // 不要在没有隔离的环境里执行插件代码。
        process.exit(1);
    }

    port.on("message", (event: { data: unknown }) => {
        const parsed = validateFrame(event?.data);
        if (!parsed.ok || !parsed.frame) {
            postLog("warn", [`[plugin-host] 丢弃非法帧：${parsed.reason}`]);
            return;
        }
        const frame = parsed.frame;

        switch (frame.type) {
            case "call":
                void handleCall(frame);
                break;
            case "host-result": {
                const pending = pendingHostRequests.get(frame.id);
                if (!pending) {
                    return;
                }
                pendingHostRequests.delete(frame.id);
                clearTimeout(pending.timer);
                if (frame.ok) {
                    pending.resolve(frame.data);
                } else {
                    pending.reject(
                        new Error(frame.reason ?? "宿主能力调用失败"),
                    );
                }
                break;
            }
            default:
                break;
        }
    });

    try {
        const meta = await loadPlugin(codePath);
        // 把方法列表与元信息回传主进程 ——
        // 主进程的 `supportedMethod` 靠它（渲染层用它决定功能按钮显隐）。
        const methods: string[] = [];
        const metaOut: Record<string, unknown> = {};
        if (pluginInstance) {
            for (const key in pluginInstance) {
                const value = (pluginInstance as any)[key];
                if (typeof value === "function") {
                    methods.push(key);
                } else if (
                    typeof value === "string" ||
                    typeof value === "number" ||
                    typeof value === "boolean" ||
                    Array.isArray(value)
                ) {
                    metaOut[key] = value;
                }
            }
        }
        // 能力声明也要回传 —— 主进程侧靠它做授权判定（M0 的 CapabilityBroker）。
        // 声明是纯数据（数组 / 字符串），可跨进程克隆。
        const capabilities = (pluginInstance as any)?.capabilities;
        send({
            type: "ready",
            pluginHash,
            platform: meta.platform,
            methods,
            meta: metaOut,
            capabilities,
        });
    } catch (e: any) {
        postLog("error", [`[plugin-host] 插件加载失败：${e?.message ?? e}`]);
        send({
            type: "ready",
            pluginHash,
            platform: undefined,
        });
        process.exit(1);
    }
}

void main();

// 兜底：不让未捕获异常把整个子进程静默带走（主进程会看到 exit）
process.on("uncaughtException", (e: any) => {
    postLog("error", [`[plugin-host] 未捕获异常：${e?.message ?? e}`]);
});
process.on("unhandledRejection", (e: any) => {
    postLog("error", [`[plugin-host] 未处理的 Promise 拒绝：${e}`]);
});
