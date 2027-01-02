import { app, ipcMain } from "electron";
import fs from "fs/promises";
import path from "path";
import crypto from "crypto";
import * as chokidar from "chokidar";
import { Plugin } from "./plugin";
import { rimraf } from "rimraf";
import _axios from "axios";
import https from "https";
import voidCallback from "@/common/void-callback";
import { localPluginHash, localPluginName } from "@/common/constant";
import localPlugin from "./internal-plugins/local-plugin";
import { addRandomHash } from "@/common/normalize-util";
import { IWindowManager } from "@/types/main/window-manager";
import AppConfig from "@shared/app-config/main";
import { nanoid } from "nanoid";
import logger from "@shared/logger/main";
import {
    classifyPluginSource,
    decideInstallAcceptance,
    decideRemoteInstallUrl,
    extractManifestPluginUrls,
    findPluginByHashOrPlatform,
    isInstalledVersionNewer,
    isPluginScriptFile,
    resolveReusableHash,
    shouldIncludePlugin,
} from "./pure";
import type { IEscapeAuditResult } from "./escape-audit.pure.ts";
import capabilityBroker from "./capability-broker.ts";
import pluginProcessManager from "./plugin-process-manager.ts";
import resourceMonitor from "./resource-monitor.ts";

const axios = _axios.create({
    httpsAgent: new https.Agent({
        // 证书校验收紧（2026-12-17 供应链加固）：原来是 false，
        // 意味着自签证书的中间人可以直接替换"HTTPS"下载下来的插件代码。
        // 现有插件源（playlistout.lengxiqwq.com 等）证书均校验通过，无影响。
        rejectUnauthorized: true,
    }),
    // 此前没有超时 —— 插件下载挂死会让安装弹窗一直转圈
    timeout: 30_000,
    // 上限 10MB：插件本质是一个 JS 文件，正常几十 KB～几百 KB，
    // 防止被诱导安装时下载超大响应拖垮主进程内存
    maxContentLength: 10 * 1024 * 1024,
});

interface ICallPluginMethodParams<
    T extends keyof IPlugin.IPluginInstanceMethods,
> {
    hash: string;
    platform: string;
    method: T;
    args: Parameters<IPlugin.IPluginInstanceMethods[T]>;
}


class PluginManager {
    private clonedPlugins: IPlugin.IPluginDelegate[] = [];

    /** 最近一次安装的执行边界审计结果（供 UI 在安装成功后告知风险） */
    public lastInstallAudit: IEscapeAuditResult | null = null;

    private inited = false;

    private pluginWatcher: chokidar.FSWatcher | null = null;

    private reloadTimer: NodeJS.Timeout | null = null;

    private _plugins: Plugin[] = [];
    public get plugins() {
        return this._plugins;
    }

    /**
     * 给渲染进程用的插件视图（只有平台、hash、路径和各个方法名）。
     * Web 版服务端没有窗口可推送，这个视图由 HTTP 接口直接返回。
     */
    public get delegates() {
        return this.clonedPlugins;
    }

    public set plugins(newPlugins: Plugin[]) {
        this._plugins = newPlugins;
        this.clonedPlugins = newPlugins.map((p) => {
            const sPlugin: IPlugin.IPluginDelegate = {} as any;
            sPlugin.supportedMethod = [];
            for (const k in p.instance) {
                // @ts-ignore
                if (typeof p.instance[k] === "function") {
                    sPlugin.supportedMethod.push(k);
                } else {
                    // @ts-ignore
                    sPlugin[k] = p.instance[k];
                }
            }
            // 子进程模式（D 阶段 M1）：插件实例不在主进程，方法列表由子进程回传。
            // 渲染层靠 supportedMethod 决定功能按钮显隐，这里必须补上。
            if (p.executionMode === "utility" && p.remoteMethods.length) {
                sPlugin.supportedMethod = [...p.remoteMethods];
            }
            sPlugin.hash = p.hash;
            sPlugin.path = p.path;
            // 执行模式暴露给 UI / 验收脚本
            (sPlugin as any).executionMode = p.executionMode;
            (sPlugin as any).migrationReady = p.migrationReadiness.ready;
            return JSON.parse(JSON.stringify(sPlugin));
        });
    }

    private windowManager: IWindowManager;

    // 插件存储路径
    private _pluginBasePath: string;

    private get pluginBasePath() {
        if (this._pluginBasePath) {
            return this._pluginBasePath;
        }
        this._pluginBasePath = path.resolve(
            app.getPath("userData"),
            "./musicfree-plugins",
        );
        return this._pluginBasePath;
    }

    public async setup(windowManager: IWindowManager) {
        this.windowManager = windowManager;
        // 宿主能力 Broker 需要主窗口引用（文件选择对话框绑定窗口）
        capabilityBroker.setWindowManager(windowManager);
        // 1. setup events
        ipcMain.handle("@shared/plugin-manager/call-plugin-method", (_evt, data) => {
            return this.callPluginMethod(data);
        });

        ipcMain.handle("@shared/plugin-manager/get-all-plugins", () => this.clonedPlugins);

        ipcMain.handle("@shared/plugin-manager/load-all-plugins", async () => {
            if (!this.inited) {
                await this.loadAllPlugins();
            } else {
                this.syncPlugins();
            }
            return this.clonedPlugins;
        });

        ipcMain.handle("@shared/plugin-manager/uninstall-plugin", async (_, hash) => {
            await this.uninstallPlugin(hash);
            this.syncPlugins();
        });

        ipcMain.on("@shared/plugin-manager/update-all-plugins", this.updateAllPlugins);

        ipcMain.handle("@shared/plugin-manager/install-plugin-remote", async (_, urlLike) => {
            return await this.installPluginFromRemoteUrl(urlLike);
        });

        ipcMain.handle("@shared/plugin-manager/last-install-audit", () => {
            return this.lastInstallAudit;
        });

        // 插件子进程状态快照（D 阶段 M1）—— 只读通道。
        // 验收脚本据此断言「插件确实跑在子进程里」「崩溃被记录并重启」。
        ipcMain.handle("@shared/plugin-manager/get-plugin-processes", () => {
            return {
                processes: pluginProcessManager.getSnapshot(),
                crashes: pluginProcessManager.crashLog,
                // 资源限额违规记录（2026-12-28）：超限被终止的子进程
                violations: resourceMonitor.getViolations(),
                modes: this.plugins.map((p) => ({
                    name: p.name,
                    hash: p.hash,
                    mode: p.executionMode,
                    ready: p.migrationReadiness.ready,
                    blockers: p.migrationReadiness.blockers,
                    remoteMethods: p.remoteMethods.length,
                })),
            };
        });

        // 插件能力授权快照（2026-12-28，D 阶段 M0）—— 只读通道。
        ipcMain.handle("@shared/plugin-manager/get-capability-grants", () => {
            return this.plugins.map((plugin) => {
                const grant = capabilityBroker.getGrant(plugin.hash);
                return {
                    name: plugin.name,
                    hash: plugin.hash,
                    auditLevel: plugin.escapeAudit.level,
                    declaration: grant?.declaration ?? null,
                    grants: grant?.grants ?? null,
                    // 宿主依赖画像：M1 迁移顺序的依据
                    hostDependency: plugin.hostDependency,
                    migrationReadiness: plugin.migrationReadiness,
                };
            });
        });

        ipcMain.handle("@shared/plugin-manager/install-plugin-local", async (_, urlLike) => {
            return await this.installPluginFromLocalFile(urlLike);
        });

        // 2. check if folder exists
        let folderExists = true;
        try {
            const res = await fs.stat(this.pluginBasePath);
            if (!res.isDirectory()) {
                await rimraf(this.pluginBasePath);
                folderExists = false;
            }
        } catch {
            folderExists = false;
        }
        if (!folderExists) {
            await fs.mkdir(this.pluginBasePath, {
                recursive: true,
            }).catch(voidCallback);
        }

        // 3. load all plugins
        await this.loadAllPlugins();
        this.inited = true;

        // 4. 开发模式下监听插件目录，改完插件不用重启应用
        this.setupPluginWatcher();
    }

    private setupPluginWatcher() {
        if (app.isPackaged) {
            return;
        }
        this.pluginWatcher = chokidar.watch(this.pluginBasePath, {
            depth: 0,
            persistent: true,
            ignoreInitial: true,
            ignorePermissionErrors: true,
            awaitWriteFinish: {
                stabilityThreshold: 200,
                pollInterval: 50,
            },
        });
        const onPluginFileChanged = () => this.scheduleReload();
        this.pluginWatcher.on("add", onPluginFileChanged);
        this.pluginWatcher.on("change", onPluginFileChanged);
        this.pluginWatcher.on("unlink", onPluginFileChanged);
        logger.logInfo("插件热重载已开启", { path: this.pluginBasePath });
    }

    private scheduleReload() {
        if (this.reloadTimer) {
            clearTimeout(this.reloadTimer);
        }
        this.reloadTimer = setTimeout(() => {
            this.reloadTimer = null;
            this.loadAllPlugins().catch((e) => {
                logger.logError("插件热重载失败", e);
            });
        }, 300);
    }

    // 调用某个插件的方法
    public async callPluginMethod({
        hash,
        platform,
        method,
        args,
    }: ICallPluginMethodParams<keyof IPlugin.IPluginInstanceMethods>,
    ) {
        let plugin: Plugin | undefined;
        if (hash === localPluginHash || platform === localPluginName) {
            plugin = localPlugin;
        } else {
            /**
             * 按 hash → platform 名定位目标插件。
             *
             * 空 platform 不会命中空名插件（见 findPluginByHashOrPlatform）——
             * 那是 D 阶段 M1 遗留的空壳插件，命中它等于「调用成功但什么都没做」。
             */
            plugin = findPluginByHashOrPlatform(this.plugins, hash, platform);
        }
        if (!plugin) {
            return null;
        }
        // 类上没有对应实现时，透传到插件实例（插件的自定义方法）。
        // 子进程模式下实例方法已是转发代理，这条路径天然打通。
        const standard = plugin.methods[method];
        const result =
            typeof standard === "function"
                ? await standard.apply({ plugin }, args)
                : await plugin.methods.forwardCustomMethod(
                    method as string,
                    (args ?? []) as unknown[],
                );
        // 结果补救链（2026-12-28，D 阶段 M0 / Tier 3）。
        // 走正式注册通道，替代插件自己改写 ipcMain handler 的做法。
        // 没有任何插件注册过时，这条链是空转 —— 不改变既有行为。
        return capabilityBroker.applyResultRescue({
            platform: plugin.name,
            method: method as string,
            args: (args ?? []) as unknown[],
            result,
        });
    }

    private syncPlugins() {
        const mainWindow = this.windowManager.mainWindow;
        if (mainWindow) {
            mainWindow.webContents.send("@/shared/plugin-manager/sync-plugins", this.clonedPlugins);
        }
    }


    /********************** 安装插件 *******************/
    /** 安装成功返回插件 hash（供 UI 展示代码指纹）；重复安装等无新写入时返回 undefined */
    private async installPluginFromRawCodeImpl(
        funcCode: string,
    ): Promise<string | undefined> {
        const plugins = this.plugins;
        const plugin = new Plugin(funcCode, "");
        // 保存本次安装的执行边界审计结果（Plugin 构造时已写日志）；
        // 只告知、不阻断，保持既有安装流程与返回值不变。
        this.lastInstallAudit = plugin.escapeAudit;

        // 子进程模式（D 阶段 M1）：先把插件在子进程里跑起来。
        //
        // 必须在这里做，**不能等到 loadAllPlugins** ——
        // 新装的插件要立刻可用（UI 装完就用），而 loadAllPlugins 只在
        // 插件列表刷新时跑。少了这一步，新装插件的 instance 是空壳，
        // 方法全都不存在（表现为「装上了但调不通」）。
        //
        // 顺带解决了 platform 的时序问题：子进程模式下 platform 要等
        // ready 帧才知道，而下面的准入判定要用它。
        if (plugin.executionMode === "utility") {
            await this.startRemotePlugin(plugin, funcCode);
        }

        // 解析失败的插件直接拒掉 —— 不写盘、不进列表
        const rejection = decideInstallAcceptance(
            {
                name: plugin.name,
                hash: plugin.hash,
                version: plugin.instance?.version,
            },
            null,
        );
        if (rejection) {
            throw new Error(rejection);
        }

        const pluginIndex = plugins.findIndex((p) => p.hash === plugin.hash);
        if (pluginIndex !== -1) {
            // 静默忽略（同一份插件已装过）——无新安装，返回 undefined
            return undefined;
        }
        const oldVersionPlugin = plugins.find((p) => p.name === plugin.name);
        if (
            oldVersionPlugin &&
            !AppConfig.getConfig("plugin.notCheckPluginVersion")
        ) {
            // 已装版本比待装的更新时拒绝。
            //
            // 这里不用 compare-versions：它在版本号为空或格式怪异时会抛异常，
            // 而插件的 version 字段是可选的（没写就是空串）——
            // 那样会让「安装一个没写版本号的插件」直接崩掉。
            // isInstalledVersionNewer 对无法解析的版本号一律按「不拦」处理。
            if (
                isInstalledVersionNewer(
                    oldVersionPlugin.instance?.version,
                    plugin.instance?.version,
                )
            ) {
                throw new Error("已安装更新版本的插件");
            }
        }

        if (plugin.hash !== "") {
            const fn = nanoid();
            const _pluginPath = path.resolve(this.pluginBasePath, `${fn}.js`);
            await fs.writeFile(_pluginPath, funcCode, "utf8");
            plugin.path = _pluginPath;
            let newPlugins = plugins.concat(plugin);
            if (oldVersionPlugin) {
                newPlugins = newPlugins.filter((_) => _.hash !== oldVersionPlugin.hash);
                try {
                    await rimraf(oldVersionPlugin.path);
                } catch {
                    // pass
                }
            }
            this.plugins = newPlugins;
            return plugin.hash;
        }
        throw new Error("插件无法解析!");
    }

    private async installPluginFromUrlImpl(urlLike: string) {
        // 供应链加固（2026-12-17）：远程安装源必须 HTTPS（本机回环除外）。
        // 插件代码在主进程以完整 Node 权限执行，明文 HTTP 等于把本机权限
        // 暴露给链路上的任何人。拒绝原因会经 installPluginFromRemote
        // 的错误消息展示在安装弹窗上。
        const admission = decideRemoteInstallUrl(urlLike);
        if (!admission.ok) {
            throw new Error(
                admission.reason === "insecure"
                    ? "插件安装源必须使用 HTTPS（明文 HTTP 已被禁止）"
                    : admission.reason === "empty"
                        ? "插件地址为空"
                        : "无效的插件地址",
            );
        }
        const funcCode = (await axios.get(urlLike)).data;
        if (funcCode) {
            // 审计日志：无论安装成败，来源与代码指纹都留痕，
            // 「装进来的到底是什么」事后可查（docs/review-2026-12-16.md §1.1 B 阶段）
            const codeText =
                typeof funcCode === "string" ? funcCode : String(funcCode);
            const sha256 = crypto
                .createHash("sha256")
                .update(codeText)
                .digest("hex");
            logger.logInfo("[plugin] 远程插件代码已下载", {
                url: urlLike,
                bytes: codeText.length,
                sha256,
            });
            // 返回值以 installPluginFromRawCodeImpl 的判定为准：
            // 新装返回 hash；重复安装（同 hash 静默）返回 undefined，
            // UI 据此区分「新装指纹」与「已装过无变化」
            return await this.installPluginFromRawCodeImpl(funcCode);
        }
        return undefined;
    }

    // 加载所有插件
    public async loadAllPlugins() {
        const oldPluginMap = new Map(this.plugins.map((p) => [p.path, p]));
        const rawPluginNames = await fs.readdir(this.pluginBasePath);
        const pluginHashSet = new Set<string>();
        const plugins: Plugin[] = [];
        for (let i = 0; i < rawPluginNames.length; ++i) {
            try {
                const pluginPath = path.resolve(this.pluginBasePath, rawPluginNames[i]);
                const fileStat = await fs.stat(pluginPath);
                if (isPluginScriptFile(rawPluginNames[i], fileStat.isFile())) {
                    const funcCode = await fs.readFile(pluginPath, "utf-8");
                    const plugin = new Plugin(funcCode, pluginPath);
                    const oldPlugin = oldPluginMap.get(pluginPath);

                    // 子进程模式（D 阶段 M1）：先把插件在子进程里跑起来，
                    // 拿到 platform / 方法列表再往下走 ——
                    // 去重与 hash 复用都依赖 platform，主进程侧拿不到。
                    if (plugin.executionMode === "utility") {
                        await this.startRemotePlugin(plugin, funcCode);
                    }

                    if (plugin.hash === "") {
                        // 解析失败时保留上一个可用实例，改到一半也不会让插件整个消失
                        if (oldPlugin) {
                            plugins.push(oldPlugin);
                        }
                        continue;
                    }
                    // 同一个文件沿用旧 hash，页面上的旧引用才不会失效
                    const reusableHash = resolveReusableHash(
                        pluginPath,
                        plugin.name,
                        oldPlugin,
                    );
                    if (reusableHash) {
                        plugin.hash = reusableHash;
                    }
                    if (!shouldIncludePlugin(plugin, pluginHashSet)) {
                        continue;
                    }
                    plugins.push(plugin);
                }
            } catch (e) {
                logger.logError("插件加载失败", e);
            }
        }
        this.plugins = plugins;
        this.syncPlugins();
    }

    /**
     * 拉起插件子进程并回填元信息（D 阶段 M1）。
     *
     * **失败不抛给调用方** —— 子进程起不来时插件会**回退到主进程执行**
     * （legacy 分支），而不是让整个插件列表崩掉。
     *
     * 三种失败路径都会走回退：
     *   1. 子进程入口找不到（`plugin-host.js` 缺失）→ fork 前就失败；
     *   2. fork 本身失败；
     *   3. 子进程起来了但 ready 帧没带回有效元信息（platform 为空）。
     *
     * 线上真实故障是第 1 种 + 第 3 种的组合：网页版服务端是纯 Node 进程，
     * 既没有 `utilityProcess`，产物里也没有 `plugin-host.js` 入口。
     */
    private async startRemotePlugin(plugin: Plugin, funcCode: string) {
        try {
            const meta = await pluginProcessManager.startAndGetMeta({
                hash: plugin.hash,
                platform: plugin.name,
                code: funcCode,
            });
            const usable = plugin.applyRemoteMeta(meta);
            if (!usable) {
                // ready 帧没带回 platform —— 插件还是空壳，等于没起来
                throw new Error("子进程未回传插件元信息（platform 为空）");
            }
            // 能力登记要在元信息回填之后 —— 声明是从子进程带回来的。
            plugin.registerCapability();
            logger.logInfo("[plugin][process] 插件已在子进程就绪", {
                name: plugin.name,
                hash: plugin.hash.slice(0, 12),
                methods: plugin.remoteMethods.length,
            });
        } catch (e: any) {
            logger.logError(
                "[plugin][process] 子进程启动失败，回退到主进程执行（legacy）",
                e,
                {
                    name: plugin.name,
                    hash: plugin.hash.slice(0, 12),
                },
            );
            const fallback = plugin.fallbackToLegacy(funcCode);
            if (!fallback) {
                logger.logError(
                    "[plugin][process] 回退失败，插件不可用",
                    new Error("插件既跑不进子进程，也无法在主进程求值"),
                    {
                        name: plugin.name,
                        hash: plugin.hash.slice(0, 12),
                    },
                );
            }
        }
    }

    // 从本地文件安装插件
    public async installPluginFromLocalFile(urlLike: string) {
        try {
            const kind = classifyPluginSource(urlLike);
            if (kind === "script") {
                const rawCode = await fs.readFile(urlLike.trim(), "utf8");
                await this.installPluginFromRawCodeImpl(rawCode);
            } else if (kind === "manifest") {
                const jsonFile = JSON.parse(
                    await fs.readFile(urlLike.trim(), "utf8"),
                );

                for (const url of extractManifestPluginUrls(jsonFile)) {
                    await this.installPluginFromUrlImpl(addRandomHash(url));
                }
            }
        } finally {
            this.syncPlugins();
        }
    }

    // 从远程url安装插件
    public async installPluginFromRemoteUrl(urlLike: string): Promise<string | undefined> {
        let installedHash: string | undefined;
        try {
            const kind = classifyPluginSource(urlLike);
            if (kind === "script") {
                installedHash = await this.installPluginFromUrlImpl(
                    addRandomHash(urlLike.trim()),
                );
            } else if (kind === "manifest") {
                const jsonFile = (await axios.get(addRandomHash(urlLike.trim())))
                    .data;

                // 清单可能带多个插件：返回最后一个成功安装的 hash
                for (const url of extractManifestPluginUrls(jsonFile)) {
                    installedHash = await this.installPluginFromUrlImpl(
                        addRandomHash(url),
                    );
                }
            }
        } finally {
            this.syncPlugins();
        }
        return installedHash;
    }

    // 更新所有插件
    public async updateAllPlugins() {
        return Promise.allSettled(
            this.plugins.map((plg) =>
                plg.instance.srcUrl ? this.installPluginFromRemoteUrl(plg.instance.srcUrl) : null,
            ),
        );
    }

    // 卸载插件
    public async uninstallPlugin(hash: string) {
        const targetIndex = this.plugins.findIndex((_) => _.hash === hash);
        if (targetIndex !== -1) {
            try {
                await rimraf(this.plugins[targetIndex].path);
                this.plugins = this.plugins.filter((_) => _.hash !== hash);
            } catch {
                // pass
            }
        }
    }
}


export default new PluginManager();
