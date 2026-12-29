/**
 * 插件子进程资源监控（主进程侧）。
 *
 * 为什么监控在主进程而不在子进程内：
 *   子进程内的 `setInterval` 看门狗**打断不了同步死循环** ——
 *   JS 单线程被 `while(true)` 占满时，定时器根本没有机会执行。
 *   实测（2026-12-28）：装一个死循环插件，子进程内看门狗毫无反应，
 *   只能等主进程侧的 RPC 超时（30s）才收场 —— 那不叫限额，叫等超时。
 *
 *   主进程是**另一个进程**，它的定时器不受插件阻塞影响 ——
 *   `app.getAppMetrics()` 能拿到每个子进程的 CPU 与内存，直接 kill 即可。
 *
 * 匹配方式：按 `child.pid` 精确匹配（由进程管理器维护 pid → serviceName 映射）。
 * Windows 上 `app.getAppMetrics()` 的 `serviceName` 并不可靠（实测是
 * `node.mojom.NodeService`），而 pid 一定准。
 *
 * 处置：超限 → `child.kill()` → 走**既有的** exit 事件处理
 * （记录崩溃 → 自动重启一次 → 再崩就停）。
 * 不为限额单独造恢复逻辑 —— 限额触发的本质就是「这个插件进程死了」。
 */

import os from "os";
import { app } from "electron";

import logger from "@shared/logger/main";
import {
    DEFAULT_PLUGIN_PROCESS_LIMITS,
    DEFAULT_REQUIRED_CPU_STRIKES,
    decideWatchdogAction,
    type IPluginProcessLimits,
    type IResourceSample,
} from "./process-limits.pure.ts";

/** 子进程的 serviceName 前缀（与 fork 时一致） */
export const PLUGIN_SERVICE_PREFIX = "MusicFreePlugin-";

/** 一次限额处置的记录 */
export interface IResourceViolation {
    /**
     * 子进程的 pid —— **主键**。
     *
     * 用 pid 而不是 serviceName 做匹配：serviceName 在 Windows 上是否被
     * `app.getAppMetrics()` 填上并不可靠，而 pid 是 `child.pid` 直接给的，
     * 一定准。serviceName 只作为辅助信息。
     */
    pid: number;
    /** 子进程的 serviceName（辅助信息） */
    serviceName: string;
    /** 平台名（能取到时才有） */
    platform: string;
    /** 触发的判据 */
    trigger: "rss" | "cpu";
    /** 原因说明 */
    reason: string;
    /** 采样值 */
    rssMB: number;
    cpuPercent: number;
    at: number;
}

export class PluginResourceMonitor {
    private timer: NodeJS.Timeout | null = null;
    private limits: IPluginProcessLimits = DEFAULT_PLUGIN_PROCESS_LIMITS;
    /** 违规记录（供 UI 与验收脚本查看） */
    public violations: IResourceViolation[] = [];
    /** 取参与监控的子进程 pid → serviceName 映射 */
    private getTrackedPids: () => Map<number, string> = () => new Map();
    /** 每个 pid 连续 CPU 超限次数（避免瞬时尖峰误杀） */
    private cpuStrikes = new Map<number, number>();

    /**
     * 启动监控。
     *
     * @param onViolation 违规回调（主进程侧负责 kill 子进程）
     */
    public start(
        onViolation: (violation: IResourceViolation) => void,
        limits: IPluginProcessLimits = DEFAULT_PLUGIN_PROCESS_LIMITS,
        /** 参与监控的子进程 pid 集合（由进程管理器维护） */
        getTrackedPids: () => Map<number, string> = () => new Map(),
    ) {
        this.limits = limits;
        this.getTrackedPids = getTrackedPids;
        this.stop();
        this.timer = setInterval(() => {
            let metrics: Electron.ProcessMetric[];
            try {
                metrics = app.getAppMetrics();
            } catch {
                // app 未就绪时取不到指标，跳过这一轮
                return;
            }
            const tracked = this.getTrackedPids();
            for (const metric of metrics) {
                // **按 pid 匹配**（而不是 serviceName）：
                // serviceName 在 Windows 上是否被 getAppMetrics() 填上不可靠，
                // 而 `child.pid` 一定有值 —— pid 是唯一可靠的主键。
                if (!tracked.has(metric.pid)) {
                    continue;
                }
                const serviceName = metric.serviceName ?? metric.name ?? "";
                const serviceKey = tracked.get(metric.pid) ?? serviceName;
                const sample: IResourceSample = {
                    // workingSetSize 是字节
                    rssMB: (metric.memory?.workingSetSize ?? 0) / 1024 / 1024,
                    cpuPercent: metric.cpu?.percentCPUUsage ?? 0,
                    // 整机百分比 → 核数需要总核数
                    logicalCores: os.cpus().length || 1,
                };
                const decision = decideWatchdogAction(sample, this.limits, {
                    cpuStrikes: this.cpuStrikes.get(metric.pid) ?? 0,
                    requiredCpuStrikes: DEFAULT_REQUIRED_CPU_STRIKES,
                });
                this.cpuStrikes.set(metric.pid, decision.cpuStrikes);
                if (decision.action !== "terminate") {
                    continue;
                }
                this.cpuStrikes.delete(metric.pid);
                const violation: IResourceViolation = {
                    pid: metric.pid,
                    serviceName,
                    platform: serviceKey,
                    trigger: decision.trigger ?? "cpu",
                    reason: decision.reason,
                    rssMB: sample.rssMB,
                    cpuPercent: sample.cpuPercent,
                    at: Date.now(),
                };
                this.violations.push(violation);
                logger.logInfo(
                    `[plugin][limits] 子进程资源超限，将终止：${decision.reason}`,
                    {
                        serviceName,
                        pid: metric.pid,
                        rssMB: Math.round(sample.rssMB),
                        cpuPercent: Math.round(sample.cpuPercent),
                    },
                );
                onViolation(violation);
            }
        }, this.limits.watchdogIntervalMs);
        // 不因为监控本身而阻止应用退出
        this.timer.unref?.();
    }

    public stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    /** 取违规记录（验收脚本用） */
    public getViolations(): IResourceViolation[] {
        return [...this.violations];
    }
}

const monitor = new PluginResourceMonitor();

export default monitor;
