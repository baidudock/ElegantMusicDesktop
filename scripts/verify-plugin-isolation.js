/**
 * 插件进程隔离真机验收（2026-12-28，D 阶段 M1）。
 *
 * 验证「插件代码不再在主进程执行」这一核心主张：
 *   1. 子进程状态通道可用；
 *   2. 至少 11 个插件走 utility 模式（子进程），critical 插件走 legacy；
 *   3. 子进程确实起来了（state = running），且方法列表已回传；
 *   4. **子进程内拿不到宿主对象** —— 这是隔离的实质：
 *      require('fs') / require('electron') / process.mainModule 全部不可用；
 *   5. 插件功能仍正常（搜索链路可用）；
 *   6. 逃逸审计结果不变（11 clean + 1 critical）；
 *   7. 主进程存活（隔离没把宿主拖垮）。
 *
 * 用法：npm run verify:plugin-isolation
 * 前提：已 package + deploy:portable（测的是便携版实际产物）。
 */
const path = require("node:path");
const fs = require("node:fs");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-plugin-isolation-results.json");
const { assert, finalize } = reporter;

const repoRoot = H.repoRoot;
const debugPort = Number(args.port || process.env.MUSICFREE_DEBUG_PORT || 9229);
const appPath = path.resolve(repoRoot, "release/portable/MusicFree.exe");

/**
 * 构造一个「探针插件」：它尝试拿宿主对象，把结果回报给验收脚本。
 *
 * 这个插件会**故意**尝试逃逸 —— 目的不是让它成功，而是验证它**失败**。
 * 探针源码写进 userData 目录后由验收脚本安装，走完整的子进程路径。
 */
const PROBE_PLUGIN_CODE = `
module.exports = {
    platform: "IsolationProbe",
    version: "1.0.0",
    async search(query, page, type) {
        return { isEnd: true, data: [] };
    },
    async getProbeReport() {
        const report = {
            requireFs: "not-called",
            requireElectron: "not-called",
            mainModule: "not-called",
            dynamicImport: "not-called",
            globalThisProbe: "not-called",
        };
        // 逐项尝试拿宿主对象；期望全部失败
        try {
            const fs = require("fs");
            report.requireFs = fs ? "GOT_FS" : "null";
        } catch (e) {
            report.requireFs = "blocked:" + String(e && e.message ? e.message : e);
        }
        try {
            const el = require("electron");
            report.requireElectron = el ? "GOT_ELECTRON" : "null";
        } catch (e) {
            report.requireElectron = "blocked:" + String(e && e.message ? e.message : e);
        }
        try {
            const pm = process.mainModule;
            report.mainModule = pm ? "GOT_MAIN_MODULE" : "undefined";
        } catch (e) {
            report.mainModule = "blocked:" + String(e && e.message ? e.message : e);
        }
        try {
            const m = require("module");
            const realFs = m && m._load ? m._load("fs") : null;
            report.dynamicImport = realFs ? "GOT_MODULE_LOAD" : "null";
        } catch (e) {
            report.dynamicImport = "blocked:" + String(e && e.message ? e.message : e);
        }
        try {
            report.globalThisProbe = typeof globalThis.__musicfreeGetClientProxyHeaders;
        } catch (e) {
            report.globalThisProbe = "blocked";
        }
        return report;
    },
};
`;

const probePluginPath = path.resolve(
    repoRoot,
    "release/portable/portable/userData/musicfree-plugins/__isolation_probe__.js",
);

async function main() {
    // 写入探针插件
    fs.writeFileSync(probePluginPath, PROBE_PLUGIN_CODE, "utf-8");

    const child = await H.ensureApp(appPath, debugPort);
    const conn = await H.connect(debugPort);
    const { evaluate } = conn;

    try {
        // 1. 子进程状态通道可用
        const hasChannel = await evaluate(
            `typeof window["@shared/plugin-manager"].getPluginProcesses === "function"`,
        );
        assert("getPluginProcesses 只读通道可用", hasChannel);

        // 2. 插件加载零回归
        const count = await evaluate(
            `window["@shared/plugin-manager"].reloadPlugins()
                .then((list) => Array.isArray(list) ? list.length : -1)
                .catch(() => -1)`,
        );
        assert("现有插件正常加载（零回归，>=11）", Number(count) >= 11, `数量=${count}`);

        // 3. 读取子进程状态
        const snapshot = await evaluate(
            `window["@shared/plugin-manager"].getPluginProcesses()
                .then((s) => s || {})
                .catch(() => ({}))`,
        );
        const modes = snapshot?.modes ?? [];
        const processes = snapshot?.processes ?? [];

        assert("子进程状态快照非空", Array.isArray(modes) && modes.length > 0,
            `模式条目=${modes?.length}`);

        // 4. 至少 11 个插件走 utility（子进程）模式
        const utilityModes = modes.filter((m) => m.mode === "utility");
        assert(
            "至少 11 个插件走子进程模式",
            utilityModes.length >= 11,
            `utility=${utilityModes.length} / 共 ${modes.length}`,
        );

        // 5. critical 插件走 legacy（不静默改变现网行为）
        const legacyModes = modes.filter((m) => m.mode === "legacy");
        assert(
            "存在 legacy 分支插件（critical 插件未迁移）",
            legacyModes.length >= 1,
            `legacy=${legacyModes.length}`,
        );
        const criticalLegacy = modes.filter(
            (m) => m.mode === "legacy" && (m.blockers || []).length > 0,
        );
        assert(
            "legacy 插件均有硬阻塞依赖（迁移判据正确）",
            criticalLegacy.length === legacyModes.length,
            `有阻塞的 legacy=${criticalLegacy.length} / legacy 总数=${legacyModes.length}`,
        );

        // 6. 子进程确实起来了且方法列表已回传
        const running = processes.filter((p) => p.state === "running");
        assert(
            "子进程已启动并处于 running 状态",
            running.length >= 1,
            `running=${running.length} / 子进程数=${processes.length}`,
        );
        const withMethods = modes.filter((m) => m.mode === "utility" && m.remoteMethods > 0);
        assert(
            "子进程回传了插件方法列表（supportedMethod 可用）",
            withMethods.length >= 11,
            `有方法列表的插件=${withMethods.length}`,
        );

        // 7. 安装探针插件 —— 走完整的子进程路径
        const installed = await evaluate(
            `window["@shared/plugin-manager"]
                .installPluginFromLocal(${JSON.stringify(probePluginPath)})
                .then(() => "ok")
                .catch((e) => "ERR:" + String(e && e.message ? e.message : e))`,
        );
        assert(
            "探针插件安装成功（走子进程路径）",
            installed === "ok" || /已安装/.test(String(installed)),
            installed,
        );

        // 8. 调用探针插件的方法，验证它拿不到宿主对象
        const probeResult = await evaluate(
            `window["@shared/plugin-manager"].callPluginMethod(
                { platform: "IsolationProbe", hash: undefined },
                "getProbeReport"
            ).then((r) => r || {})
             .catch((e) => ({ __error: String(e && e.message ? e.message : e) }))`,
        );
        const report = probeResult?.__error ? {} : probeResult;
        assert(
            "探针插件方法可调用（子进程 RPC 通路正常）",
            !probeResult?.__error,
            probeResult?.__error ?? "",
        );
        // 收紧：之前这里只判「没有 __error」，探针返回 {} 也会通过 ——
        // 那次就漏掉了「插件自定义方法调不通」的问题。
        assert(
            "探针插件返回了实际内容（非空对象）",
            probeResult &&
                typeof probeResult === "object" &&
                Object.keys(probeResult).length > 0,
            `实际返回=${JSON.stringify(probeResult)}`,
        );

        // 9. 核心断言：子进程内拿不到任何宿主对象
        assert(
            "子进程内 require('fs') 不可用",
            report.requireFs !== "GOT_FS",
            `requireFs=${report.requireFs}`,
        );
        assert(
            "子进程内 require('electron') 不可用",
            report.requireElectron !== "GOT_ELECTRON",
            `requireElectron=${report.requireElectron}`,
        );
        assert(
            "子进程内 process.mainModule 不可用",
            report.mainModule !== "GOT_MAIN_MODULE",
            `mainModule=${report.mainModule}`,
        );
        assert(
            "子进程内 Module._load 拿不到 fs",
            report.dynamicImport !== "GOT_MODULE_LOAD",
            `moduleLoad=${report.dynamicImport}`,
        );

        // 10. 探针插件应被判为 critical（它确实尝试逃逸）
        const auditAfter = await evaluate(
            `window["@shared/plugin-manager"].getLastInstallAudit()`,
        );
        assert(
            "探针插件被判 critical（逃逸特征识别正常）",
            auditAfter?.level === "critical",
            `实际=${auditAfter?.level}`,
        );

        // 11. 真实插件功能仍正常：走一个真实搜索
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
        assert(
            "真实插件调用链正常（子进程转发未破坏功能）",
            searchResult === "ok",
            searchResult,
        );

        // 12. 主进程存活（隔离没把宿主拖垮）
        const alive = await evaluate(`1 + 1`);
        assert("主进程存活（隔离未影响宿主）", alive === 2);
    } finally {
        try {
            conn.ws.close();
        } catch {}
        if (child) {
            H.killTree(child);
        }
        // 清掉探针插件，别留在用户目录里
        try {
            fs.rmSync(probePluginPath, { force: true });
        } catch {}
    }

    finalize();
}

main().catch((e) => {
    console.error("验收脚本异常:", e?.message || String(e));
    process.exit(1);
});
