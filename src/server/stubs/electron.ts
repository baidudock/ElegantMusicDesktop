/**
 * Electron 替身。
 *
 * 目的：让主进程那套 shared 模块（插件运行时、AppConfig、插件存储、cookie polyfill）
 * **一行不改**就能跑在纯 Node 服务里。Web 版服务端构建时把 `electron` 这个
 * import 别名指向本文件（见 config/webpack.server.config.ts）。
 *
 * 只实现被真正用到的 API，其余一律安全降级（no-op / 空实现）。
 */

import fs from "fs";
import Module from "module";
import os from "os";
import path from "path";

/** 服务端数据目录：配置、插件、插件存储都放这儿 */
export const dataDir = path.resolve(
    process.env.MUSICFREE_DATA_DIR || path.resolve(os.homedir(), ".musicfree-web"),
);

try {
    fs.mkdirSync(dataDir, { recursive: true });
} catch {
    // 目录建不出来时后面的写入会各自报错，不在这里中断
}

export const app = {
    isPackaged: false,
    name: "MusicFree",
    getVersion: () => process.env.MUSICFREE_APP_VERSION || __APP_VERSION__,
    getName: () => "MusicFree",
    getLocale: () => process.env.MUSICFREE_LOCALE || "zh-CN",
    getAppPath: () => dataDir,
    getPath: (name: string) => {
        switch (name) {
            case "home":
                return os.homedir();
            case "temp":
                return os.tmpdir();
            case "downloads":
                return path.resolve(dataDir, "downloads");
            case "userData":
            case "appData":
            default:
                return dataDir;
        }
    },
    on: () => app,
    once: () => app,
    whenReady: () => Promise.resolve(),
    quit: (): void => undefined,
    exit: (): void => undefined,
    requestSingleInstanceLock: () => true,
};

/**
 * IPC 在服务端没有窗口可传（事件对象、sender 都是空），
 * 但**必须保留真实的 handler 表**：
 *
 * 有些插件（比如「把你的歌单带走」）会在加载时劫持
 * `ipcMain._invokeHandlers` 里的
 * `@shared/plugin-manager/call-plugin-method`，
 * 在宿主取源失败时接管并兜底换源（它自己会跨平台严格匹配）。
 * 桌面版走 `ipcRenderer.invoke` → handler 表，这条链是通的；
 * 服务端要是绕过 handler 表直接调方法，插件的兜底就永远不触发。
 *
 * 所以这里的 ipcMain / ipcRenderer 要按 Electron 的真实语义实现。
 */
export const ipcMain = {
    /** Electron 内部用的 handler 表，插件会拿它来挂拦截 */
    _invokeHandlers: new Map<string, (...args: any[]) => any>(),
    handle(channel: string, listener: (...args: any[]) => any) {
        this._invokeHandlers.set(channel, listener);
    },
    handleOnce(channel: string, listener: (...args: any[]) => any) {
        const wrapper = (...args: any[]) => {
            this.removeHandler(channel);
            return listener(...args);
        };
        this._invokeHandlers.set(channel, wrapper);
    },
    on(_channel: string, _listener: (...args: any[]) => any) {
        return this;
    },
    once(_channel: string, _listener: (...args: any[]) => any) {
        return this;
    },
    removeHandler(channel: string) {
        this._invokeHandlers.delete(channel);
    },
    removeAllListeners(channel?: string) {
        if (channel) {
            this._invokeHandlers.delete(channel);
        } else {
            this._invokeHandlers.clear();
        }
    },
};

export const ipcRenderer = {
    async invoke(channel: string, ...args: any[]) {
        const handler = ipcMain._invokeHandlers.get(channel);
        if (!handler) {
            return undefined;
        }
        // Electron 的 invoke 会把事件对象作为第一个参数传给 handler
        return handler({ sender: null }, ...args);
    },
    send: (): void => undefined,
    on: (): void => undefined,
    removeHandler: (): void => undefined,
    removeAllListeners: (): void => undefined,
};

/*#region cookie jar -------------------------------*/

interface ICookie {
    name: string;
    value: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    expirationDate?: number;
}

/** host -> cookie 名 -> cookie */
const cookieStore = new Map<string, Map<string, ICookie>>();

function hostOf(url: string) {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

export const session = {
    defaultSession: {
        cookies: {
            async set(details: ICookie & { url?: string }) {
                const host = hostOf(details.url || details.domain || "");
                if (!host) {
                    return;
                }
                const bucket = cookieStore.get(host) ?? new Map<string, ICookie>();
                bucket.set(details.name, { ...details });
                cookieStore.set(host, bucket);
            },
            async get(details: { url?: string }) {
                const host = hostOf(details.url || "");
                const bucket = cookieStore.get(host);
                if (!bucket) {
                    return [];
                }
                return Array.from(bucket.values());
            },
            async remove(details: { url?: string; name?: string }) {
                const host = hostOf(details.url || "");
                cookieStore.get(host)?.delete(details.name || "");
            },
            async flushStore() {
                // 内存 jar 不落盘：服务端重启后插件需要重新登录，这是已知取舍
            },
        },
    },
};

/*#endregion*/

/** 主窗口之类的 Electron 窗口在服务端不存在，给个空壳避免 import 失败 */
export class BrowserWindow {
    webContents = {
        send: (): void => undefined,
        openDevTools: (): void => undefined,
    };
    isDestroyed = () => false;
    on = () => this;
    show = (): void => undefined;
    hide = (): void => undefined;
    close = (): void => undefined;
    /** 插件会枚举窗口来注入脚本，服务端没有窗口 */
    static getAllWindows(): BrowserWindow[] {
        return [];
    }
    static getFocusedWindow(): BrowserWindow | null {
        return null;
    }
}

export const dialog = {
    showOpenDialog: () => Promise.resolve({ canceled: true, filePaths: [] as string[] }),
    showSaveDialog: () => Promise.resolve({ canceled: true, filePath: undefined }),
    showMessageBox: () => Promise.resolve({ response: 0 }),
};

export const shell = {
    openExternal: () => Promise.resolve(),
    openPath: () => Promise.resolve(""),
};

export const globalShortcut = {
    register: () => true,
    unregister: (): void => undefined,
    unregisterAll: (): void => undefined,
    isRegistered: () => false,
};

/**
 * `utilityProcess` 是 Electron 专属 API —— 服务端是纯 Node 进程，没有它。
 *
 * 这里显式导出为 `undefined`，而不是「不导出」：
 *   - 不导出会让 webpack 在服务端构建时告警 "export 'utilityProcess' was not found"；
 *   - 显式导出 undefined 后，`typeof utilityProcess?.fork === "function"`
 *     判定为 false，插件管理器据此判定「宿主不具备子进程能力」→ 走 legacy 分支。
 *
 * 这正是 2026-12-31 修复的线上故障的判定依据：
 * 服务端此前把每个插件都判成 utility 模式，子进程永远起不来，
 * 插件停在 `platform: ""` 的空壳状态（`/api/plugins` 元数据全空）。
 */
export const utilityProcess: undefined = undefined;

export const Menu = {
    buildFromTemplate: (template: unknown) => template,
    setApplicationMenu: (): void => undefined,
};

export const Tray = class {
    setToolTip = (): void => undefined;
    setContextMenu = (): void => undefined;
    on = (): void => undefined;
    destroy = (): void => undefined;
};

const electronStub = {
    app,
    ipcMain,
    ipcRenderer,
    session,
    BrowserWindow,
    dialog,
    shell,
    globalShortcut,
    Menu,
    Tray,
};

export default electronStub;

/**
 * 让插件也能拿到「宿主通道」。
 *
 * 有些插件（如「把你的歌单带走」）会逃出 `new Function` 沙箱，
 * 用 `Module._load('electron')` 去拿真实的 electron 模块，
 * 借它的 `ipcMain._invokeHandlers` 挂一个拦截器 ——
 * 宿主取源失败时由插件接管，跨平台严格匹配后兜底换源。
 *
 * 桌面版靠真实 electron 拿到这条通道；服务端不是 Electron，
 * `require('electron')` 根本不存在，插件的兜底就永远装不上
 * （表现为「某些歌怎么都播不出来」）。
 *
 * 所以这里把 `Module._load('electron')` 换成本文件的替身 ——
 * 替身里的 ipcMain 有真实的 handler 表，和桌面版是同一套语义。
 */
const moduleAny = Module as any;
if (!moduleAny.__musicfreeElectronStubInstalled) {
    const originalLoad = moduleAny._load;
    moduleAny._load = function (request: string, ...rest: any[]) {
        if (request === "electron") {
            return electronStub;
        }
        return originalLoad.call(this, request, ...rest);
    };
    moduleAny.__musicfreeElectronStubInstalled = true;
}

/**
 * 插件判断「自己是不是跑在 Electron 宿主里」看的是 `process.versions.electron`。
 *
 * 服务端不是 Electron，这个字段不存在 → 插件直接判定「不是桌面宿主」，
 * 兜底通道（取源失败后跨平台换源）就永远不装 ——
 * 表现是「某些歌怎么都播不出来」。
 *
 * 服务端扮演的就是桌面宿主的角色（跑插件运行时、代理音源），
 * 所以这里补上这个标记，让插件按桌面版的方式工作。
 */
if (!process.versions.electron) {
    try {
        // 跟仓库的 Electron 版本对齐（package.json 的 devDependencies.electron）
        // process.versions 的属性在类型上是只读的，运行时其实是普通属性
        (process.versions as any).electron = "25.3.0";
    } catch {
        // 极端情况下写不进去就算了，不影响其它功能
    }
}
