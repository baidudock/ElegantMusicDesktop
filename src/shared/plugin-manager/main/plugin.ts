import CryptoJs from "crypto-js";
import dayjs from "dayjs";
import axios from "axios";
import bigInt from "big-integer";
import qs from "qs";
import * as cheerio from "cheerio";
import he from "he";
import PluginMethods from "./plugin-methods";
import reactNativeCookies from "./polyfill/react-native-cookies";
import { app } from "electron";
import * as webdav from "webdav";
import AppConfig from "@shared/app-config/main";
import pluginStorage from "@shared/plugin-manager/main/polyfill/storage";
import logger from "@shared/logger/main";
import { getSourceHealth } from "@main/source-health/index.ts";
import {
    auditPluginEscapeRisk,
    type IEscapeAuditResult,
} from "./escape-audit.pure.ts";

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

    constructor(
        funcCode: string | (() => IPlugin.IPluginInstance),
        pluginPath: string,
    ) {
        let _instance: IPlugin.IPluginInstance;
        const _module: any = { exports: {}, loaded: false };
        let loadResolveCallback: () => void = null;
        const ensurePluginInitialized = new Promise<void>((resolve) => {
            loadResolveCallback = resolve;
        });
        try {
            if (typeof funcCode === "string") {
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
                     * 插件直连被风控后改走 /api/proxy 时带上，
                     * 避免服务端机房 IP 被国内音源静默返回空列表。
                     * 桌面版没有这个注入，调用方返回空对象。
                     */
                    getClientProxyHeaders: () => {
                        const getter = (globalThis as any)
                            .__musicfreeGetClientProxyHeaders;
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

                 
                _instance = Function(`
                    'use strict';
                    return function(require, __musicfree_require, module, exports, console, env, process) {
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
                );
                if (_module.exports.default) {
                    _instance = _module.exports.default as IPlugin.IPluginInstance;
                } else {
                    _instance = _module.exports as IPlugin.IPluginInstance;
                }
                loadResolveCallback?.();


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
        this.name = _instance.platform;
        if (this.instance.platform === "" || this.instance.platform === undefined) {
            this.hash = "";
        } else {
            if (typeof funcCode === "string") {
                this.hash = sha256(funcCode).toString();
            } else {
                this.hash = sha256(funcCode.toString()).toString();
            }
        }
        _module.loaded = true;

        // 执行边界风险审计（2026-12-23）：只记录与告知，不拒绝执行。
        // 真实样本（PlaylistOut）已依赖 Function() 逃逸读取本地歌单，
        // 直接拦截会破坏现网功能；根本收口需进程隔离 + 受控能力通道。
        if (typeof funcCode === "string") {
            this.escapeAudit = auditPluginEscapeRisk(funcCode);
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

        // 放在最后
        this.methods = new PluginMethods(this);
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
