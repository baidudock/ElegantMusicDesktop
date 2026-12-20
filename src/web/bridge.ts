/**
 * Web 版的前端桥。
 *
 * 桌面版里，渲染进程能用的能力是 preload 用 `contextBridge.exposeInMainWorld`
 * 挂到 window 上的（`window["@shared/app-config"]` 之类）。
 * 浏览器里没有 preload，这一层改成**直接请求服务端 HTTP 接口**。
 *
 * 关键约束：**暴露的名字和形状必须与 preload 完全一致**。
 * `src/shared/*\/renderer.ts` 那层适配器是业务代码唯一的入口，
 * 它只认 `window["@shared/xxx"]` 的形状 —— 形状对了，那 12 个适配器一行都不用改。
 *
 * 这个模块必须在任何 `@shared/*\/renderer` 被 import 之前求值，
 * 所以 web 入口文件里它是第一个 import。
 */

import type { IAppConfig } from "@/types/app-config";
import { getJson, postJson } from "@/common/http-request";
import { ServiceName } from "@shared/service-manager/common";

import { messageBus } from "./message-bus";

/*#endregion*/

/*#region app-config --------------------------------------------*/

/**
 * 服务端返回的完整配置。
 * 桌面版是主进程推 patch，这里直接留一份快照给 i18n 之类的模块用。
 */
let configSnapshot: IAppConfig = {};

const configCallbacks = new Set<(patch: IAppConfig) => void>();

function notifyConfig(patch: IAppConfig) {
    configSnapshot = { ...configSnapshot, ...patch };
    for (const callback of configCallbacks) {
        callback(configSnapshot);
    }
}

const appConfigMod = {
    async syncConfig(): Promise<IAppConfig> {
        configSnapshot = await getJson<IAppConfig>("/api/config");
        return configSnapshot;
    },
    setConfig(config: IAppConfig) {
        // 桌面版这里是 fire-and-forget，改动由主进程推回来
        postJson<{ config: IAppConfig }>("/api/config", config)
            .then((result) => {
                notifyConfig(result?.config ?? config);
            })
            .catch((e) => console.error("[web] 保存配置失败", e));
    },
    onConfigUpdate(callback: (patch: IAppConfig) => void) {
        configCallbacks.add(callback);
    },
    reset() {
        postJson<{ config: IAppConfig }>("/api/config/reset")
            .then((result) => {
                notifyConfig(result?.config ?? {});
            })
            .catch((e) => console.error("[web] 重置配置失败", e));
    },
};

/*#endregion*/

/*#region i18n ----------------------------------------------------*/

function pickLanguage(available: string[]): string {
    const configured = configSnapshot?.["normal.language"];
    if (configured && available.includes(configured)) {
        return configured;
    }
    const browser = navigator.language;
    if (available.includes(browser)) {
        return browser;
    }
    const short = browser.split("-")[0];
    const matched = available.find((it) => it.startsWith(short));
    if (matched) {
        return matched;
    }
    return available.find((it) => it.includes("zh")) ?? available[0] ?? "zh-CN";
}

async function loadLangContent(lang: string): Promise<any> {
    // 语言包里有 $alias 的话指向另一份语言包，跟着跳一次
    const content = await getJson<any>(`/lang/${lang}.json`);
    if (content?.["$alias"]) {
        return getJson<any>(`/lang/${content["$alias"]}.json`);
    }
    return content;
}

const i18nMod = {
    async setupLang() {
        const { langs } = await getJson<{ langs: string[] }>(
            "/api/i18n/langs",
        );
        const available = langs?.length ? langs : ["zh-CN"];
        const lang = pickLanguage(available);
        const content = await loadLangContent(lang);
        return { allLangs: available, lang, content };
    },
    async changeLang(lang: string) {
        const content = await loadLangContent(lang);
        return { lang, content };
    },
};

/*#endregion*/

/*#region plugin-manager ------------------------------------------*/

let pluginUpdatedCallback:
    | ((plugins: IPlugin.IPluginDelegate[]) => void)
    | undefined;

let pluginSnapshot = "";

async function fetchPlugins(): Promise<IPlugin.IPluginDelegate[]> {
    const plugins = await getJson<IPlugin.IPluginDelegate[]>(
        "/api/plugins",
    );
    const snapshot = JSON.stringify(plugins);
    if (snapshot !== pluginSnapshot) {
        pluginSnapshot = snapshot;
        pluginUpdatedCallback?.(plugins);
    }
    return plugins;
}

const pluginManagerMod = {
    onPluginUpdated(
        callback: (plugins: IPlugin.IPluginDelegate[]) => void,
    ) {
        pluginUpdatedCallback = callback;
    },
    async callPluginMethod<T extends keyof IPlugin.IPluginInstanceMethods>(
        pluginDelegate: { platform?: string; hash?: string },
        method: T,
        ...args: Parameters<IPlugin.IPluginInstanceMethods[T]>
    ): Promise<ReturnType<IPlugin.IPluginInstanceMethods[T]>> {
        const { result } = await postJson<{
            result: ReturnType<IPlugin.IPluginInstanceMethods[T]>;
        }>("/api/plugin/call", {
            hash: pluginDelegate.hash,
            platform: pluginDelegate.platform,
            method,
            args,
        });
        return result;
    },
    async reloadPlugins() {
        // 与桌面端 preload 保持一致：返回插件列表本身，
        // 调用方需要权威计数（onPluginUpdated 的回调槽是单槽位，不可靠）
        return await fetchPlugins();
    },
    async uninstallPlugin(hash: string) {
        await postJson("/api/plugin/uninstall", { hash });
        await fetchPlugins();
    },
    async updateAllPlugins() {
        await postJson("/api/plugin/update-all");
        await fetchPlugins();
    },
    async installPluginFromRemote(url: string) {
        await postJson("/api/plugin/install-remote", { url });
        await fetchPlugins();
    },
    async installPluginFromLocal(url: string) {
        await postJson("/api/plugin/install-local", { url });
        await fetchPlugins();
    },
};

/*#endregion*/

/*#region service-manager -----------------------------------------*/

/**
 * 音源代理。
 *
 * 桌面版是 fork 出来的独立进程（127.0.0.1:52735），
 * Web 版把代理放在服务端本体（/api/proxy），这样**同源**：
 * 浏览器直接引用，hls.js 也不用另外配 CORS。
 */
const serviceManagerMod = {
    async setup() {
        // Web 版没有独立服务进程，代理地址是固定的
    },
    getServiceHost(serviceName: ServiceName) {
        if (serviceName === ServiceName.RequestForwarder) {
            return `${window.location.origin}/api/proxy`;
        }
        return null;
    },
};

/*#endregion*/

/*#region global-context -----------------------------------------*/

let globalContext: any = null;

const globalContextMod = {
    getGlobalContext() {
        if (!globalContext) {
            globalContext = {
                appVersion: "0.0.0",
                platform: "web",
                workersPath: {},
                appPath: {},
            };
        }
        return globalContext;
    },
};

/*#endregion*/

/*#region utils（桌面版是 preload 暴露的一堆本地能力）------------*/

const utilsMod = {
    fs: {
        /** 浏览器里没有磁盘，「写文件」= 触发一次下载 */
        writeFile: async (
            filePath: string,
            content: string,
        ): Promise<void> => {
            downloadFile(fileNameOf(filePath, "download.txt"), content ?? "");
        },
        /** 读回 showOpenDialog 选中的那个文件 */
        readFile: async (filePath: string): Promise<string> => {
            const name = fileNameOf(filePath, "");
            const file = pickedFiles.get(name);
            if (!file) {
                throw new Error(`文件未打开：${name}`);
            }
            return await file.text();
        },
        /** 读原始字节：浏览器里只能读回「打开对话框」选中的那个文件 */
        readFileBytes: async (filePath: string): Promise<Uint8Array> => {
            const name = fileNameOf(filePath, "");
            const file = pickedFiles.get(name);
            if (!file) {
                throw new Error(`文件未打开：${name}`);
            }
            return new Uint8Array(await file.arrayBuffer());
        },
        /** 写原始字节：浏览器里等价于触发一次下载 */
        writeFileBytes: async (
            filePath: string,
            bytes: Uint8Array,
        ): Promise<void> => {
            downloadBytes(fileNameOf(filePath, "download.bin"), bytes);
        },
        isFile: async (): Promise<boolean> => false,
        isFolder: async (): Promise<boolean> => false,
        rimraf: (async (): Promise<void> => undefined) as any,
        addFileScheme: (filePath: string): string => filePath,
    },
    app: {
        exitApp: (): void => undefined,
        getPath: async (): Promise<string> => "",
        checkUpdate: async (): Promise<any> => null as any,
        clearCache: (): void => undefined,
        getCacheSize: async (): Promise<number> => 0,
    },
    appWindow: {
        minMainWindow: (): void => undefined,
        showMainWindow: (): void => undefined,
        setLyricWindow: (): void => undefined,
        setMinimodeWindow: (): void => undefined,
        setVisualizationWindow: (): void => undefined,
        setLyricWindowLock: (): void => undefined,
        ignoreMouseEvent: (): void => undefined,
        toggleMainWindowVisible: (): void => undefined,
        toggleMainWindowMaximize: (): void => undefined,
    },
    shell: {
        openExternal: (url: string): void => {
            window.open(url, "_blank");
        },
        openPath: (): void => undefined,
        showItemInFolder: async (): Promise<boolean> => false,
    },
    dialog: {
        /**
         * 打开文件选择器。
         * 选中的 File 按文件名存起来，随后 `fs.readFile` 按名字取回。
         */
        showOpenDialog: async (
            options?: Electron.OpenDialogOptions,
        ): Promise<any> => {
            const filters = options?.filters ?? [];
            const accept = filters
                .flatMap((it) => it.extensions ?? [])
                .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`))
                .join(",");
            const files = await pickFiles(accept);
            if (!files.length) {
                return { canceled: true, filePaths: [] };
            }
            files.forEach((file) => {
                pickedFiles.set(file.name, file);
            });
            return {
                canceled: false,
                filePaths: files.map((it) => it.name),
            };
        },
        /**
         * 「另存为」。
         * 浏览器里问不出真正的保存路径，这里只把文件名定下来，
         * 真正的下载发生在随后的 `fs.writeFile`。
         */
        showSaveDialog: async (options?: any): Promise<any> => {
            const defaultPath = options?.defaultPath ?? "download.txt";
            return {
                canceled: false,
                filePath: fileNameOf(defaultPath, "download.txt"),
            };
        },
    },
    updater: {
        download: async (): Promise<{ filePath: string }> => {
            throw new Error("Web 版不支持自动更新");
        },
        cancelDownload: async (): Promise<void> => undefined,
        install: async (): Promise<{ ok: boolean; logPath: string }> => ({
            ok: false,
            logPath: "",
        }),
        getLastResult: async (): Promise<string | null> => null,
        onProgress: (): (() => void) => (): void => undefined,
        onStatus: (): (() => void) => (): void => undefined,
    },
};

/*#endregion*/

/*#region 浏览器里的文件读写 ---------------------------------------*/

/**
 * 桌面版用 Electron 的「保存/打开」对话框 + fs 落盘。
 * 浏览器里换成 Blob 下载 + `<input type="file">`，
 * **调用顺序保持不变**：
 *
 * - `showSaveDialog` 只负责问出文件名，真正落盘在随后的 `fs.writeFile`
 * - `showOpenDialog` 负责把文件读进来，随后 `fs.readFile` 按文件名取回内容
 *
 * 这样上层代码（歌单导入导出、歌词导出等）一行都不用改。
 */

/** showOpenDialog 选中的文件，按文件名索引 */
const pickedFiles = new Map<string, File>();

/** 触发一次浏览器下载 */
function downloadFile(fileName: string, content: string, mime = "text/plain") {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    // 立刻 revoke 会让部分浏览器来不及取数据，延后一拍
    setTimeout(() => {
        URL.revokeObjectURL(url);
    }, 1000);
}

/**
 * 触发一次浏览器下载（二进制内容）。
 *
 * 音频片段导出这类场景要传的是二进制字节，不是文本 —— 用 Blob 包一层即可，
 * 调用顺序与 downloadFile 完全一致。
 */
function downloadBytes(fileName: string, bytes: Uint8Array) {
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    setTimeout(() => {
        URL.revokeObjectURL(url);
    }, 1000);
}

/** 从 options.defaultPath 里取出文件名（可能带目录） */
function fileNameOf(path: string, fallback: string) {
    const base = String(path ?? "")
        .replace(/\\/g, "/")
        .split("/")
        .pop();
    return base || fallback;
}

/** 打开系统文件选择器 */
function pickFiles(accept: string): Promise<File[]> {
    return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        if (accept) {
            input.accept = accept;
        }
        input.style.display = "none";
        let settled = false;
        const finish = (files: File[]) => {
            if (settled) {
                return;
            }
            settled = true;
            input.remove();
            resolve(files);
        };
        input.addEventListener("change", () => {
            finish(Array.from(input.files ?? []));
        });
        // 用户取消时不会触发 change，靠窗口重新获得焦点来收尾
        window.addEventListener(
            "focus",
            () => {
                setTimeout(() => {
                    if (!input.files?.length) {
                        finish([]);
                    }
                }, 500);
            },
            { once: true },
        );
        document.body.appendChild(input);
        input.click();
    });
}

/*#endregion*/

/*#region message-bus ---------------------------------------------*/

/**
 * 浏览器里没有多窗口，命令只在页内流转，
 * 实现见 `src/web/message-bus.ts`。
 */

/*#endregion*/

/*#region theme-pack ------------------------------------------------*/

/**
 * 主题包在桌面版是磁盘上的目录（config.json + index.css）。
 * Web 版的主题包由服务端托管，前端只负责把 CSS 注进页面、
 * 以及按需挂 iframe。
 */
const themeNodeId = "themepack-node";

/** 主题包可以往这些容器里塞 iframe（与桌面版一致） */
const themeIframeSlots = [
    "app",
    "header",
    "body",
    "music-bar",
    "side-bar",
    "page",
] as const;

/** 当前挂着的 iframe，切换主题时先摘掉 */
const mountedIframes = new Map<string, HTMLIFrameElement>();

/** 主题包里的 `@/xxx` → 服务端的文件接口 */
function themeAliasUrl(hash: string, rawPath: string) {
    const name = rawPath.replace(/^@\//, "");
    return `/api/theme/iframe?hash=${encodeURIComponent(
        hash,
    )}&name=${encodeURIComponent(name)}`;
}

/** 把主题的 iframe 挂到对应容器上 */
function mountThemeIframes(themePack: ICommon.IThemePack) {
    // 先摘掉旧的
    mountedIframes.forEach((node) => node.remove());
    mountedIframes.clear();

    const hash = themePack.hash;
    if (!hash || !themePack.iframe) {
        return;
    }
    for (const slot of themeIframeSlots) {
        const source = themePack.iframe[slot];
        if (!source) {
            continue;
        }
        const container = document.querySelector(`.${slot}-container`);
        if (!container) {
            continue;
        }
        const iframe = document.createElement("iframe");
        iframe.scrolling = "no";
        iframe.setAttribute("frameborder", "0");
        iframe.src = source.startsWith("http")
            ? source
            : themeAliasUrl(hash, source);
        container.prepend(iframe);
        mountedIframes.set(slot, iframe);
    }
}

/** 摘掉所有 iframe */
function unmountThemeIframes() {
    mountedIframes.forEach((node) => node.remove());
    mountedIframes.clear();
}

const themePackMod = {
    async selectTheme(themePack: ICommon.IThemePack | null) {
        const themeNode = document.querySelector(`#${themeNodeId}`);
        if (!themePack) {
            if (themeNode) {
                themeNode.innerHTML = "";
            }
            unmountThemeIframes();
            await postJson("/api/theme/select", { hash: null }).catch(
                () => undefined,
            );
            return;
        }
        // 服务端记一份「当前选中的是哪个主题」
        await postJson("/api/theme/select", {
            hash: themePack.hash,
        }).catch(() => undefined);
        try {
            // CSS 是纯文本，不是 JSON
            const resp = await fetch(
                `/api/theme/css?hash=${encodeURIComponent(themePack.hash ?? "")}`,
            );
            const css = resp.ok ? await resp.text() : "";
            if (themeNode) {
                themeNode.innerHTML = css;
            }
            mountThemeIframes(themePack);
        } catch {
            if (themeNode) {
                themeNode.innerHTML = "";
            }
            unmountThemeIframes();
        }
    },
    async initCurrentTheme() {
        try {
            return await getJson<ICommon.IThemePack | null>("/api/theme/current");
        } catch {
            return null;
        }
    },
    async loadThemePacks() {
        try {
            return (
                (await getJson<ICommon.IThemePack[]>("/api/theme/list")) ?? []
            );
        } catch {
            return [];
        }
    },
    async installThemePack() {
        throw new Error("Web 版不支持安装本地主题包");
    },
    async uninstallThemePack(themePack: ICommon.IThemePack) {
        await postJson("/api/theme/uninstall", {
            hash: themePack.hash,
        });
    },
    async installRemoteThemePack(remoteUrl: string) {
        return await postJson<ICommon.IThemePack | null>(
            "/api/theme/install-remote",
            { url: remoteUrl },
        );
    },
    replaceAlias(rawText: string) {
        return rawText;
    },
};

/*#endregion*/

/*#region window.path 垫片 ----------------------------------------*/

/**
 * preload 把 Node 的 path 模块整个挂上来了，
 * 渲染进程里真正用到的只有 `extname`（判断音源格式）。
 * 这里补一个够用的实现，省得为一个函数引一整个 polyfill。
 */
function extname(filePath: string): string {
    const normalized = String(filePath ?? "").replace(/\\/g, "/");
    const base = normalized.slice(normalized.lastIndexOf("/") + 1);
    const dot = base.lastIndexOf(".");
    if (dot <= 0) {
        return "";
    }
    return base.slice(dot);
}

/*#endregion*/

/*#region 安装 ----------------------------------------------------*/

export function installWebBridge() {
    const w = window as any;
    w["@shared/app-config"] = appConfigMod;
    w["@shared/i18n"] = i18nMod;
    w["@shared/plugin-manager"] = pluginManagerMod;
    w["@shared/service-manager"] = serviceManagerMod;
    w["@shared/global-context"] = globalContextMod;
    w["@shared/utils"] = utilsMod;
    // 命令通道：浏览器里没有多窗口，命令只在页内流转
    w["@shared/message-bus/main"] = messageBus;
    // 全局快捷键：浏览器没有系统级快捷键，只有页内快捷键
    w["@shared/short-cut"] = {
        registerGlobalShortCut: (): void => undefined,
        unregisterGlobalShortCut: (): void => undefined,
    };
    // 主题包：CSS 由服务端托管，前端注入
    w["@shared/themepack"] = themePackMod;
    // 窗口拖动/缩放：浏览器里不需要
    w["@shared/window-drag"] = {
        dragWindow: (): void => undefined,
        moveWindow: (): void => undefined,
    };
    w["@shared/window-resize"] = {
        getWindowBounds: async (): Promise<any> => null,
        setWindowBounds: (): void => undefined,
    };

    // path：只补渲染进程真正用到的那部分
    w.path = {
        extname,
        basename: (p: string) => String(p ?? "").replace(/\\/g, "/").split("/").pop() ?? "",
        dirname: (p: string) => {
            const normalized = String(p ?? "").replace(/\\/g, "/");
            const index = normalized.lastIndexOf("/");
            return index <= 0 ? "/" : normalized.slice(0, index);
        },
        join: (...parts: string[]) =>
            parts
                .filter(Boolean)
                .join("/")
                .replace(/\/{2,}/g, "/"),
        sep: "/",
    };

    // 全局上下文：异步补上真实版本号
    getJson<any>("/api/global-context")
        .then((ctx) => {
            globalContext = ctx;
        })
        .catch(() => undefined);

    // 插件列表轮询：桌面版是主进程推事件，Web 版用轮询代替
    window.setInterval(() => {
        fetchPlugins().catch(() => undefined);
    }, 5000);
}

installWebBridge();
