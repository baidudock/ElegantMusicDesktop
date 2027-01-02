/**
 * 插件子进程管理器（D 阶段 M1，主进程侧）。
 *
 * 职责：
 *   1. 按需 fork `utilityProcess` 子进程（懒启动）；
 *   2. 通过 RPC 把插件方法调用转发到子进程；
 *   3. 处理子进程发来的宿主能力请求（**授权判定在这一侧**）；
 *   4. 子进程崩溃时自动重启一次，并把状态暴露给 UI。
 *
 * 隔离的关键（也是 M1 的全部意义）：
 *   - 子进程里**没有 electron**，插件拿不到 `ipcMain` / `BrowserWindow`；
 *   - 子进程里**没有真实 `process.mainModule`**，拿不到主进程模块加载器；
 *   - `require` 只有白名单里的 Tier 0 包；
 *   - 宿主能力一律回主进程请求，**判定在主进程，插件无法自行放行**。
 *
 * 生命周期：
 *   - **懒启动**：第一次调用插件方法时才 fork（避免启动变慢）；
 *   - **保活**：进程不主动退出，直到插件列表刷新或应用退出；
 *   - **崩溃重启一次**：子进程异常退出后自动重启一次；再崩就标记为故障，不再重启
 *     （无限重启会掩盖真问题，也会变成资源攻击面）。
 */

import fs from "fs/promises";
import fsSync from "fs";
import os from "os";
import path from "path";
import { utilityProcess, app, type UtilityProcess } from "electron";

import logger from "@shared/logger/main";
import AppConfig from "@shared/app-config/main";
import pluginStorage from "@shared/plugin-manager/main/polyfill/storage";
import reactNativeCookies from "@shared/plugin-manager/main/polyfill/react-native-cookies";
import { getSourceHealth } from "@main/source-health/index.ts";
import capabilityBroker from "./capability-broker.ts";
import {
    DEFAULT_RPC_TIMEOUT_MS,
    createIdAllocator,
    validateFrame,
    type IRpcHostRequestFrame,
} from "./rpc-protocol.pure.ts";
import {
    DEFAULT_PLUGIN_PROCESS_LIMITS,
    buildHeapExecArgv,
    validateLimits,
} from "./process-limits.pure.ts";
import resourceMonitor, {
    PLUGIN_SERVICE_PREFIX,
    type IResourceViolation,
} from "./resource-monitor.ts";

/** 一个待处理的调用 */
interface IPendingCall {
    resolve: (value: unknown) => void;
    reject: (reason: any) => void;
    timer: NodeJS.Timeout;
    method: string;
}

/** 子进程运行状态 */
export type PluginProcessState = "idle" | "starting" | "running" | "crashed" | "failed";

/** 单个插件的子进程实例 */
interface IPluginProcess {
    hash: string;
    platform: string;
    /** 插件代码落盘的临时文件路径 */
    codeFile: string;
    child: UtilityProcess | null;
    state: PluginProcessState;
    /** 已重启次数 */
    restartCount: number;
    /** 待处理的调用 */
    pending: Map<number, IPendingCall>;
    /** 请求 id 分配器 */
    allocId: ReturnType<typeof createIdAllocator>;
    /** 就绪 promise */
    readyPromise: Promise<void> | null;
    readyResolve: (() => void) | null;
    readyReject: ((e: any) => void) | null;
    /** 子进程 pid（spawn 后可得；资源监控按它匹配） */
    pid: number | null;
    /** 子进程回传的插件元信息（platform / 方法列表） */
    remoteMeta: {
        platform?: string;
        methods?: string[];
        meta?: Record<string, unknown>;
        capabilities?: unknown;
    } | null;
}

/** 崩溃后允许的重启次数 */
const MAX_RESTART = 1;

export class PluginProcessManager {
    private processes = new Map<string, IPluginProcess>();

    /** 资源监控是否已启动 */
    private monitorStarted = false;

    /**
     * 正在启动中的子进程（hash → promise）。
     *
     * **并发去重**：安装流程与列表刷新流程可能同时对同一个插件调
     * `ensureProcess`。没有这层去重时，两条路径会各自 fork 一个子进程 ——
     * 实测同一插件起了 3 个（pid 14940 / 32400 / 32100），
     * 白白多占内存，且限额监控要同时盯 3 个。
     */
    private starting = new Map<string, Promise<IPluginProcess>>();

    /** 崩溃记录（供 UI 展示与验收脚本断言） */
    public crashLog: Array<{
        hash: string;
        platform: string;
        code: number;
        at: number;
        restarted: boolean;
    }> = [];

    /**
     * 定位子进程入口脚本。
     *
     * 打包后：`.webpack/main/plugin-host.js`（与主进程 bundle 同级，
     * 由 webpack main 配置的 `plugin-host` entry 产出）。
     * 开发态：`out/.webpack/main/plugin-host.js`。
     *
     * 为什么要单独一个 entry 而不是复用主进程 bundle：
     * `utilityProcess.fork` 会用 Node 加载这个文件，它必须是**独立可执行**的
     * 入口 —— 复用主进程 bundle 会把整个主进程代码在子进程里再跑一遍，
     * 隔离就白做了（还会把主进程的模块加载器带进子进程）。
     */
    private resolveEntryPath(): string {
        const candidates = [
            // 打包后（本文件在 .webpack/main/index.js 里，__dirname 即该目录）
            path.join(__dirname, "plugin-host.js"),
            // 开发态
            path.join(process.cwd(), "out", ".webpack", "main", "plugin-host.js"),
            path.join(
                app_getAppPath(),
                "out",
                ".webpack",
                "main",
                "plugin-host.js",
            ),
        ];
        for (const c of candidates) {
            try {
                // 同步检查存在性：fork 时需要确定的路径
                fsSync.accessSync(c);
                return c;
            } catch {
                // 试下一个
            }
        }
        throw new Error(
            "找不到插件子进程入口（plugin-host.js）。" +
                `已尝试：${candidates.join(" | ")}`,
        );
    }

    /**
     * 把插件代码写到临时文件。
     *
     * 为什么走文件不走 argv：Windows 的 argv 上限约 32K，插件动辄上百 KB。
     */
    private async materializeCode(hash: string, code: string): Promise<string> {
        const dir = path.join(os.tmpdir(), "musicfree-plugin-host");
        await fs.mkdir(dir, { recursive: true });
        const file = path.join(dir, `${hash}.js`);
        await fs.writeFile(file, code, "utf-8");
        return file;
    }

    /**
     * 取得（或创建）某插件的子进程，确保就绪。
     */
    public async ensureProcess(input: {
        hash: string;
        platform: string;
        code: string;
    }): Promise<IPluginProcess> {
        const proc = this.processes.get(input.hash);
        if (proc && (proc.state === "running" || proc.state === "starting")) {
            if (proc.readyPromise) {
                await proc.readyPromise;
            }
            return proc;
        }
        // 并发去重：同一个 hash 已经在启动中就等它，不要再 fork 一个
        const pending = this.starting.get(input.hash);
        if (pending) {
            return pending;
        }
        const task = this.startProcess(input);
        this.starting.set(input.hash, task);
        try {
            return await task;
        } finally {
            this.starting.delete(input.hash);
        }
    }

    /** 真正地启动一个子进程 */
    private async startProcess(input: {
        hash: string;
        platform: string;
        code: string;
    }): Promise<IPluginProcess> {
        let proc = this.processes.get(input.hash);
        // 崩溃过且已用完重启次数 -> 不再拉起
        if (proc && proc.state === "failed") {
            throw new Error(
                `插件 ${input.platform} 的子进程已崩溃且无法恢复（已达重启上限）`,
            );
        }

        this.startResourceMonitor();

        const codeFile = await this.materializeCode(input.hash, input.code);
        proc = {
            hash: input.hash,
            platform: input.platform,
            codeFile,
            child: null,
            state: "starting",
            restartCount: proc?.restartCount ?? 0,
            pending: new Map(),
            allocId: createIdAllocator(),
            readyPromise: null,
            readyResolve: null,
            readyReject: null,
            remoteMeta: null,
            pid: null,
        };
        this.processes.set(input.hash, proc);
        this.spawn(proc);
        await proc.readyPromise;
        return proc;
    }

    /**
     * 启动资源监控（只启一次）。
     *
     * 监控在**主进程**做 —— 子进程内的定时器打断不了同步死循环
     * （JS 单线程被占满时定时器没机会执行）。
     */
    private startResourceMonitor() {
        if (this.monitorStarted) {
            return;
        }
        this.monitorStarted = true;
        resourceMonitor.start(
            (violation: IResourceViolation) => {
                this.killByViolation(violation);
            },
            DEFAULT_PLUGIN_PROCESS_LIMITS,
            // pid → serviceName 映射（资源监控按 pid 匹配，最可靠）
            () => {
                const map = new Map<number, string>();
                for (const p of this.processes.values()) {
                    if (p.pid) {
                        map.set(
                            p.pid,
                            `${PLUGIN_SERVICE_PREFIX}${p.hash.slice(0, 16)}`,
                        );
                    }
                }
                return map;
            },
        );
    }

    /**
     * 因资源超限终止某个子进程。
     *
     * kill 之后走**既有的** exit 事件处理（记录崩溃 → 重启一次 → 再崩就停），
     * 不为限额单独造恢复逻辑。
     */
    private killByViolation(violation: IResourceViolation) {
        for (const proc of this.processes.values()) {
            // 按 pid 精确匹配
            if (proc.pid !== violation.pid) {
                continue;
            }
            try {
                proc.child?.kill();
            } catch (e: any) {
                logger.logError("[plugin][limits] 终止超限子进程失败", e, {
                    platform: proc.platform,
                    hash: proc.hash.slice(0, 12),
                    pid: violation.pid,
                });
            }
        }
    }

    /** fork 子进程 */
    private spawn(proc: IPluginProcess) {
        /**
         * readyPromise 必须在解析入口**之前**创建。
         *
         * 顺序反了会静默吞掉启动失败：入口解析抛错时 `readyReject` 还是 null，
         * 错误无处可去；随后 `proc.readyPromise` 保持 null，
         * `await proc.readyPromise` 等于 `await null` —— 立刻 resolve，
         * 调用方以为「子进程启动成功」，实际什么都没拿到。
         *
         * 线上症状就是这个：网页版服务端没有 `plugin-host.js` 入口，
         * 每个插件的 `applyRemoteMeta({})` 收到空 meta，
         * 插件停在 `platform: ""` 的空壳状态。
         */
        const readyPromise = new Promise<void>((resolve, reject) => {
            proc.readyResolve = resolve;
            proc.readyReject = reject;
        });
        proc.readyPromise = readyPromise;
        // 兜底：重启路径（onExit → spawn）无人 await 这个 promise，
        // 挂一个空 catch 免得 Node 报 unhandledRejection。
        // 不影响 startProcess 里的 await —— 那里照样能收到异常。
        readyPromise.catch(() => undefined);

        let entry: string;
        try {
            entry = this.resolveEntryPath();
        } catch (e: any) {
            proc.state = "failed";
            proc.readyReject?.(e);
            logger.logError("[plugin][process] 子进程入口不可用", e, {
                hash: proc.hash.slice(0, 12),
            });
            return;
        }

        try {
            // 资源限额（2026-12-28）：
            //   - **堆上限**（硬上限）：走 execArgv --max-old-space-size，
            //     V8 自己在堆满时抛 OOM —— 比等看门狗更早、更准；
            //   - **RSS / CPU**（软上限）：由主进程侧的 resourceMonitor 采样
            //     `app.getAppMetrics()`，超限直接 `child.kill()`，走下面的 exit
            //     事件 → 既有崩溃重启路径。
            //     子进程内看门狗救不了自己（同步死循环会连定时器一起占死）。
            //
            // Electron 的 utilityProcess.fork **没有** resourceLimits 参数
            //（那是 Node child_process.fork 的能力），所以只能这样组合。
            const limitsCheck = validateLimits(DEFAULT_PLUGIN_PROCESS_LIMITS);
            if (!limitsCheck.ok) {
                // 配置有问题时用默认值兜底 —— 绝不能因为配置错误就不给插件限额
                logger.logError(
                    "[plugin][process] 资源限额配置非法，回退到默认限额",
                    new Error(limitsCheck.reason),
                );
            }
            // serviceName 用 **hash** 而不是 platform ——
            // 子进程模式下 platform 要等 ready 帧才知道，spawn 时是空串，
            // 用 platform 会得到 `MusicFreePlugin-` 这种匹配不上的名字。
            // hash 在 spawn 前已确定（由源码算出），稳定且唯一。
            const child = utilityProcess.fork(entry, [proc.codeFile, proc.hash], {
                serviceName: `${PLUGIN_SERVICE_PREFIX}${proc.hash.slice(0, 16)}`,
                stdio: "pipe",
                execArgv: buildHeapExecArgv(DEFAULT_PLUGIN_PROCESS_LIMITS.maxHeapMB),
            });
            proc.child = child;

            child.on("message", (message: unknown) => {
                this.onMessage(proc!, message);
            });

            child.on("exit", (code: number) => {
                this.onExit(proc!, code);
            });

            child.on("spawn", () => {
                // 记录 pid —— 资源监控按 pid 匹配子进程
                proc!.pid = child.pid ?? null;
                logger.logInfo("[plugin][process] 子进程已启动", {
                    platform: proc!.platform,
                    hash: proc!.hash.slice(0, 12),
                    pid: proc!.pid,
                });
            });
        } catch (e: any) {
            proc.state = "failed";
            proc.readyReject?.(e);
            logger.logError("[plugin][process] 子进程启动失败", e, {
                hash: proc.hash.slice(0, 12),
            });
        }
    }

    /** 子进程发来消息 */
    private onMessage(proc: IPluginProcess, raw: unknown) {
        const parsed = validateFrame(raw);
        if (!parsed.ok || !parsed.frame) {
            logger.logInfo("[plugin][process] 丢弃非法帧", {
                hash: proc.hash.slice(0, 12),
                reason: parsed.reason,
            });
            return;
        }
        const frame = parsed.frame;
        switch (frame.type) {
            case "ready":
                proc.state = "running";
                proc.remoteMeta = {
                    platform: frame.platform,
                    methods: frame.methods,
                    meta: frame.meta,
                    capabilities: frame.capabilities,
                };
                proc.readyResolve?.();
                break;
            case "result": {
                const pending = proc.pending.get(frame.id);
                if (pending) {
                    proc.pending.delete(frame.id);
                    clearTimeout(pending.timer);
                    pending.resolve(frame.result);
                }
                break;
            }
            case "error": {
                const pending = proc.pending.get(frame.id);
                if (pending) {
                    proc.pending.delete(frame.id);
                    clearTimeout(pending.timer);
                    const err = new Error(frame.message);
                    err.name = frame.name ?? "PluginError";
                    if (frame.stack) {
                        err.stack = frame.stack;
                    }
                    pending.reject(err);
                }
                break;
            }
            case "host-request":
                void this.handleHostRequest(proc, frame);
                break;
            case "log":
                logger.logInfo(`[plugin:${proc.platform}] ${frame.message}`);
                break;
            default:
                break;
        }
    }

    /**
     * 处理子进程的宿主能力请求。
     *
     * **授权判定在这一侧** —— 子进程说什么都不算数。
     */
    private async handleHostRequest(
        proc: IPluginProcess,
        frame: IRpcHostRequestFrame,
    ) {
        let ok = false;
        let data: unknown;
        let reason = "";
        try {
            const result = await this.executeHostCapability(proc, frame);
            ok = result.ok;
            data = result.data;
            reason = result.reason ?? "";
        } catch (e: any) {
            ok = false;
            reason = String(e?.message ?? e);
        }
        proc.child?.postMessage({
            type: "host-result",
            id: frame.id,
            ok,
            data,
            reason: ok ? undefined : reason,
        });
    }

    /** 执行一项宿主能力（授权判定 + 实际执行） */
    private async executeHostCapability(
        proc: IPluginProcess,
        frame: IRpcHostRequestFrame,
    ): Promise<{ ok: boolean; data?: unknown; reason?: string }> {
        const { capability, args } = frame;
        // 参数是 RPC 传来的 unknown，逐项做类型收敛（子进程侧已保证可克隆）
        const arg0 = args[0] as any;
        const arg1 = args[1] as any;
        switch (capability) {
            // ── Tier 1：插件私有存储 ──
            case "storage.getItem":
                return { ok: true, data: await pluginStorage.getItem(arg0) };
            case "storage.setItem":
                await pluginStorage.setItem(arg0, arg1);
                return { ok: true, data: null };
            case "storage.removeItem":
                await pluginStorage.removeItem(arg0);
                return { ok: true, data: null };
            // ── Tier 1：环境与健康状态 ──
            case "env.getUserVariables":
                return {
                    ok: true,
                    data:
                        AppConfig.getConfig("private.pluginMeta")?.[proc.platform]
                            ?.userVariables ?? {},
                };
            case "getSourceHealth":
                return { ok: true, data: await getSourceHealth() };
            // ── Tier 1：cookies（依赖 electron session，必须在主进程做）──
            case "cookies.set":
                return {
                    ok: true,
                    data: await reactNativeCookies.set(arg0, arg1),
                };
            case "cookies.get":
                return { ok: true, data: await reactNativeCookies.get(arg0) };
            case "cookies.flush":
                await reactNativeCookies.flush();
                return { ok: true, data: null };
            // ── Tier 2/3：走 CapabilityBroker（授权判定在那一层）──
            case "fs.read": {
                const r = await capabilityBroker.readFile(proc.hash, arg0);
                return { ok: r.ok, data: r.data, reason: r.reason };
            }
            case "fs.write": {
                const r = await capabilityBroker.writeFile(
                    proc.hash,
                    arg0,
                    arg1,
                );
                return { ok: r.ok, data: r.data, reason: r.reason };
            }
            case "dialog.showOpenDialog": {
                const r = await capabilityBroker.showOpenDialog(proc.hash, arg0);
                return { ok: r.ok, data: r.data, reason: r.reason };
            }
            case "registerResultRescue": {
                const r = capabilityBroker.registerResultRescue(proc.hash, {
                    platforms: arg0?.platforms ?? [],
                    handler: arg0?.handler,
                });
                return { ok: r.ok, reason: r.reason };
            }
            default:
                return {
                    ok: false,
                    reason: `未知宿主能力：${capability}`,
                };
        }
    }

    /**
     * 调用子进程里的插件方法。
     */
    public async callMethod(input: {
        hash: string;
        platform: string;
        code: string;
        method: string;
        args: unknown[];
        timeoutMs?: number;
    }): Promise<unknown> {
        const proc = await this.ensureProcess(input);
        const id = proc.allocId.next();
        const timeoutMs = input.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                proc.pending.delete(id);
                reject(new Error(`插件方法调用超时：${input.method}`));
            }, timeoutMs);
            proc.pending.set(id, { resolve, reject, timer, method: input.method });
            try {
                proc.child?.postMessage({
                    type: "call",
                    id,
                    method: input.method,
                    args: input.args ?? [],
                });
            } catch (e: any) {
                proc.pending.delete(id);
                clearTimeout(timer);
                reject(e);
            }
        });
    }

    /**
     * 子进程退出。
     */
    private onExit(proc: IPluginProcess, code: number) {
        // 所有待处理调用立刻失败（不能无限等）
        for (const [, pending] of proc.pending) {
            clearTimeout(pending.timer);
            pending.reject(
                new Error(`插件子进程已退出（code=${code}），方法 ${pending.method} 未能完成`),
            );
        }
        proc.pending.clear();

        const canRestart = proc.restartCount < MAX_RESTART;
        this.crashLog.push({
            hash: proc.hash,
            platform: proc.platform,
            code,
            at: Date.now(),
            restarted: canRestart,
        });

        if (canRestart) {
            proc.restartCount += 1;
            proc.state = "crashed";
            logger.logInfo("[plugin][process] 子进程退出，自动重启一次", {
                platform: proc.platform,
                hash: proc.hash.slice(0, 12),
                code,
                restartCount: proc.restartCount,
            });
            // 重启需要重新拿代码 —— 由调用方在下次 callMethod 时传
            this.spawn(proc);
        } else {
            proc.state = "failed";
            proc.readyReject?.(
                new Error(`插件 ${proc.platform} 的子进程崩溃且已达重启上限`),
            );
            logger.logError(
                "[plugin][process] 子进程崩溃且已达重启上限，停止重启",
                new Error(`exit code=${code}`),
                { platform: proc.platform, hash: proc.hash.slice(0, 12) },
            );
        }
    }

    /** 关闭某个插件的子进程 */
    public async closeProcess(hash: string) {
        const proc = this.processes.get(hash);
        if (!proc) {
            return;
        }
        try {
            proc.child?.kill();
        } catch {
            // 进程可能已经死了
        }
        this.processes.delete(hash);
        try {
            await fs.rm(proc.codeFile, { force: true });
        } catch {
            // 临时文件清理失败不影响主流程
        }
    }

    /** 关闭全部子进程（应用退出时调用） */
    public async closeAll() {
        const hashes = [...this.processes.keys()];
        for (const h of hashes) {
            await this.closeProcess(h);
        }
    }

    /** 取某插件子进程的状态（供 UI 与验收脚本） */
    public getProcessState(hash: string): PluginProcessState {
        return this.processes.get(hash)?.state ?? "idle";
    }

    /**
     * 拉起子进程并取回插件元信息（platform / 方法列表 / 其它属性）。
     *
     * 这是 PluginManager 加载流程的入口：拿到 meta 后就能把插件的
     * `platform` 与 `supportedMethod` 补齐，上层完全无感。
     */
    public async startAndGetMeta(input: {
        hash: string;
        platform: string;
        code: string;
    }): Promise<{
            platform?: string;
            methods?: string[];
            meta?: Record<string, unknown>;
            capabilities?: unknown;
        }> {
        const proc = await this.ensureProcess(input);
        return proc.remoteMeta ?? {};
    }

    /** 取全部子进程状态快照 */
    public getSnapshot(): Array<{
        hash: string;
        platform: string;
        state: PluginProcessState;
        restartCount: number;
        pendingCount: number;
        /** 施加的限额（供验收脚本断言限额确实配上了） */
        limits: {
            maxHeapMB: number;
            maxRssMB: number;
            maxCpuCores: number;
            networkTimeoutMs: number;
        };
    }> {
        return [...this.processes.values()].map((p) => ({
            hash: p.hash,
            platform: p.platform,
            state: p.state,
            restartCount: p.restartCount,
            pendingCount: p.pending.size,
            limits: {
                maxHeapMB: DEFAULT_PLUGIN_PROCESS_LIMITS.maxHeapMB,
                maxRssMB: DEFAULT_PLUGIN_PROCESS_LIMITS.maxRssMB,
                maxCpuCores: DEFAULT_PLUGIN_PROCESS_LIMITS.maxCpuCores,
                networkTimeoutMs: DEFAULT_PLUGIN_PROCESS_LIMITS.networkTimeoutMs,
            },
        }));
    }
}

/** 取 app 路径（避免顶层 import electron 造成循环依赖） */
function app_getAppPath(): string {
    try {
        // electron 已在文件顶部 import，这里用动态访问避免循环依赖
        return app.getAppPath();
    } catch {
        return process.cwd();
    }
}

const manager = new PluginProcessManager();

export default manager;
