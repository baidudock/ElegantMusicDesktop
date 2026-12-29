import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    DEFAULT_PLUGIN_PROCESS_LIMITS,
    DEFAULT_REQUIRED_CPU_STRIKES,
    buildHeapExecArgv,
    decideWatchdogAction,
    resolveRequestTimeout,
    validateLimits,
    type IPluginProcessLimits,
} from "./process-limits.pure.ts";

describe("DEFAULT_PLUGIN_PROCESS_LIMITS", () => {
    it("默认限额配置自身合法", () => {
        assert.equal(validateLimits(DEFAULT_PLUGIN_PROCESS_LIMITS).ok, true);
    });

    it("网络超时与主进程 legacy 分支一致（15s）", () => {
        assert.equal(DEFAULT_PLUGIN_PROCESS_LIMITS.networkTimeoutMs, 15000);
    });

    it("CPU 超限需连续 2 次采样才终止", () => {
        assert.equal(DEFAULT_REQUIRED_CPU_STRIKES, 2);
    });

    it("CPU 上限小于 1 核（单线程 JS 死循环最多占满一核）", () => {
        assert.ok(DEFAULT_PLUGIN_PROCESS_LIMITS.maxCpuCores < 1);
    });

    it("内存限额有合理层级：RSS > 堆", () => {
        const l = DEFAULT_PLUGIN_PROCESS_LIMITS;
        assert.ok(l.maxRssMB > l.maxHeapMB);
    });
});

describe("buildHeapExecArgv", () => {
    it("生成 V8 堆上限参数", () => {
        assert.deepEqual(buildHeapExecArgv(256), ["--max-old-space-size=256"]);
    });

    it("小于 64 MB 时抬到下限", () => {
        assert.deepEqual(buildHeapExecArgv(16), ["--max-old-space-size=64"]);
    });

    it("非法值也抬到下限（不产生 0 或负数）", () => {
        assert.deepEqual(buildHeapExecArgv(0), ["--max-old-space-size=64"]);
        assert.deepEqual(buildHeapExecArgv(-100), ["--max-old-space-size=64"]);
    });

    it("小数向下取整", () => {
        assert.deepEqual(buildHeapExecArgv(255.9), ["--max-old-space-size=255"]);
    });
});

describe("validateLimits", () => {
    const base: IPluginProcessLimits = { ...DEFAULT_PLUGIN_PROCESS_LIMITS };

    it("堆上限过小拒绝", () => {
        const r = validateLimits({ ...base, maxHeapMB: 32 });
        assert.equal(r.ok, false);
        assert.match(r.reason, /maxHeapMB/);
    });

    it("RSS 小于堆上限拒绝（否则堆没满就先被 RSS 杀掉）", () => {
        const r = validateLimits({
            ...base,
            maxHeapMB: 256,
            maxRssMB: 128,
        });
        assert.equal(r.ok, false);
        assert.match(r.reason, /maxRssMB/);
    });

    it("CPU 核数上限非正拒绝", () => {
        const r = validateLimits({ ...base, maxCpuCores: 0 });
        assert.equal(r.ok, false);
        assert.match(r.reason, /maxCpuCores/);
    });

    it("网络超时非正拒绝", () => {
        const r = validateLimits({ ...base, networkTimeoutMs: -1 });
        assert.equal(r.ok, false);
        assert.match(r.reason, /networkTimeoutMs/);
    });

    it("看门狗间隔过小拒绝", () => {
        const r = validateLimits({ ...base, watchdogIntervalMs: 100 });
        assert.equal(r.ok, false);
        assert.match(r.reason, /watchdogIntervalMs/);
    });

    it("多项同时非法时全部列出", () => {
        const r = validateLimits({
            maxHeapMB: 1,
            maxRssMB: 0,
            maxCpuCores: -1,
            networkTimeoutMs: 0,
            watchdogIntervalMs: 10,
        });
        assert.equal(r.ok, false);
        assert.match(r.reason, /maxHeapMB/);
        assert.match(r.reason, /maxRssMB/);
        assert.match(r.reason, /maxCpuCores/);
        assert.match(r.reason, /networkTimeoutMs/);
        assert.match(r.reason, /watchdogIntervalMs/);
    });
});

describe("decideWatchdogAction", () => {
    const limits = DEFAULT_PLUGIN_PROCESS_LIMITS;

    it("资源正常时继续", () => {
        const r = decideWatchdogAction({ rssMB: 100, cpuPercent: 5, logicalCores: 8 }, limits);
        assert.equal(r.action, "continue");
    });

    it("RSS 超限则终止", () => {
        const r = decideWatchdogAction({ rssMB: 600, cpuPercent: 100, logicalCores: 8 }, limits);
        assert.equal(r.action, "terminate");
        assert.equal(r.trigger, "rss");
        assert.match(r.reason, /常驻内存/);
    });

    it("CPU 超限则终止（百分比换算核数 > 上限）", () => {
        const r = decideWatchdogAction({ rssMB: 100, cpuPercent: 600, logicalCores: 8 }, limits);
        assert.equal(r.action, "terminate");
        assert.equal(r.trigger, "cpu");
        assert.match(r.reason, /死循环/);
    });

    it("整机百分比按逻辑核数换算（8 核机上满载一核的死循环必须抓到）", () => {
        // 实测（2026-12-29，8 逻辑核）：死循环插件 percentCPUUsage = 12.32%
        // = 满载一个核。阈值必须 < 1 核才能抓到单线程 JS 死循环。
        const oneCore = decideWatchdogAction(
            { rssMB: 100, cpuPercent: 12.32, logicalCores: 8 },
            limits,
        );
        assert.equal(oneCore.action, "terminate");
        assert.equal(oneCore.trigger, "cpu");

        // 同样的百分比，4 核机上只相当于 0.49 核，仍在 0.8 核限额内
        const onFourCores = decideWatchdogAction(
            { rssMB: 100, cpuPercent: 12.32, logicalCores: 4 },
            limits,
        );
        assert.equal(onFourCores.action, "continue");
    });

    it("多核满载（超过上限）被终止", () => {
        const r = decideWatchdogAction(
            { rssMB: 100, cpuPercent: 50, logicalCores: 8 },
            limits,
        );
        // 50% × 8 = 4 核 > 0.8 核上限
        assert.equal(r.action, "terminate");
        assert.equal(r.trigger, "cpu");
    });

    it("瞬时单核尖峰需连续命中才终止（避免误杀正常解析）", () => {
        const sample = { rssMB: 100, cpuPercent: 12.5, logicalCores: 8 };
        const first = decideWatchdogAction(sample, limits, {
            cpuStrikes: 0,
            requiredCpuStrikes: 2,
        });
        assert.equal(first.action, "continue");
        assert.equal(first.cpuStrikes, 1);

        const second = decideWatchdogAction(sample, limits, {
            cpuStrikes: first.cpuStrikes,
            requiredCpuStrikes: 2,
        });
        assert.equal(second.action, "terminate");
        assert.equal(second.trigger, "cpu");

        // 中间一次回落后重新计数
        const recovered = decideWatchdogAction(
            { rssMB: 100, cpuPercent: 2, logicalCores: 8 },
            limits,
            { cpuStrikes: first.cpuStrikes, requiredCpuStrikes: 2 },
        );
        assert.equal(recovered.action, "continue");
        assert.equal(recovered.cpuStrikes, 0);
    });

    it("RSS 采样值不可信时不终止（误杀比漏杀更糟）", () => {
        const r = decideWatchdogAction({ rssMB: NaN, cpuPercent: 100, logicalCores: 8 }, limits);
        assert.equal(r.action, "continue");
    });

    it("CPU 采样值不可信时不终止", () => {
        const r = decideWatchdogAction({ rssMB: 10, cpuPercent: NaN, logicalCores: 8 }, limits);
        assert.equal(r.action, "continue");
    });

    it("负值采样不终止", () => {
        const r = decideWatchdogAction({ rssMB: -1, cpuPercent: -1, logicalCores: 8 }, limits);
        assert.equal(r.action, "continue");
    });

    it("恰好等于上限时不终止（严格大于才触发）", () => {
        const r = decideWatchdogAction(
            {
                rssMB: limits.maxRssMB,
                cpuPercent: (limits.maxCpuCores * 100) / 8,
                logicalCores: 8,
            },
            limits,
        );
        assert.equal(r.action, "continue");
    });
});

describe("resolveRequestTimeout", () => {
    it("插件未设超时 → 用宿主上限", () => {
        assert.equal(
            resolveRequestTimeout(undefined, 15000),
            15000,
        );
    });

    it("插件设了更短的值 → 取较小者", () => {
        assert.equal(resolveRequestTimeout(5000, 15000), 5000);
    });

    it("插件想设更长的值 → 被宿主上限截断", () => {
        assert.equal(resolveRequestTimeout(60000, 15000), 15000);
    });

    it("插件设 0（意为不超时）→ 不能取消超时", () => {
        assert.equal(resolveRequestTimeout(0, 15000), 15000);
    });

    it("插件设 Infinity → 不能取消超时", () => {
        assert.equal(resolveRequestTimeout(Infinity, 15000), 15000);
    });

    it("插件设 NaN → 用宿主上限", () => {
        assert.equal(resolveRequestTimeout(NaN, 15000), 15000);
    });

    it("宿主上限非法时退回默认值", () => {
        assert.equal(
            resolveRequestTimeout(undefined, 0),
            DEFAULT_PLUGIN_PROCESS_LIMITS.networkTimeoutMs,
        );
    });
});
