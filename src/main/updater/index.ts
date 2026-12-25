import { app, ipcMain } from "electron";
import crypto from "crypto";
import fs from "fs/promises";
import originalFs from "fs";
import path from "path";
import os from "os";
import { spawn } from "child_process";
import { rimraf } from "rimraf";
import logger from "@shared/logger/main";
import AppConfig from "@shared/app-config/main";
import {
    appUpdateSources,
    githubReleaseApiBase,
    githubRequestHeaders,
} from "@/common/constant";
import { installScript } from "./install-script";
import { requestWithFallback } from "./network";
import {
    extractZip,
    isFile,
    locateAppRoot,
    removePortableDir,
} from "./extract";
import {
    IUpdateCandidate,
    IGithubRelease,
    normalizeVersion,
    releaseToCandidate,
    selectBestCandidate,
} from "./parse";
import {
    fallbackStagingRoot,
    InstallMode,
    isAutoInstallable,
    resolveInstallMode,
    resolveStagingRoot,
} from "./install-mode/pure";
import { fetchAssetDigest, hashFileSha256 } from "./verify";
import {
    describeMismatch,
    matchDigest,
    resolveVerifyMode,
    shortDigest,
} from "./verify/pure";
import { IWindowManager } from "@/types/main/window-manager";

/** 更新前需要备份的 userData 内容 */
const backupItems = [
    "config.json",
    "databases",
    "app-database",
    "musicfree-plugins",
    "musicfree-themepacks",
    "blob_storage",
    "appData",
];

/** portable 模式下 <exe 目录>/portable 存在 */
function isPortableMode() {
    try {
        const portablePath = path.resolve(app.getPath("exe"), "../portable");
        return originalFs.statSync(portablePath).isDirectory();
    } catch {
        return false;
    }
}

/**
 * 当前分发形态。
 * 便携版与安装版都能就地覆盖更新：便携版目录是用户自己写的，
 * 安装版默认在 Program Files，需要提权。
 */
function detectInstallMode(): InstallMode {
    return resolveInstallMode({
        packaged: app.isPackaged,
        platform: process.platform,
        portableDirExists: isPortableMode(),
    });
}

/**
 * 目录是否可写（不实际落盘，只查 ACL）。
 * 安装版装在 C:\Program Files 时，普通令牌不可写 —— 这时更新必须提权。
 */
async function isWritable(dir: string) {
    try {
        await fs.access(dir, fs.constants.W_OK);
        return true;
    } catch {
        return false;
    }
}

class Updater {
    private windowManager: IWindowManager;
    private downloadController: AbortController | null = null;
    private downloadedFilePath: string | null = null;
    /** 本次下载的资产地址，安装前复验时用来反查官方摘要 */
    private downloadedAssetUrl: string | null = null;
    /** 本次下载是否被用户主动取消 */
    private downloadCancelled = false;

    public setup(windowManager: IWindowManager) {
        this.windowManager = windowManager;

        ipcMain.handle("@shared/utils/check-update", () => this.checkUpdate());
        ipcMain.handle("@shared/updater/download", (_, payload) =>
            this.download(payload),
        );
        ipcMain.handle("@shared/updater/cancel-download", () =>
            this.cancelDownload(),
        );
        ipcMain.handle("@shared/updater/install", (_, payload) =>
            this.install(payload),
        );
        ipcMain.handle("@shared/updater/last-result", () =>
            this.readLastResult(),
        );
    }

    private sendProgress(progress: {
        percent: number;
        downloaded: number;
        total: number;
        speed: number;
    }) {
        this.windowManager.getAllWindows().forEach((window) => {
            window.webContents.send("@shared/updater/progress", progress);
        });
    }

    private sendStatus(status: string) {
        this.windowManager.getAllWindows().forEach((window) => {
            window.webContents.send("@shared/updater/status", status);
        });
    }

    private async fetchGithubReleases(): Promise<IGithubRelease[]> {
        const response = await requestWithFallback(
            (client) =>
                client.get(githubReleaseApiBase, {
                    headers: githubRequestHeaders,
                    // 直连 GitHub API 实测延迟在 0.6s ~ 14.8s 之间波动，
                    // 15s 的阈值几乎随时会被踩穿 —— 放宽到 30s，
                    // 免得慢网下把「慢」误判成「不通」
                    timeout: 30000,
                }),
            "获取 GitHub Release 列表",
        );
        return Array.isArray(response.data) ? response.data : [];
    }

    /**
     * 跨所有更新源收集候选，取 semver 最高的一个。
     * releases/latest 拿不到预发布版本，所以必须列全部 releases。
     */
    private async checkUpdate(): Promise<ICommon.IUpdateInfo> {
        const currentVersion = app.getVersion();
        const includePrerelease = !!AppConfig.getConfig(
            "normal.checkPrerelease",
        );
        const updateInfo: ICommon.IUpdateInfo = {
            version: currentVersion,
        };

        const candidates: IUpdateCandidate[] = [];

        for (const source of appUpdateSources) {
            try {
                const rawInfo = (
                    await requestWithFallback(
                        (client) => client.get(source),
                        `检查更新源 ${source}`,
                    )
                ).data;
                if (rawInfo?.version) {
                    candidates.push({
                        version: normalizeVersion(rawInfo.version),
                        changeLog: Array.isArray(rawInfo.changeLog)
                            ? rawInfo.changeLog
                            : [],
                        download: Array.isArray(rawInfo.download)
                            ? rawInfo.download
                            : [],
                    });
                }
            } catch (e) {
                // version.json 是冗余源，权威源是下面的 GitHub Releases API。
                // 这两个源在墙内网络里本来就不可达（ECONNRESET），
                // 记成 error 会让人误以为「更新检查整体失败」，
                // 而实际上更新检查此时完全正常。降级为 info。
                logger.logInfo(`检查更新源 ${source} 失败（已忽略，GitHub API 为主源）`, {
                    error: (e as Error)?.message,
                });
            }
        }

        try {
            const releases = await this.fetchGithubReleases();
            for (const release of releases) {
                if (release.draft) {
                    continue;
                }
                if (release.prerelease && !includePrerelease) {
                    continue;
                }
                const candidate = releaseToCandidate(release);
                if (candidate) {
                    candidates.push(candidate);
                }
            }
        } catch (e) {
            logger.logError("获取 GitHub Release 列表失败", e);
        }

        const best = selectBestCandidate(candidates, currentVersion);

        if (best) {
            const mode = detectInstallMode();
            // 安装版装在 Program Files 时要提权，界面上得先告诉用户
            const needsAdmin =
                mode === "installed" &&
                !(await isWritable(path.dirname(app.getPath("exe"))));
            // 完整性校验：发布页给了摘要才允许自动安装。
            // 没有摘要说明没法确认下载到的东西就是发版人发的东西，
            // 这种情况下宁可让用户去下载页手动更新，也不能跳过校验。
            const verifyMode = resolveVerifyMode(best.assetDigest);
            updateInfo.update = {
                ...best,
                installable:
                    isAutoInstallable(mode) &&
                    !!best.assetName &&
                    verifyMode === "enforce",
                needsAdmin,
                /** 没有可信摘要时，界面应改为引导用户手动下载 */
                verifiable: verifyMode === "enforce",
                digestShort: best.assetDigest
                    ? shortDigest(best.assetDigest)
                    : undefined,
            };
        }
        return updateInfo;
    }

    private async download(payload: {
        assetUrl: string;
        assetName: string;
    }) {
        const { assetUrl, assetName } = payload ?? ({} as any);
        if (!assetUrl || !assetName) {
            throw new Error("Invalid download payload");
        }

        const updatesDir = path.resolve(app.getPath("userData"), "updates");
        await fs.mkdir(updatesDir, { recursive: true });
        const filePath = path.resolve(updatesDir, assetName);
        this.downloadedFilePath = filePath;
        this.downloadedAssetUrl = assetUrl;

        this.downloadController = new AbortController();
        this.downloadCancelled = false;
        const controller = this.downloadController;
        const startedAt = Date.now();
        let downloaded = 0;
        let lastNotify = 0;

        this.sendStatus("downloading");
        try {
            // 期望摘要由主进程独立向 GitHub 查询，不采信渲染进程传进来的值。
            // 这样即使渲染进程被篡改，也拿不到「能通过校验的假摘要」。
            const expected = await fetchAssetDigest(assetUrl);
            if (!expected) {
                // 没有可信摘要就装不了 —— 宁可让用户手动更新。
                await this.discardDownloadedFile(filePath);
                throw new Error(
                    "发布页未提供可用的校验摘要（SHA256），已中止自动更新。请到发布页手动下载。",
                );
            }

            const response = await requestWithFallback(
                (client) =>
                    client.get(assetUrl, {
                        responseType: "stream",
                        signal: controller.signal,
                        timeout: 0,
                        headers: {
                            "user-agent": githubRequestHeaders["user-agent"],
                        },
                    }),
                "下载更新包",
                // 流式下载用串行回退：两条路同时开等于把带宽翻倍
                { mode: "serial" },
            );
            const total = Number(response.headers["content-length"]) || 0;
            const writer = originalFs.createWriteStream(filePath);
            // 下载过程中同步计算 SHA256，不额外读一遍磁盘
            const hash = crypto.createHash("sha256");

            response.data.on("data", (chunk: Buffer) => {
                downloaded += chunk.length;
                hash.update(chunk);
                const now = Date.now();
                if (now - lastNotify > 200) {
                    lastNotify = now;
                    const elapsed = (now - startedAt) / 1000;
                    this.sendProgress({
                        percent:
                            total > 0
                                ? Math.min(1, downloaded / total)
                                : 0,
                        downloaded,
                        total,
                        speed: elapsed > 0 ? downloaded / elapsed : 0,
                    });
                }
            });

            await new Promise<void>((resolve, reject) => {
                response.data.pipe(writer);
                writer.on("finish", resolve);
                writer.on("error", reject);
                response.data.on("error", reject);
                response.data.on("aborted", () =>
                    reject(new Error("Download aborted")),
                );
            });

            const actualHex = hash.digest("hex");
            if (!matchDigest(expected.hex, actualHex)) {
                // 文件留着也没用，且不能让用户误以为可以继续安装
                await this.discardDownloadedFile(filePath);
                logger.logError(
                    `更新包校验失败：期望 ${shortDigest(expected.hex)}，实际 ${shortDigest(actualHex)}`,
                    new Error("digest mismatch"),
                );
                throw new Error(
                    `更新包校验失败：${describeMismatch(expected.hex, actualHex)}。安装已中止，请重新下载。`,
                );
            }
            logger.logInfo(
                `更新包校验通过：sha256 ${shortDigest(actualHex)}`,
            );

            this.sendProgress({
                percent: 1,
                downloaded,
                total: total || downloaded,
                speed: 0,
            });
            this.sendStatus("ready");
            return { filePath };
        } catch (e) {
            // 用户主动取消不算失败，否则弹窗会误显示「更新失败」
            if (this.downloadCancelled) {
                throw e;
            }
            logger.logError("下载更新包失败", e);
            this.sendStatus("error");
            throw e;
        }
    }

    /** 丢弃校验失败的更新包，避免残留在磁盘上被误用 */
    private async discardDownloadedFile(filePath: string) {
        try {
            await fs.rm(filePath, { force: true });
        } catch (e) {
            logger.logError("删除未通过校验的更新包失败", e as Error);
        }
        if (this.downloadedFilePath === filePath) {
            this.downloadedFilePath = null;
            this.downloadedAssetUrl = null;
        }
    }

    /**
     * 安装前的兜底复验。
     *
     * 期望摘要重新从 GitHub 官方 API 取，而不是复用下载时那份 ——
     * 这样即使中途被改的是内存里的状态，也拦得住。
     */
    private async reverifyBeforeInstall(zipPath: string) {
        const assetUrl = this.downloadedAssetUrl;
        if (!assetUrl) {
            throw new Error("更新包来源信息缺失，无法校验，已中止安装。");
        }
        const expected = await fetchAssetDigest(assetUrl);
        if (!expected) {
            await this.discardDownloadedFile(zipPath);
            throw new Error(
                "无法获取发布页的校验摘要，已中止安装。请到发布页手动下载。",
            );
        }
        const actual = await hashFileSha256(zipPath);
        if (!matchDigest(expected.hex, actual)) {
            await this.discardDownloadedFile(zipPath);
            logger.logError(
                `安装前复验失败：期望 ${shortDigest(expected.hex)}，实际 ${shortDigest(actual)}`,
                new Error("digest mismatch before install"),
            );
            throw new Error(
                "更新包在下载后发生了变化，校验不通过，安装已中止。请重新下载。",
            );
        }
        logger.logInfo("安装前复验通过");
    }

    private async cancelDownload() {
        this.downloadCancelled = true;
        this.downloadController?.abort();
        this.downloadController = null;
        this.sendStatus("idle");
    }

    private async backupUserData(userDataDir: string, stamp: string) {
        const backupDir = path.resolve(userDataDir, "backups", stamp);
        await fs.mkdir(backupDir, { recursive: true });
        for (const item of backupItems) {
            const src = path.resolve(userDataDir, item);
            try {
                await fs.cp(src, path.resolve(backupDir, item), {
                    recursive: true,
                    force: true,
                    errorOnExist: false,
                });
            } catch (e) {
                logger.logError(`备份 ${item} 失败`, e);
            }
        }
        logger.logInfo(`用户数据已备份到 ${backupDir}`);
    }

    /**
     * 清理上次更新遗留的暂存目录。
     * helper 只删 extract 子目录，工作目录里还留着 install.ps1 自己。
     */
    private async cleanStaleWorkDirs() {
        const roots = [
            path.resolve(os.tmpdir()),
            path.resolve(
                process.env.ProgramData || "C:\\ProgramData",
                "MusicFree",
                "update",
            ),
        ];
        for (const root of roots) {
            let entries: string[] = [];
            try {
                entries = await fs.readdir(root);
            } catch {
                continue;
            }
            for (const name of entries) {
                if (!name.startsWith("musicfree-update-")) {
                    continue;
                }
                const dir = path.join(root, name);
                try {
                    await rimraf(dir);
                } catch (e) {
                    logger.logError(`清理暂存目录 ${dir} 失败`, e);
                }
            }
        }
    }

    private async install(payload: { version: string }) {
        const mode = detectInstallMode();
        if (!isAutoInstallable(mode)) {
            throw new Error("当前环境不支持自动安装");
        }
        const zipPath = this.downloadedFilePath;
        if (!zipPath || !(await isFile(zipPath))) {
            throw new Error("没有可安装的更新包");
        }

        // 兜底复验：下载完成到点安装之间，磁盘上的包可能被人换掉
        // （或被别的进程改动）。安装前再核对一次摘要，成本极低，
        // 但能把「下载时校验过」变成「即将装的东西确实是那个东西」。
        await this.reverifyBeforeInstall(zipPath);

        this.sendStatus("installing");

        const targetDir = path.dirname(app.getPath("exe"));
        const userDataDir = app.getPath("userData");
        const updatesDir = path.resolve(userDataDir, "updates");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");

        await this.backupUserData(userDataDir, stamp);
        await this.cleanStaleWorkDirs();

        // 安装版装在 Program Files 时，普通令牌写不进去，必须提权。
        // 提权后如果换成了另一个管理员账号，它读不到当前用户的临时目录，
        // 所以暂存目录改放 ProgramData（系统级公共目录，提权前后都能读）。
        const elevate = !(await isWritable(targetDir));
        const stagingBase = {
            programData: process.env.ProgramData || "C:\\ProgramData",
            tempDir: os.tmpdir(),
            stamp,
        };
        let workDir = resolveStagingRoot(stagingBase, elevate);
        if (elevate) {
            try {
                await fs.mkdir(workDir, { recursive: true });
            } catch (e) {
                logger.logError("ProgramData 暂存目录不可用，退回用户临时目录", e);
                workDir = fallbackStagingRoot(stagingBase);
            }
        }

        // 解压到暂存目录，不能放在目标目录里面，否则 robocopy 会递归拷贝自己
        const stagingRoot = path.join(workDir, "extract");
        await fs.mkdir(stagingRoot, { recursive: true });
        await extractZip(zipPath, stagingRoot);
        const appRoot = await locateAppRoot(stagingRoot);

        // 压缩包自带的空 portable 目录会把安装版切成便携模式，必须删掉。
        // 便携版不受影响：robocopy 用 /E 不删目标目录里多出来的东西，
        // 它自己的 portable/ 目录会原样留着。
        await removePortableDir(appRoot);

        await fs.mkdir(updatesDir, { recursive: true });
        const scriptPath = path.join(workDir, "install.ps1");
        const logPath = path.resolve(updatesDir, `install-${stamp}.log`);
        const resultPath = path.resolve(updatesDir, "last-install-result.txt");
        await fs.mkdir(workDir, { recursive: true });
        await fs.writeFile(scriptPath, installScript, "utf-8");

        const child = spawn(
            "powershell.exe",
            [
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                scriptPath,
                "-AppPid",
                String(process.pid),
                "-Target",
                targetDir,
                "-Staging",
                appRoot,
                "-Log",
                logPath,
                "-Result",
                resultPath,
                "-Elevate",
                elevate ? "1" : "0",
                "-Cleanup",
                workDir,
            ],
            { detached: true, stdio: "ignore" },
        );
        child.unref();
        logger.logInfo(
            `更新安装器已启动: ${payload?.version ?? "?"} -> ${targetDir}` +
                ` (形态=${mode}, 提权=${elevate})`,
        );

        // 退出以释放 exe / dll 的文件锁，helper 会等进程消失后再替换
        setTimeout(() => app.exit(0), 300);
        return { ok: true, logPath };
    }

    private async readLastResult() {
        const resultPath = path.resolve(
            app.getPath("userData"),
            "updates",
            "last-install-result.txt",
        );
        try {
            const content = (await fs.readFile(resultPath, "utf-8")).trim();
            await rimraf(resultPath);
            return content;
        } catch {
            return null;
        }
    }
}

export default new Updater();
