import type fs from "fs/promises";
import type rimraf from "rimraf";

interface IMod {
    fs: {
        writeFile(...args: Parameters<typeof fs.writeFile>): ReturnType<typeof fs.writeFile>;
        readFile(...args: Parameters<typeof fs.readFile>): ReturnType<typeof fs.readFile>;
        /** 读原始字节（二进制场景，如导出音频片段） */
        readFileBytes(path: string): Promise<Uint8Array>;
        /** 写原始字节（二进制场景，如导出音频片段） */
        writeFileBytes(path: string, bytes: Uint8Array): Promise<void>;
        isFile: (path: string) => Promise<boolean>;
        isFolder: (path: string) => Promise<boolean>;
        rimraf: typeof rimraf.rimraf;
        addFileScheme: (filePath: string) => string;
    },
    /** 用 fpcalc 生成音频指纹（AcoustID 识别用）；工具缺失时返回 null */
    fingerprint: (filePath: string) => Promise<{ fingerprint: string; duration: number } | null>;
    /** 轻量 stat：返回 size 与 mtimeMs（身份缓存键用） */
    statFile: (filePath: string) => Promise<{ size: number; mtimeMs: number } | null>;
    app: {
        exitApp: () => void;
        getPath: (pathName: "home" | "appData" | "userData" | "sessionData" | "temp" | "exe" | "module" | "desktop" | "documents" | "downloads" | "music" | "pictures" | "videos" | "recent" | "logs" | "crashDumps") => Promise<string>;
        checkUpdate: () => Promise<ICommon.IUpdateInfo>;
        clearCache: () => void;
        getCacheSize: () => Promise<number>;
        getProxyStatus: () => Promise<{
            enabled: boolean;
            proxyUrl: string | null;
            source: "manual" | "discovered" | "none";
            mode: "direct" | "fixed_servers" | "pac_script";
            directDomainCount: number;
            discovery: { address: string | null; source: string; at: number } | null;
            sources: Array<{
                id: "vkeys" | "kuwo-openapi" | "meting";
                healthy: boolean;
                unhealthy: boolean;
                lastCheckAt: number;
                lastError?: string;
            }>;
        }>;
        /**
         * 自动发现本机代理并应用（用户开了代理软件时无需手填端口）。
         * 返回是否成功启用及实际使用的地址。
         */
        autoDetectProxy: () => Promise<{
            enabled: boolean;
            proxyUrl: string | null;
            source: "manual" | "discovered" | "none";
            mode: "direct" | "fixed_servers" | "pac_script";
        }>;
    }
    appWindow: {
        minMainWindow: (skipTaskBar?: boolean) => void;
        showMainWindow: () => void;
        setLyricWindow: (enabled: boolean) => void;
        setMinimodeWindow: (enabled: boolean) => void;
        setVisualizationWindow: (enabled: boolean) => void;
        setLyricWindowLock: (lockState: boolean) => void;
        ignoreMouseEvent: (ignore: boolean) => void;
        toggleMainWindowVisible: () => void;
        toggleMainWindowMaximize: () => void;
    },
    shell: {
        openExternal: (url: string) => void;
        openPath: (path: string) => void;
        showItemInFolder: (path: string) => Promise<boolean>;
    },
    dialog: {
        showOpenDialog(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue>;
        showSaveDialog(options: Electron.SaveDialogOptions): Promise<Electron.SaveDialogReturnValue>;
    }
    updater: {
        download: (assetUrl: string, assetName: string) => Promise<{ filePath: string }>;
        cancelDownload: () => Promise<void>;
        install: (version: string) => Promise<{ ok: boolean; logPath: string }>;
        getLastResult: () => Promise<string | null>;
        onProgress: (callback: (progress: ICommon.IUpdaterProgress) => void) => () => void;
        onStatus: (callback: (status: ICommon.IUpdaterStatus) => void) => () => void;
    }

}

const utils = window["@shared/utils" as any] as unknown as IMod;


export default utils;
export const { fs: fsUtil, fingerprint: fingerprintUtil, statFile: statFileUtil, app: appUtil, appWindow: appWindowUtil, shell: shellUtil, dialog: dialogUtil, updater: updaterUtil } = utils;
