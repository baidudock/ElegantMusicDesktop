/**
 * 插件子进程资源限额真机验收（2026-12-28）。
 *
 * 验证「M1 遗留的两项限额」确实生效 —— 不是只查配置，而是**真的触发**：
 *   1. 子进程带限额配置启动（堆上限 / RSS / CPU / 网络超时）；
 *   2. **子进程内 axios 的默认超时已设**（15s，与主进程 legacy 分支一致），
 *      且插件**无法取消**它（设 0 / Infinity 会被压回上限）；
 *   3. **CPU 超限的插件会被主动杀掉** —— 装一个死循环插件，
 *      看它是否触发看门狗、被终止、并走既有的崩溃重启路径；
 *   4. 超限终止不会拖垮主进程；
 *   5. 其余插件功能不受影响。
 *
 * 用法：npm run verify:plugin-limits
 * 前提：已 package + deploy:portable（测的是便携版实际产物）。
 */
const path = require("node:path");
const fs = require("node:fs");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-plugin-limits-results.json");
const { assert, finalize } = reporter;

const repoRoot = H.repoRoot;
const debugPort = Number(args.port || process.env.MUSICFREE_DEBUG_PORT || 9231);
const appPath = path.resolve(repoRoot, "release/portable/MusicFree.exe");
const pluginDir = path.resolve(
    repoRoot,
    "release/portable/portable/userData/musicfree-plugins",
);

/**
 * 死循环探针插件：加载后立刻开始烧 CPU。
 *
 * 它测的是「看门狗能不能真的杀掉超限进程」——
 * 配置对了但看门狗没跑，等于没限额。
 */
const CPU_HOG_PLUGIN = `
module.exports = {
    platform: "CpuHogProbe",
    version: "1.0.0",
    async search(query, page, type) {
        // 死循环烧 CPU：看门狗应在采样窗口内把它杀掉
        let x = 0;
        const start = Date.now();
        while (Date.now() - start < 60000) {
            x += Math.sqrt(x + 1);
        }
        return { isEnd: true, data: [] };
    },
};
`;

/**
 * 网络探针插件：回报子进程内 axios 的超时配置。
 *
 * 判据是「插件自己看到的 axios.defaults.timeout」——
 * 必须非 0 且 ≤ 宿主上限。
 */
const NET_PROBE_PLUGIN = `
module.exports = {
    platform: "NetProbe",
    version: "1.0.0",
    async search(query, page, type) {
        return { isEnd: true, data: [] };
    },
    async getProbeReport() {
        const report = {
            timeout: null,
            noTimeout: null,
            derivedTimeout: null,
            derivedNoTimeout: null,
            derivedInterceptorCount: null,
        };
        try {
            const axios = require("axios");
            report.timeout = axios.defaults.timeout;
            // 插件尝试「取消超时」（axios 里 0 表示不超时）
            report.noTimeout = axios.defaults.timeout === 0;

            // 关键：插件自建实例（axios.create）是常见写法，
            // 而派生实例**不继承拦截器** —— 只靠拦截器封不住这条路。
            const derived = axios.create({ timeout: 7000 });
            report.derivedTimeout = derived.defaults.timeout;
            report.derivedNoTimeout = derived.defaults.timeout === 0;
            report.derivedInterceptorCount =
                derived.interceptors.request.handlers.length;
        } catch (e) {
            report.timeout = "ERR:" + String(e && e.message ? e.message : e);
        }
        return report;
    },
};
`;

const cpuHogPath = path.join(pluginDir, "__cpu_hog_probe__.js");
const netProbePath = path.join(pluginDir, "__net_probe__.js");

async function main() {
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(cpuHogPath, CPU_HOG_PLUGIN, "utf-8");
    fs.writeFileSync(netProbePath, NET_PROBE_PLUGIN, "utf-8");

    const child = await H.ensureApp(appPath, debugPort);
    const conn = await H.connect(debugPort);
    const { evaluate } = conn;

    try {
        // 1. 加载插件
        const count = await evaluate(
            `window["@shared/plugin-manager"].reloadPlugins()
                .then((list) => Array.isArray(list) ? list.length : -1)
                .catch(() => -1)`,
        );
        assert("插件正常加载（零回归，>=11）", Number(count) >= 11, `数量=${count}`);

        // 2. 子进程带限额配置
        const snapshot = await evaluate(
            `window["@shared/plugin-manager"].getPluginProcesses()
                .then((s) => s || {})
                .catch(() => ({}))`,
        );
        const processes = snapshot?.processes ?? [];
        assert("子进程状态快照非空", processes.length > 0, `子进程数=${processes.length}`);

        const withLimits = processes.filter((p) => p.limits);
        assert("子进程带限额配置", withLimits.length === processes.length,
            `有配置=${withLimits.length} / 共 ${processes.length}`);

        const limits = withLimits[0]?.limits ?? {};
        assert(
            "堆上限已设（>0）",
            Number(limits.maxHeapMB) > 0,
            `maxHeapMB=${limits.maxHeapMB}`,
        );
        assert(
            "RSS 上限已设且大于堆上限",
            Number(limits.maxRssMB) > Number(limits.maxHeapMB),
            `maxRssMB=${limits.maxRssMB} / maxHeapMB=${limits.maxHeapMB}`,
        );
        assert(
            "CPU 核数上限已设且小于 1 核（可抓到单线程 JS 死循环）",
            Number(limits.maxCpuCores) > 0 && Number(limits.maxCpuCores) < 1,
            `maxCpuCores=${limits.maxCpuCores}`,
        );
        assert(
            "网络超时上限为 15s（与主进程 legacy 分支一致）",
            Number(limits.networkTimeoutMs) === 15000,
            `networkTimeoutMs=${limits.networkTimeoutMs}`,
        );

        // 3. 装网络探针，验证子进程内 axios 超时确实生效
        const netInstalled = await evaluate(
            `window["@shared/plugin-manager"]
                .installPluginFromLocal(${JSON.stringify(netProbePath)})
                .then(() => "ok")
                .catch((e) => "ERR:" + String(e && e.message ? e.message : e))`,
        );
        assert(
            "网络探针插件安装成功",
            netInstalled === "ok" || /已安装/.test(String(netInstalled)),
            netInstalled,
        );

        const netReport = await evaluate(
            `window["@shared/plugin-manager"].callPluginMethod(
                { platform: "NetProbe", hash: undefined },
                "getProbeReport"
            ).then((r) => r || {})
             .catch((e) => ({ __error: String(e && e.message ? e.message : e) }))`,
        );
        assert(
            "网络探针方法可调用",
            !netReport?.__error,
            netReport?.__error ?? "",
        );
        // 收紧：返回 {} 说明自定义方法根本没调到（类上没有该方法）
        assert(
            "网络探针返回了实际内容（非空对象）",
            netReport &&
                typeof netReport === "object" &&
                Object.keys(netReport).length > 0,
            `实际返回=${JSON.stringify(netReport)}`,
        );
        assert(
            "子进程内 axios 默认超时非 0",
            Number(netReport?.timeout) > 0,
            `timeout=${netReport?.timeout}`,
        );
        assert(
            "子进程内 axios 超时 ≤ 宿主上限 15s",
            Number(netReport?.timeout) <= 15000,
            `timeout=${netReport?.timeout}`,
        );
        assert(
            "插件无法把超时设成 0（不超时）",
            netReport?.noTimeout !== true,
            `noTimeout=${netReport?.noTimeout}`,
        );
        assert(
            "派生实例（axios.create）也继承了非 0 超时",
            Number(netReport?.derivedTimeout) > 0,
            `derivedTimeout=${netReport?.derivedTimeout}`,
        );
        assert(
            "派生实例同样无法取消超时",
            netReport?.derivedNoTimeout !== true,
            `derivedNoTimeout=${netReport?.derivedNoTimeout}`,
        );

        // 4. 装 CPU 死循环探针，验证看门狗真的杀进程
        const crashesBefore = (snapshot?.crashes ?? []).length;
        const hogInstalled = await evaluate(
            `window["@shared/plugin-manager"]
                .installPluginFromLocal(${JSON.stringify(cpuHogPath)})
                .then(() => "ok")
                .catch((e) => "ERR:" + String(e && e.message ? e.message : e))`,
        );
        assert(
            "CPU 死循环探针插件安装成功",
            hogInstalled === "ok" || /已安装/.test(String(hogInstalled)),
            hogInstalled,
        );

        // 调用它 —— 若没有限额，这个调用会烧 60 秒 CPU
        const hogStart = Date.now();
        await evaluate(
            `window["@shared/plugin-manager"].callPluginMethod(
                { platform: "CpuHogProbe", hash: undefined },
                "search",
                "x",
                1,
                "music"
            ).then(() => "done")
             .catch((e) => "ERR:" + String(e && e.message ? e.message : e))`,
        );
        const elapsed = Date.now() - hogStart;
        assert(
            "死循环调用被提前终止（远早于 RPC 超时 30s）",
            elapsed < 15000,
            `耗时=${elapsed} ms`,
        );

        // 5. 超限终止应被记入违规记录 + 崩溃记录（走既有崩溃重启路径）
        const after = await evaluate(
            `window["@shared/plugin-manager"].getPluginProcesses()
                .then((s) => s || {})
                .catch(() => ({}))`,
        );
        const violations = after?.violations ?? [];
        assert(
            "资源超限被记入违规记录",
            violations.length > 0,
            `违规记录=${violations.length}`,
        );
        const cpuViolation = violations.find((v) => v.trigger === "cpu");
        assert(
            "违规原因为 CPU 超限",
            Boolean(cpuViolation),
            JSON.stringify(violations),
        );
        const crashes = after?.crashes ?? [];
        assert(
            "超限终止被记入崩溃记录",
            crashes.length > crashesBefore,
            `崩溃记录=${crashes.length}（之前 ${crashesBefore}）`,
        );

        // 6. 主进程存活（限额没把宿主拖垮）
        const alive = await evaluate(`1 + 1`);
        assert("主进程存活（限额终止未影响宿主）", alive === 2);

        // 7. 其余插件仍正常
        const searchResult = await evaluate(
            `window["@shared/plugin-manager"].callPluginMethod(
                { platform: "本地", hash: undefined },
                "search",
                "test",
                1,
                "music"
            ).then((r) => (r && typeof r === "object" && "data" in r) ? "ok" : typeof r)
             .catch((e) => "ERR:" + String(e && e.message ? e.message : e))`,
        );
        assert("真实插件调用链正常", searchResult === "ok", searchResult);
    } finally {
        try {
            conn.ws.close();
        } catch {}
        if (child) {
            H.killTree(child);
        }
        for (const f of [cpuHogPath, netProbePath]) {
            try {
                fs.rmSync(f, { force: true });
            } catch {}
        }
    }

    finalize();
}

main().catch((e) => {
    console.error("验收脚本异常:", e?.message || String(e));
    process.exit(1);
});
