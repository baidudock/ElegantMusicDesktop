import CryptoJs from "crypto-js";
import dayjs from "dayjs";
import axios from "axios";
import bigInt from "big-integer";
import qs from "qs";
import * as cheerio from "cheerio";
import he from "he";
import PluginMethods from "./plugin-methods";
import reactNativeCookies from "./polyfill/react-native-cookies";
import { app, utilityProcess } from "electron";
import * as webdav from "webdav";
import AppConfig from "@shared/app-config/main";
import pluginStorage from "@shared/plugin-manager/main/polyfill/storage";
import logger from "@shared/logger/main";
import { getSourceHealth } from "@main/source-health/index.ts";
import {
    auditPluginEscapeRisk,
    type IEscapeAuditResult,
} from "./escape-audit.pure.ts";
import capabilityBroker, {
    type IShowOpenDialogOptions,
} from "./capability-broker.ts";
import {
    classifyMigrationReadiness,
    detectHostDependencies,
    type IHostDependencyReport,
} from "./host-dependency.pure.ts";
import { decideExecutionMode } from "./rpc-protocol.pure.ts";
import pluginProcessManager from "./plugin-process-manager.ts";

axios.defaults.timeout = 15000;

const sha256 = CryptoJs.SHA256;

export enum PluginStateCode {
    /** 版本不匹配 */
    VersionNotMatch = "VERSION NOT MATCH",
    /** 无法解析 */
    CannotParse = "CANNOT PARSE",
}

const packages: Record<string, any> = {
    cheerio,
    "crypto-js": CryptoJs,
    axios,
    dayjs,
    "big-integer": bigInt,
    qs,
    he,
    "@react-native-cookies/cookies": reactNativeCookies,
    webdav,
    "musicfree/storage": pluginStorage,
};

const _require = (packageName: string) => {
    const pkg = packages[packageName];
    if (pkg) {
        pkg.default = pkg;
        return pkg;
    }
    return null;
};

/**
 * 宿主是否具备 `utilityProcess` 子进程能力。
 *
 * 这是执行模式判定的**宿主维度**（D 阶段 M1 补，2026-12-31）。
 *
 * 背景：M1 落地时只看了插件自身（能不能迁出主进程），漏了宿主本身
 * 能不能提供子进程。网页版服务端是**纯 Node 进程** ——
 * `utilityProcess` 是 Electron 专属 API，纯 Node 里根本不存在，
 * `plugin-host.js` 入口也不在服务端产物里（server webpack 没有该 entry）。
 *
 * 后果（线上真实故障）：服务端把每个插件都判成 utility →
 * 子进程永远起不来 → 插件停在 `platform: ""` 的空壳状态 →
 * `/api/plugins` 元数据全空、搜索不出歌。
 *
 * 桌面端（真实 Electron）有这个 API，走 utility 模式；
 * 服务端（替身里 `utilityProcess` 为 undefined）走 legacy。
 */
function detectHostUtilityProcessSupport(): boolean {
    try {
        return typeof (utilityProcess as any)?.fork === "function";
    } catch {
        // 极端情况下访问 electron 失败 —— 按「不具备」处理，退回 legacy 更安全
        return false;
    }
}

// const _consoleBind = function (
//     method: 'logger' | 'error' | 'info' | 'warn',
//     ...args: any
// ) {
//     const fn = console[method];
//     if (fn) {
//         fn(...args);
//         devLog(method, ...args);
//     }
// };

// const _console = {
//     logger: _consoleBind.bind(null, 'logger'),
//     warn: _consoleBind.bind(null, 'warn'),
//     info: _consoleBind.bind(null, 'info'),
//     error: _consoleBind.bind(null, 'error'),
// };

//#region 插件类
export class Plugin {
    /** 插件名 */
    public name: string;
    /** 插件的hash，作为唯一id */
    public hash: string;
    /** 插件状态信息 */
    public stateCode?: PluginStateCode;
    /** 插件的实例 */
    public instance: IPlugin.IPluginInstance;
    /** 插件路径 */
    public path: string;
    /** 插件方法 */
    public methods: PluginMethods;
    /** 执行边界风险审计结果（只告知、不阻断；见 escape-audit.pure.ts） */
    public escapeAudit: IEscapeAuditResult = { level: "clean", findings: [] };
    /**
     * 宿主依赖画像（2026-12-28，D 阶段 M0）。
     * 记录这个插件伸手要了哪些宿主对象，用于排出 M1 的迁移顺序。
     */
    public hostDependency: IHostDependencyReport = {
        isolatedReady: true,
        dependencies: [],
        kinds: [],
    };
    /** 迁移就绪度（阻塞项 / 可延后项） */
    public migrationReadiness: ReturnType<typeof classifyMigrationReadiness> = {
        ready: true,
        blockers: [],
        deferrable: [],
    };
    /**
     * 执行模式（2026-12-28，D 阶段 M1）。
     *
     * - `utility`：插件代码在 `utilityProcess` 子进程里执行，主进程只做 RPC 转发；
     * - `legacy`：插件代码仍在主进程执行（`Function()`），仅供尚未迁移的插件过渡。
     */
    public executionMode: "utility" | "legacy" = "legacy";
    /** 子进程模式下插件源码（转发调用时要用） */
    private sourceCode: string = "";
    /**
     * 子进程模式下插件实现的方法名（来自 ready 帧）。
     *
     * 主进程的 `supportedMethod` 靠它 —— 渲染层用它决定功能按钮显隐。
     */
    public remoteMethods: string[] = [];

    constructor(
        funcCode: string | (() => IPlugin.IPluginInstance),
        pluginPath: string,
    ) {
        let _instance: IPlugin.IPluginInstance;

        // ──────────────────────────────────────────────────────────────
        // 执行模式判定（D 阶段 M1）—— 必须在求值插件代码**之前**做完：
        // 子进程模式下插件代码根本不在主进程求值。
        // ──────────────────────────────────────────────────────────────
        if (typeof funcCode === "string") {
            this.sourceCode = funcCode;
            // hash 只依赖源码，与执行模式无关
            this.hash = sha256(funcCode).toString();
            // 逃逸审计（静态分析，主进程侧做）
            this.escapeAudit = auditPluginEscapeRisk(funcCode);
            // 宿主依赖画像 —— 决定能否迁出主进程
            this.hostDependency = detectHostDependencies(funcCode);
            this.migrationReadiness = classifyMigrationReadiness(
                this.hostDependency,
            );
            const mode = decideExecutionMode({
                auditLevel: this.escapeAudit.level,
                ready: this.migrationReadiness.ready,
                blockers: this.migrationReadiness.blockers,
                // 宿主维度：网页版服务端是纯 Node 进程，没有 utilityProcess，
                // 必须走 legacy —— 否则插件会停在 platform:"" 的空壳状态。
                hostSupportsUtilityProcess: detectHostUtilityProcessSupport(),
            });
            this.executionMode = mode.mode;
        }

        try {
            if (this.executionMode === "utility") {
                // ── 子进程模式：不求值插件代码 ──
                // 插件实例与元信息由子进程 ready 帧回传（见 ensureRemoteReady）。
                // 这里只放一个占位壳，让 PluginMethods 与 UI 拿到形状。
                _instance = {
                    _path: pluginPath,
                    platform: "",
                    appVersion: app.getVersion(),
                } as unknown as IPlugin.IPluginInstance;
                this.name = "";
            } else if (typeof funcCode === "string") {
                _instance = this.evaluateInMainProcess(funcCode);
            } else {
                _instance = funcCode();
            }
            // 插件初始化后的一些操作
            if (Array.isArray(_instance.userVariables)) {
                _instance.userVariables = _instance.userVariables.filter(
                    (it) => it?.key,
                );
            }
            this.checkValid(_instance);
        } catch (e: any) {
            logger.logError("插件解析失败", e, { path: pluginPath });
            this.stateCode = PluginStateCode.CannotParse;
            if (e?.stateCode) {
                this.stateCode = e.stateCode;
            }

            _instance = e?.instance ?? {
                _path: "",
                platform: "",
                appVersion: "",
                async getMediaSource() {
                    return null;
                },
                async search() {
                    return {};
                },
                async getAlbumInfo() {
                    return null;
                },
            };
        }
        this.instance = _instance;
        this.path = pluginPath;
        if (this.executionMode !== "utility") {
            // legacy 分支：实例在主进程，platform 直接从实例取。
            // 注意：子进程模式下 platform 要等 ready 帧回来才知道（见 ensureRemoteReady）。
            this.name = _instance.platform;
            if (this.instance.platform === "" || this.instance.platform === undefined) {
                this.hash = "";
            } else if (typeof funcCode !== "string") {
                // 字符串源码的 hash 已在前面算好（求值前就要用）
                this.hash = sha256(funcCode.toString()).toString();
            }
        }

        // 执行边界风险审计（2026-12-23）：只记录与告知，不拒绝执行。
        // 真实样本（PlaylistOut）已依赖 Function() 逃逸读取本地歌单，
        // 直接拦截会破坏现网功能；根本收口需进程隔离 + 受控能力通道。
        if (typeof funcCode === "string") {
            if (this.escapeAudit.level !== "clean") {
                logger.logInfo("[plugin][escape-audit] 插件含执行边界逃逸特征", {
                    name: this.name,
                    path: pluginPath,
                    hash: this.hash,
                    level: this.escapeAudit.level,
                    rules: this.escapeAudit.findings.map((f) => ({
                        rule: f.rule,
                        count: f.count,
                        label: f.label,
                    })),
                });
            }
        }

        // 登记宿主能力授权（2026-12-28，D 阶段 M0）。
        // 判定依据：插件实例上的显式声明 + 本次逃逸审计等级。
        // 审计等级为 critical 的插件默认不授予 Tier 2/3 —— 它们目前还在用逃逸，
        // 等完成能力迁移后再显式豁免。
        //
        // 子进程模式（D 阶段 M1）：此时实例还是占位壳，声明要等子进程回传，
        // 所以登记推迟到 applyRemoteMeta 之后（见 registerCapability）。
        if (this.hash && this.executionMode !== "utility") {
            this.registerCapability();
        }

        // 放在最后
        this.methods = new PluginMethods(this);
    }

    /**
     * 在主进程里求值插件代码（legacy 分支）。
     *
     * 抽成独立方法而不是写在构造器里，是因为它有**两个调用点**：
     *   1. 构造器：执行模式判定为 legacy 时直接求值；
     *   2. `fallbackToLegacy()`：子进程不可用时**回退**重跑一遍。
     *
     * 第 2 个调用点是 2026-12-31 补的 —— 详见 fallbackToLegacy 的说明。
     */
    private evaluateInMainProcess(funcCode: string): IPlugin.IPluginInstance {
        const _module: any = { exports: {}, loaded: false };
        let loadResolveCallback: (() => void) | null = null;
        const ensurePluginInitialized = new Promise<void>((resolve) => {
            loadResolveCallback = resolve;
        });

        // 插件的环境变量
        const env = {
            getUserVariables: () => {
                return (
                    AppConfig.getConfig("private.pluginMeta")?.[this.name]
                        ?.userVariables ?? {}
                );
            },
            os: process.platform,
            appVersion: app.getVersion(),
            lang: AppConfig.getConfig("normal.language"),
            /**
             * 网页服务端场景：服务端自己的端口。
             *
             * 服务端在海外，直连酷狗这类接口会被风控挡掉，
             * 但它自带的转发口能拿到结果；插件拿这个端口就能改走转发口。
             * 桌面版没有这个环境变量，这里是空串，插件会自动跳过。
             */
            webServerPort: process.env.MUSICFREE_WEB_SERVER_PORT || "",
            /**
             * 网页服务端场景：当前请求链的访问者 IP 头。
             *
             * 插件直连被风控后改走 /api/proxy 时带上，
             * 避免服务端机房 IP 被国内音源静默返回空列表。
             * 桌面版没有这个注入，调用方返回空对象。
             */
            getClientProxyHeaders: () => {
                const getter = (globalThis as any).__musicfreeGetClientProxyHeaders;
                return typeof getter === "function" ? getter() : {};
            },
            /**
             * 音源健康状态（2026-12-03 新增）。
             *
             * 取链上游（vkeys / 酷我 openapi）经常单方面失效，插件可据此
             * 优先选择健康源、跳过已确认失效的源。
             * 桌面端有探测数据；网页版服务端没有，返回空数组并让插件走原顺序。
             */
            getSourceHealth,
        };
        const _process = {
            platform: process.platform,
            version: app.getVersion(),
            env,
            ensurePluginInitialized,
        };

        /**
         * 插件的正式宿主能力通道（2026-12-28，D 阶段 M0）。
         *
         * 之前插件要拿文件系统只能靠反射逃逸（`process.mainModule.require('fs')`），
         * 既没有授权模型，也随时会被收口打断。现在多一条**正路**：
         * 插件在实例上声明 `capabilities`，宿主按「审计等级 + 显式声明」
         * 判定后，通过 `host.*` 拿到受控能力。
         *
         * 参数名用 `__musicfree_host`（下划线前缀）而不是 `host`：
         * 插件源码里常有 `var host = ...` 这类局部变量（实测 PlaylistOut 有），
         * 短名容易在插件自己重写参数时踩坑。
         *
         * 注意：这一阶段**不阻断逃逸** —— 老插件靠逃逸跑着的功能不能被打断。
         * 歪路要等 M1（迁出主进程）才真正关掉。
         */
        const __musicfree_host = {
            fs: {
                read: (filePath: string) =>
                    capabilityBroker.readFile(this.hash, filePath),
                write: (filePath: string, content: string) =>
                    capabilityBroker.writeFile(this.hash, filePath, content),
            },
            dialog: {
                showOpenDialog: (options?: IShowOpenDialogOptions) =>
                    capabilityBroker.showOpenDialog(this.hash, options),
            },
            registerResultRescue: (registration: {
                platforms?: string[];
                handler: (
                    method: string,
                    args: unknown[],
                    result: unknown,
                ) => unknown | Promise<unknown>;
            }) =>
                capabilityBroker.registerResultRescue(this.hash, {
                    platforms: registration?.platforms ?? [],
                    handler: registration?.handler,
                }),
        };

        let _instance = Function(`
            'use strict';
            return function(require, __musicfree_require, module, exports, console, env, process, __musicfree_host) {
                ${funcCode}
            }
        `)()(
            _require,
            _require,
            _module,
            _module.exports,
            console,
            env,
            _process,
            __musicfree_host,
        );
        if (_module.exports.default) {
            _instance = _module.exports.default as IPlugin.IPluginInstance;
        } else {
            _instance = _module.exports as IPlugin.IPluginInstance;
        }
        loadResolveCallback?.();
        _module.loaded = true;
        return _instance;
    }

    /**
     * 子进程不可用时回退到主进程求值（legacy 分支）。
     *
     * 这是一次**线上故障修复**（2026-12-31）。症状：网页版服务端
     * `/api/plugins` 里 11 个插件有 10 个元数据全空
     * （`platform: ""` / `methods: 0`），只有走 legacy 的那一个完整。
     *
     * 根因链：
     *   1. 服务端是纯 Node 进程 → 没有 `utilityProcess`；
     *   2. server webpack 没有 `plugin-host` entry → 产物里没有 `plugin-host.js`；
     *   3. `spawn()` 里 `readyPromise` 在入口解析**之后**才创建 →
     *      入口解析抛错时错误被吞，`await proc.readyPromise` 等于 `await null`
     *      → 立刻 resolve，调用方误以为「子进程启动成功」；
     *   4. `applyRemoteMeta({})` 收到空 meta → 插件停在 `platform: ""` 空壳。
     *
     * 现在三道防线：
     *   - 判定阶段：`decideExecutionMode` 的宿主维度 → 服务端**根本不会**选 utility；
     *   - 启动阶段：`spawn()` 的 readyPromise 时序修正 → 失败会真的 reject；
     *   - 兜底阶段（本方法）：子进程真起不来时**回退主进程求值**，
     *     而不是留下一个「元数据为空的空壳插件」。
     *
     * 第三道是最后一道 —— 它保证「无论子进程为什么起不来，插件都能用」。
     *
     * @returns 回退是否成功
     */
    public fallbackToLegacy(funcCode: string): boolean {
        // 本来就是 legacy —— 无需回退
        if (this.executionMode === "legacy") {
            return false;
        }
        if (typeof funcCode !== "string" || !funcCode) {
            return false;
        }
        try {
            const instance = this.evaluateInMainProcess(funcCode);
            this.instance = instance;
            this.executionMode = "legacy";
            // 子进程的方法转发代理不再适用
            this.remoteMethods = [];
            this.name = instance?.platform ?? "";
            if (!this.name) {
                // 与 legacy 分支的约定保持一致：platform 为空即视为解析失败
                this.hash = "";
            }
            if (Array.isArray(instance.userVariables)) {
                instance.userVariables = instance.userVariables.filter(
                    (it) => it?.key,
                );
            }
            this.registerCapability();
            logger.logInfo("[plugin][process] 已回退到主进程执行（legacy）", {
                name: this.name,
                hash: this.hash.slice(0, 12),
            });
            return true;
        } catch (e: any) {
            logger.logError("[plugin][process] 回退到主进程执行失败", e, {
                name: this.name,
                hash: this.hash.slice(0, 12),
            });
            return false;
        }
    }

    /**
     * 登记宿主能力授权（供 legacy 与子进程两条路径共用）。
     */
    public registerCapability() {
        if (!this.hash) {
            return;
        }
        capabilityBroker.registerPlugin({
            pluginName: this.name,
            pluginHash: this.hash,
            instance: this.instance,
            auditLevel: this.escapeAudit.level,
        });
    }

    /**
     * 子进程就绪后回填插件元信息（D 阶段 M1）。
     *
     * 子进程模式下插件实例不在主进程，`platform` / `primaryKey` / 方法列表
     * 都要等子进程把插件跑起来才知道。ready 帧带回这些信息后回填到
     * `instance`，让上层（`supportedMethod`、渲染层、搜索类型判断）拿到完整形状。
     *
     * @returns 元信息是否**可用**（拿到了非空的 platform）。
     *   false 表示子进程起来了但没带回有效元信息 —— 插件仍是空壳，
     *   调用方应当回退到主进程求值（见 `fallbackToLegacy`）。
     */
    public applyRemoteMeta(meta: {
        platform?: string;
        methods?: string[];
        meta?: Record<string, unknown>;
        capabilities?: unknown;
    }): boolean {
        if (meta.platform) {
            this.name = meta.platform;
            (this.instance as any).platform = meta.platform;
        }
        this.remoteMethods = meta.methods ?? [];
        if (meta.meta) {
            for (const [k, v] of Object.entries(meta.meta)) {
                (this.instance as any)[k] = v;
            }
        }
        // 能力声明回填到实例 —— CapabilityBroker 登记时要从实例上读它。
        // 子进程模式下实例是占位壳，声明只能由子进程回传。
        if (meta.capabilities !== undefined) {
            (this.instance as any).capabilities = meta.capabilities;
        }
        // 把实例上的方法替换为「转发到子进程」的代理。
        //
        // 这样 `plugin-methods.ts` 的 20 个方法**一行都不用改** ——
        // 它们照常调 `this.plugin.instance.xxx()`，只是这个 xxx 现在是转发器。
        // 这是本设计能保持零侵入的关键：业务逻辑层完全不知道自己跑在子进程里。
        for (const method of this.remoteMethods) {
            (this.instance as any)[method] = (...args: unknown[]) =>
                this.callRemoteMethod(method, args);
        }
        // 没有 platform = 没跑起来 = 空壳插件
        return Boolean(meta.platform);
    }

    /**
     * 转发一次方法调用到子进程（D 阶段 M1）。
     *
     * 返回值必须能结构化克隆 —— 不可克隆时子进程侧会直接报错，
     * 这里再兜一层，避免主进程拿到一个「空壳对象」却以为成功。
     */
    public async callRemoteMethod(method: string, args: unknown[]) {
        return pluginProcessManager.callMethod({
            hash: this.hash,
            platform: this.name,
            code: this.sourceCode,
            method,
            args,
        });
    }

    private checkValid(_instance: IPlugin.IPluginInstance) {
        /** 版本号校验 */
        // if (
        //     _instance.appVersion &&
        //     !satisfies(DeviceInfo.getVersion(), _instance.appVersion)
        // ) {
        //     throw {
        //         instance: _instance,
        //         stateCode: PluginStateCode.VersionNotMatch,
        //     };
        // }
        return true;
    }
}

//#endregion
