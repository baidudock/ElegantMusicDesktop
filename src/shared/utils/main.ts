import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import { IWindowManager } from "@/types/main/window-manager";
import fs from "fs/promises";
import logger from "@shared/logger/main";
import {
    decideExternalLink,
    decideOpenPath,
} from "./external-link.pure";

class Utils {
    private windowManager: IWindowManager;

    public setup(windowManager: IWindowManager) {
        this.windowManager = windowManager;

        this.setupAppUtil();
        this.setupWindowUtil();
        this.setupShellUtil();
        this.setupDialogUtil();
    }


    private setupAppUtil() {
        ipcMain.on("@shared/utils/exit-app", () => {
            app.exit(0);
        });

        ipcMain.handle("@shared/utils/app-get-path", (_, pathName) => {
            return app.getPath(pathName);
        });

        ipcMain.on("@shared/utils/clear-cache", () => {
            const mainWindow = this.windowManager.mainWindow;
            if (mainWindow) {
                mainWindow.webContents.session.clearCache?.();
            }
        });

        ipcMain.handle("@shared/utils/get-cache-size", async () => {
            const mainWindow = this.windowManager.mainWindow;
            if (mainWindow) {
                return mainWindow.webContents.session.getCacheSize?.();
            }
            return NaN;
        });

        /**
         * 自动发现本机代理并应用。
         * 供渲染层在档案源请求失败时调用：用户开了代理软件时，
         * 无需手填端口即可让请求走代理。
         */
        ipcMain.handle("@shared/utils/auto-detect-proxy", async () => {
            const { autoDetectAndApplyProxy } = await import("@main/proxy-config/index.ts");
            const result = await autoDetectAndApplyProxy(true);
            return {
                enabled: result.enabled,
                proxyUrl: result.proxyUrl,
                source: result.source,
                mode: result.chromium.mode,
            };
        });

        ipcMain.handle("@shared/utils/get-proxy-status", async () => {
            const { getProxyStatus } = await import("@main/proxy-config/index.ts");
            const { getDiscoverySnapshot } = await import("@main/proxy-config/discover.ts");
            const { getSourceHealth } = await import("@main/source-health/index.ts");
            return {
                ...getProxyStatus(),
                discovery: getDiscoverySnapshot(),
                sources: getSourceHealth(),
            };
        });

        /**
         * 用 fpcalc 给本地音频生成 Chromaprint 指纹（供 AcoustID 识别）。
         * fpcalc 不是随包内置的：从 PATH 或环境变量 FPCALC_PATH 查找；
         * 找不到时返回 null，由渲染层降级为「未配置指纹工具」而不报错中断。
         */
        ipcMain.handle("@shared/utils/fingerprint", async (_, filePath: string) => {
            const binary = process.env.FPCALC_PATH || "fpcalc";
            try {
                const { stdout } = await execFileAsync(binary, ["-json", filePath], {
                    timeout: 20_000,
                    maxBuffer: 8 * 1024 * 1024,
                });
                const parsed = JSON.parse(stdout || "{}");
                const fingerprint = String(parsed?.fingerprint ?? "").trim();
                const duration = Number(parsed?.duration ?? 0);
                if (!fingerprint || !(duration > 0)) {
                    return null;
                }
                return { fingerprint, duration };
            } catch {
                return null;
            }
        });
    }

    private setupWindowUtil() {
        ipcMain.on("@shared/utils/min-main-window", (_, { skipTaskBar }) => {
            const mainWindow = this.windowManager.mainWindow;
            if (mainWindow) {
                if (skipTaskBar) {
                    mainWindow.hide();
                    mainWindow.setSkipTaskbar(true);
                } else {
                    mainWindow.minimize();
                }
            }
        });

        ipcMain.on("@shared/utils/show-main-window", () => {
            this.windowManager.showMainWindow();
        });

        ipcMain.on("@shared/utils/set-lyric-window", (_, enabled) => {
            if (enabled) {
                this.windowManager.showLyricWindow();
            } else {
                this.windowManager.closeLyricWindow();
            }
        });

        ipcMain.on("@shared/utils/set-minimode-window", (_, enabled) => {
            if (enabled) {
                this.windowManager.showMiniModeWindow();
            } else {
                this.windowManager.closeMiniModeWindow();
            }
        });

        ipcMain.on("@shared/utils/set-visualization-window", (_, enabled) => {
            if (enabled) {
                this.windowManager.showVisualizationWindow();
            } else {
                this.windowManager.closeVisualizationWindow();
            }
        });


        ipcMain.on("@shared/utils/ignore-mouse-event", (evt, ignore) => {
            const targetWindow = BrowserWindow.fromWebContents(evt.sender);
            if (!targetWindow) {
                return;
            }
            targetWindow.setIgnoreMouseEvents(ignore, {
                forward: true,
            });
        });

        ipcMain.on("@shared/utils/toggle-maximize-main-window", () => {
            const mainWindow = this.windowManager.mainWindow;

            if (mainWindow) {
                if (mainWindow.isMaximized()) {
                    mainWindow.unmaximize();
                } else {
                    mainWindow.maximize();
                }
            }
        });

        ipcMain.on("@shared/utils/toggle-main-window-visible", () => {
            const mainWindow = this.windowManager.mainWindow;

            if (mainWindow.isMinimized() || !mainWindow.isVisible()) {
                mainWindow.show();
            } else {
                mainWindow.hide();
                mainWindow.setSkipTaskbar(true);
            }
        });

    }

    private setupShellUtil() {
        ipcMain.on("@shared/utils/open-url", (_, url) => {
            // 外链 URL 可能来自插件返回的数据（MV 链接、作者主页等），
            // 不限制 scheme 的话，插件可以塞进 file:// / javascript: /
            // smb:// 之类让操作系统去「执行」的动作。
            // 判定逻辑在零依赖纯模块里，便于单测覆盖。
            const decision = decideExternalLink(url);
            if (!decision.ok) {
                logger.logInfo("[utils] 外部链接被拦截", {
                    reason: decision.reason,
                    url: typeof url === "string" ? url.slice(0, 200) : url,
                });
                return;
            }
            shell.openExternal(url);
        });

        ipcMain.on("@shared/utils/open-path", (_, path) => {
            // 来源是用户自己配置的音乐目录，理论上都是绝对路径；
            // 这里只做防御性校验，避免空串/相对路径被当成目录打开。
            const decision = decideOpenPath(path);
            if (!decision.ok) {
                logger.logInfo("[utils] 打开路径被拦截", {
                    reason: decision.reason,
                    path: typeof path === "string" ? path.slice(0, 200) : path,
                });
                return;
            }
            shell.openPath(path);
        });

        ipcMain.handle("@shared/utils/show-item-in-folder", async (_, path) => {
            try {
                await fs.stat(path);
                shell.showItemInFolder(path);
                return true;
            } catch {
                return false;
            }
        });

        /** 轻量 stat：只回 size 与 mtimeMs，供身份缓存键计算 */
        ipcMain.handle("@shared/utils/stat-file", async (_, path: string) => {
            try {
                const stat = await fs.stat(path);
                return { size: stat.size, mtimeMs: stat.mtimeMs };
            } catch {
                return null;
            }
        });
    }

    private setupDialogUtil() {
        ipcMain.handle("@shared/utils/show-open-dialog", async (_, options) => {
            const mainWindow = this.windowManager.mainWindow;
            if (!mainWindow) {
                throw new Error("Invalid Window");
            }
            return dialog.showOpenDialog(options);
        });

        ipcMain.handle("@shared/utils/show-save-dialog", async (_, options) => {
            const mainWindow = this.windowManager.mainWindow;
            if (!mainWindow) {
                throw new Error("Invalid Window");
            }
            return dialog.showSaveDialog(options);
        });
    }

}


export default new Utils();
