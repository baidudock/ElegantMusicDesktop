/**
 * 插件执行边界风险审计真机验收（2026-12-23）。
 *
 * 验证「只告知、零破坏」的逃逸风险审计链路（escape-audit.pure.ts）：
 *   1. 插件桥暴露；
 *   2. 应用渲染就绪（CDP 连上 ≠ 渲染完成）；
 *   3. 现有插件正常加载（>= 11 —— 零回归核心断言，PlaylistOut 不被拦）；
 *   4. getLastInstallAudit 只读通道可用；
 *   5. 用 PlaylistOut 本地文件触发同 hash 静默安装（零网络、零写盘，
 *      但会写入 lastInstallAudit）；
 *   6. 审计结果为 critical，且命中 function-constructor / dynamic-import /
 *      process-main-module 三条真实逃逸路径；
 *   7. 三语 i18n 风险告知文案齐全。
 *
 * 用法：npm run verify:plugin-escape-audit
 * 前提：已 package + deploy:portable（测的是便携版实际产物）。
 */
const path = require("node:path");
const fs = require("node:fs");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-plugin-escape-audit-results.json");
const { assert, finalize } = reporter;

const repoRoot = H.repoRoot;
const debugPort = Number(args.port || process.env.MUSICFREE_DEBUG_PORT || 9225);
const appPath = path.resolve(repoRoot, "release/portable/MusicFree.exe");
const playlistOutPath = path.resolve(
    repoRoot,
    "release/portable/portable/userData/musicfree-plugins/K6sFXJk3NHdJ4cH9lxom_.js",
);

async function main() {
    // 7. 三语 i18n 静态检查（Node 侧）
    const i18nOk = ["zh-CN", "en-US", "zh-TW"].every((lang) => {
        const p = path.resolve(repoRoot, `res/lang/${lang}.json`);
        const data = JSON.parse(fs.readFileSync(p, "utf8"));
        return Boolean(data.plugin_management_page?.escape_audit_warning);
    });
    assert("三语 i18n 风险告知文案齐全", i18nOk);

    const child = await H.ensureApp(appPath, debugPort);
    const conn = await H.connect(debugPort);
    const { evaluate } = conn;

    try {
        // 1. 插件桥
        const bridgeOk = await evaluate(
            `typeof window["@shared/plugin-manager"] === "object"`,
        );
        assert("插件桥暴露于主世界", bridgeOk);

        // 2. 渲染就绪
        let appReady = false;
        for (let i = 0; i < 30; i++) {
            const ready = await evaluate(
                `(() => {
                    const root = document.getElementById("root");
                    return !!(root && root.children.length > 0
                        && document.body.innerText.length > 50);
                })()`,
            );
            if (ready) {
                appReady = true;
                break;
            }
            await new Promise((r) => setTimeout(r, 300));
        }
        assert("应用渲染就绪", appReady);

        // 3. 现有插件正常加载（零破坏）
        const count = await evaluate(
            `window["@shared/plugin-manager"].reloadPlugins()
                .then((list) => Array.isArray(list) ? list.length : -1)
                .catch(() => -1)`,
        );
        assert("现有插件正常加载（零回归，>=11）", Number(count) >= 11, `数量=${count}`);

        // 4. 只读审计通道
        const hasAudit = await evaluate(
            `typeof window["@shared/plugin-manager"].getLastInstallAudit === "function"`,
        );
        assert("getLastInstallAudit 只读通道可用", hasAudit);

        // 5. 用 PlaylistOut 本地文件触发同 hash 静默安装
        const installResult = await evaluate(
            `window["@shared/plugin-manager"]
                .installPluginFromLocal(${JSON.stringify(playlistOutPath)})
                .then(() => "ok")
                .catch((e) => "ERR:" + String(e.message || e))`,
        );
        assert(
            "PlaylistOut 同 hash 静默安装成功（零破坏、不写盘）",
            installResult === "ok",
            installResult,
        );

        // 6. 审计结果准确命中真实逃逸路径
        const audit = await evaluate(
            `window["@shared/plugin-manager"].getLastInstallAudit()`,
        );
        assert("审计结果存在", Boolean(audit && audit.level));
        assert("PlaylistOut 被判 critical", audit?.level === "critical", `实际=${audit?.level}`);
        const rules = (audit?.findings || []).map((f) => f.rule);
        for (const expected of [
            "function-constructor",
            "dynamic-import",
            "process-main-module",
        ]) {
            assert(
                `命中逃逸规则 ${expected}`,
                rules.includes(expected),
                `实际规则=${rules.join(",")}`,
            );
        }
    } finally {
        try {
            conn.ws.close();
        } catch {}
        if (child) H.killTree(child);
    }

    finalize();
}

main().catch((e) => {
    console.error("验收脚本异常:", e.message);
    process.exit(1);
});
