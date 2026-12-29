/**
 * 插件子进程的资源限额策略（纯逻辑，零依赖）。
 *
 * 背景（D 阶段 M1 的遗留项）：
 *   插件迁到 `utilityProcess` 子进程后，两类隐患出现了：
 *
 *   1. **网络请求无超时** —— 主进程的 legacy 分支设了 `axios.defaults.timeout = 15000`，
 *      但子进程入口直接 `import axios` 交给插件，**默认没有超时**。
 *      插件（或它请求的那个挂掉的音源）一旦发起一个永不返回的请求，
 *      子进程里的 promise 永远 pending，调用方只能等主进程侧的 RPC 超时（30s）。
 *      30s × 多个插件 = 用户感知「应用卡住」。
 *
 *   2. **资源无上限** —— 插件是第三方代码，可能死循环、可能无限积累数组。
 *      Electron 的 `utilityProcess.fork` **没有** `resourceLimits` 参数
 *      （那是 Node `child_process.fork` 的能力），但 `execArgv` 能传 V8 参数，
 *      且子进程自己可以监控 RSS / CPU 并主动退出。
 *
 * 本模块只做**策略判定**（纯函数、零依赖、可单测）：
 *   - 该给多少内存 / CPU 时间 / 网络超时；
 *   - 观测到某个指标时，判定「是否应当终止」。
 *
 * 实际执行分两层：
 *   - **硬上限**：V8 堆上限走 `execArgv --max-old-space-size`（进程级，V8 自己抛 OOM）；
 *   - **软上限**：RSS / CPU 由子进程内的看门狗采样，超阈值则主动退出 ——
 *     退出后走主进程侧**既有的崩溃重启路径**（重启一次，再崩就停）。
 *
 * 约定：零依赖，可被 node:test 直接加载。
 */

/** 默认的子进程资源限额 */
export interface IPluginProcessLimits {
    /** V8 老生代堆上限（MB） */
    maxHeapMB: number;
    /** 常驻内存上限（MB） */
    maxRssMB: number;
    /**
     * CPU 使用上限（**等效满载核数**）—— 超过视为死循环。
     *
     * ⚠️ 必须小于 1.0：插件代码跑在单个 JS 线程里，死循环最多也只能
     * 占满**一个**核（8 逻辑核机器上约 12.5% 整机 CPU）。
     * 阈值设成 1 核或更高，永远抓不到单线程死循环。
     *
     * 0.8 = 等效占用 80% 的单核持续运行。配合「连续 2 次采样」判据，
     * 正常插件的短暂重解析（< 2 秒）不会被误杀，而持续死循环约 4 秒内终止。
     *
     * 由主进程侧的 `app.getAppMetrics()` 采样。
     * ⚠️ `percentCPUUsage` 是**整机口径**（100% = 占满所有逻辑核），
     * 换算时必须乘总核数 —— 详见 `IResourceSample.cpuPercent` 的说明。
     */
    maxCpuCores: number;
    /** axios 默认超时（毫秒） */
    networkTimeoutMs: number;
    /** 监控采样间隔（毫秒） */
    watchdogIntervalMs: number;
}

/**
 * 默认限额。
 *
 * 取值依据（不是拍脑袋）：
 *   - `maxHeapMB = 256`：插件的典型负载是解析 HTML + cheerio 选择器，
 *     256 MB 足够；真需要更大（比如本地处理整张歌单）会在 OOM 时暴露出来，
 *     而不是悄悄吃掉主进程内存。
 *   - `maxRssMB = 512`：RSS 含堆外（V8 不回收的部分），给堆留一倍余量。
 *   - `maxCpuCores = 0.8`：等效满载核数上限（小于 1 核）。
 *     单线程 JS 死循环的上限就是满载一个核，阈值必须低于 1 才能抓到它；
 *     0.8 核（8 核机器上整机 10%）配合连续 2 次采样（约 4 秒），
 *     既能拦住死循环，又给正常的瞬时解析留余量。
 *   - `networkTimeoutMs = 15000`：与主进程 legacy 分支保持一致，
 *     避免「迁到子进程后行为变了」。
 *   - `watchdogIntervalMs = 2000`：采样太密会干扰正常负载，太疏会漏掉突发。
 */
export const DEFAULT_PLUGIN_PROCESS_LIMITS: IPluginProcessLimits = {
    maxHeapMB: 256,
    maxRssMB: 512,
    maxCpuCores: 0.8,
    networkTimeoutMs: 15_000,
    watchdogIntervalMs: 2_000,
};

/**
 * 由堆上限推导 V8 参数。
 *
 * `--max-old-space-size` 是 V8 的**老生代**上限；新生代默认较小，
 * 合起来的峰值大致是堆上限的 1.5 倍 —— 所以 RSS 上限给 2 倍。
 */
export function buildHeapExecArgv(maxHeapMB: number): string[] {
    const mb = Math.max(64, Math.floor(maxHeapMB || 0));
    return [`--max-old-space-size=${mb}`];
}

/**
 * 校验限额配置本身是否合理。
 *
 * 为什么要校验：这些值最终会变成 V8 参数与终止条件，
 * 配置写错（比如 maxCpuSeconds = 0）会让看门狗**立刻杀掉所有插件**。
 */
export function validateLimits(limits: IPluginProcessLimits): {
    ok: boolean;
    reason: string;
} {
    const problems: string[] = [];
    if (!Number.isFinite(limits.maxHeapMB) || limits.maxHeapMB < 64) {
        problems.push("maxHeapMB 至少 64");
    }
    if (!Number.isFinite(limits.maxRssMB) || limits.maxRssMB <= 0) {
        problems.push("maxRssMB 必须为正");
    }
    if (limits.maxRssMB < limits.maxHeapMB) {
        // RSS 必须大于堆上限，否则堆还没满就被 RSS 判据先杀掉
        problems.push("maxRssMB 不得小于 maxHeapMB");
    }
    if (!Number.isFinite(limits.maxCpuCores) || limits.maxCpuCores <= 0) {
        problems.push("maxCpuCores 必须为正");
    }
    if (!Number.isFinite(limits.networkTimeoutMs) || limits.networkTimeoutMs <= 0) {
        problems.push("networkTimeoutMs 必须为正");
    }
    if (
        !Number.isFinite(limits.watchdogIntervalMs) ||
        limits.watchdogIntervalMs < 500
    ) {
        problems.push("watchdogIntervalMs 至少 500");
    }
    return {
        ok: problems.length === 0,
        reason: problems.length ? problems.join("；") : "限额配置合理",
    };
}

/**
 * 一次资源采样的观测值（来自主进程侧的 `app.getAppMetrics()`）。
 *
 * 为什么采样在**主进程**做，而不在子进程内做：
 *   子进程内的看门狗（setInterval）**打断不了同步死循环** ——
 *   JS 单线程被死循环占满时，定时器根本没有机会执行。
 *   实测：装一个 `while(true)` 插件，子进程内看门狗完全没反应，
 *   只能等主进程侧的 RPC 超时（30s）。
 *
 * 主进程侧的监控不受插件阻塞影响 —— 它是另一个进程。
 */
export interface IResourceSample {
    /** 常驻内存（MB） */
    rssMB: number;
    /**
     * CPU 占用百分比（Electron / 任务管理器口径：**占整机 CPU 的百分比**）。
     *
     * ⚠️ 口径很关键：Windows 上 100% 是「占满所有逻辑核」，不是「占满一个核」。
     * 实测（2026-12-29，8 逻辑核机器）：一个死循环插件的
     * `percentCPUUsage` 是 **12.32%** —— 正好是 100/8，即**满载一个核**。
     * 按「一个核 = 100%」的直觉去读，会把它误判成「几乎没占 CPU」。
     *
     * 所以要换算成核数时必须乘以总核数：
     * `cores = percentCPUUsage × logicalCores / 100`
     */
    cpuPercent: number;
    /** 机器的逻辑核数（用于把整机百分比换算成核数） */
    logicalCores: number;
}

/** CPU 超限需连续命中的采样次数（避免瞬时解析尖峰误杀） */
export const DEFAULT_REQUIRED_CPU_STRIKES = 2;

/** 判定一次采样是否应当终止子进程 */
export function decideWatchdogAction(
    sample: IResourceSample,
    limits: IPluginProcessLimits,
    options?: {
        /** 此前连续 CPU 超限次数 */
        cpuStrikes?: number;
        /** 需要连续命中几次才终止（默认 1，监控器传 2） */
        requiredCpuStrikes?: number;
    },
): {
        action: "continue" | "terminate";
        reason: string;
        /** 触发的判据 */
        trigger?: "rss" | "cpu";
        /** 本轮结束后的连续 CPU 超限次数（供监控器累计） */
        cpuStrikes: number;
    } {
    if (!Number.isFinite(sample.rssMB) || sample.rssMB < 0) {
        // 采样值不可信时**不终止** —— 误杀比漏杀更糟
        return { action: "continue", reason: "RSS 采样值无效，不作判据", cpuStrikes: 0 };
    }
    if (sample.rssMB > limits.maxRssMB) {
        return {
            action: "terminate",
            reason: `常驻内存 ${sample.rssMB.toFixed(1)} MB 超过上限 ${limits.maxRssMB} MB`,
            trigger: "rss",
            cpuStrikes: 0,
        };
    }
    if (!Number.isFinite(sample.cpuPercent) || sample.cpuPercent < 0) {
        return { action: "continue", reason: "CPU 采样值无效，不作判据", cpuStrikes: 0 };
    }
    // 整机百分比 → 核数（100% = 占满所有核）
    const cores =
        (sample.cpuPercent * (sample.logicalCores || 1)) / 100;
    if (cores > limits.maxCpuCores) {
        const required = Math.max(1, options?.requiredCpuStrikes ?? 1);
        const strikes = (options?.cpuStrikes ?? 0) + 1;
        if (strikes < required) {
            return {
                action: "continue",
                reason: `CPU 超限第 ${strikes}/${required} 次采样，暂不终止`,
                trigger: "cpu",
                cpuStrikes: strikes,
            };
        }
        return {
            action: "terminate",
            reason: `CPU 占用 ${sample.cpuPercent.toFixed(1)}%（约 ${cores.toFixed(2)} 核 / 共 ${sample.logicalCores || 1} 核）连续 ${strikes} 次超过上限 ${limits.maxCpuCores} 核（疑似死循环）`,
            trigger: "cpu",
            cpuStrikes: strikes,
        };
    }
    return { action: "continue", reason: "资源占用在限额内", cpuStrikes: 0 };
}

/**
 * 判定一次请求是否超时。
 *
 * 超时值取「插件自己设的值」与「宿主上限」中的较小者：
 * 插件可以设更短（更严格），但**不能取消超时**（设 0 或 Infinity 都按宿主上限算）。
 *
 * 为什么不允许插件取消：取消超时等于给了插件一个「无限挂起」的通道 ——
 * 那正是我们要堵的洞。子进程是隔离边界，限额必须由宿主兜底。
 */
export function resolveRequestTimeout(
    pluginTimeoutMs: unknown,
    hostLimitMs: number,
): number {
    const host = Number.isFinite(hostLimitMs) && hostLimitMs > 0
        ? hostLimitMs
        : DEFAULT_PLUGIN_PROCESS_LIMITS.networkTimeoutMs;
    const t = Number(pluginTimeoutMs);
    if (!Number.isFinite(t) || t <= 0) {
        // 0 / Infinity / NaN / undefined → 用宿主上限
        return host;
    }
    return Math.min(t, host);
}
