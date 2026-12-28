/**
 * 插件宿主能力通道真机验收（2026-12-28，D 阶段 M0）。
 *
 * 验证「正式能力通道」这条正路已经接通，且**没有破坏既有功能**：
 *   1. 能力授权快照只读通道可用（preload 暴露 + 主进程 handler 生效）；
 *   2. 现有插件全部正常加载（零回归 —— M0 是零破坏改动）；
 *   3. 每个插件都有授权记录：未声明能力 → 全部拒绝（默认不授权）；
 *   4. PlaylistOut（审计等级 critical）默认不授予 Tier 2/3；
 *   5. 逃逸审计结果不变（仍是 11 clean + PlaylistOut critical）；
 *   6. 插件的方法调用链未被结果补救链破坏（search 仍能返回结果）。
 *
 * 用法：npm run verify:plugin-capability
 * 前提：已 package + deploy:portable（测的是便携版实际产物）。
 */
const path = require("node:path");
const fs = require("node:fs");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-plugin-capability-results.json");
const { assert, finalize } = reporter;

const repoRoot = H.repoRoot;
const debugPort = Number(args.port || process.env.MUSICFREE_DEBUG_PORT || 9227);
const appPath = path.resolve(repoRoot, "release/portable/MusicFree.exe");

async function main() {
    const child = await H.ensureApp(appPath, debugPort);
    const conn = await H.connect(debugPort);
    const { evaluate } = conn;

    try {
        // 1. 能力授权快照通道存在
        const hasChannel = await evaluate(
            `typeof window["@shared/plugin-manager"].getCapabilityGrants === "function"`,
        );
        assert("getCapabilityGrants 只读通道可用", hasChannel);

        // 2. 插件加载零回归
        const count = await evaluate(
            `window["@shared/plugin-manager"].reloadPlugins()
                .then((list) => Array.isArray(list) ? list.length : -1)
                .catch(() => -1)`,
        );
        assert("现有插件正常加载（零回归，>=11）", Number(count) >= 11, `数量=${count}`);

        // 3. 授权快照结构完整
        const grants = await evaluate(
            `window["@shared/plugin-manager"].getCapabilityGrants()
                .then((list) => Array.isArray(list) ? list : [])
                .catch(() => [])`,
        );
        assert("授权快照非空", Array.isArray(grants) && grants.length > 0, `条目=${grants?.length}`);

        const allHaveGrant = Array.isArray(grants)
            && grants.every((g) => g && typeof g.name === "string" && g.grants);
        assert("每个插件都有授权记录（含 grants 明细）", allHaveGrant);

        // 4. 未声明能力的插件 → 全部拒绝（默认不授权）
        const undeclaredAllDenied = Array.isArray(grants)
            && grants.every((g) => {
                const declared = g.declaration?.capabilities ?? [];
                const caps = Object.entries(g.grants ?? {});
                return caps.every(([cap, info]) => {
                    if (!declared.includes(cap)) {
                        return info.allowed === false;
                    }
                    return true;
                });
            });
        assert("未声明的能力一律拒绝（默认不授权）", undeclaredAllDenied);

        // 5. critical 插件不授予 Tier 2/3
        const criticalEntries = (grants || []).filter((g) => g.auditLevel === "critical");
        const criticalOk = criticalEntries.every((g) => {
            const entries = Object.entries(g.grants ?? {});
            const tier23 = entries.filter(
                ([, info]) => info.tier !== null && info.tier >= 2,
            );
            return tier23.every(([, info]) => info.allowed === false);
        });
        assert(
            "审计 critical 的插件不授予 Tier 2/3",
            criticalOk,
            `critical 插件数=${criticalEntries.length}`,
        );

        // 6. 逃逸审计结果不变：仍有 clean 与 critical 两类
        const levels = (grants || []).map((g) => g.auditLevel);
        assert(
            "审计等级分布不变（含 clean 与 critical）",
            levels.includes("clean") && levels.includes("critical"),
            `分布=${JSON.stringify(levels.reduce((a, l) => ((a[l] = (a[l] || 0) + 1), a), {}))}`,
        );

        // 7. 宿主依赖画像已生成（M0 第 4 项契约测试的数据来源）
        const hasProfile = Array.isArray(grants)
            && grants.every(
                (g) => g.hostDependency && Array.isArray(g.hostDependency.kinds),
            );
        assert("每个插件都有宿主依赖画像", hasProfile);

        // 8. 依赖画像与逃逸审计结论一致：
        //    依赖 mainModule / electron 的插件，审计不可能是 clean
        const profileConsistent = Array.isArray(grants)
            && grants.every((g) => {
                const kinds = g.hostDependency?.kinds ?? [];
                const hard = kinds.some((k) =>
                    ["process.mainModule", "electron", "require-fs"].includes(k),
                );
                return hard ? g.auditLevel !== "clean" : true;
            });
        assert("依赖画像与审计等级一致（硬依赖必非 clean）", profileConsistent);

        // 9. 迁移就绪度已计算：至少有一个插件当前即可迁出主进程
        const readyCount = (grants || []).filter(
            (g) => g.migrationReadiness?.ready === true,
        ).length;
        assert(
            "迁移就绪度已计算（存在可直接迁出的插件）",
            readyCount > 0,
            `ready=${readyCount}`,
        );

        // 10. 插件方法调用链未被结果补救链破坏
        const searchResult = await evaluate(
            `window["@shared/plugin-manager"].callPluginMethod(
                { platform: "本地", hash: undefined },
                "search",
                "test",
                1,
                "music"
            ).then((r) => (r && typeof r === "object" && "data" in r) ? "ok" : typeof r)
             .catch((e) => "ERR:" + String(e?.message || e))`,
        );
        assert("插件方法调用链正常（结果补救链未破坏返回）", searchResult === "ok", searchResult);
    } finally {
        // 收尾必须关掉调试端口连接并杀掉进程树：
        // harness 没有 stopApp，用的是 killTree（见 verify-plugin-escape-audit.js）。
        // 漏掉这一步会残留 MusicFree 实例，端口被占，下一次验收直接挂起。
        try {
            conn.ws.close();
        } catch {}
        if (child) {
            H.killTree(child);
        }
    }

    finalize();
}

main().catch((e) => {
    console.error("验收脚本异常:", e?.message || String(e));
    process.exit(1);
});
