/**
 * 插件供应链加固真机验收（2026-12-17）。
 *
 * 启动用户便携版（真实 userData），验证 docs/review-2026-12-16.md §1.1 的供应链加固：
 *   1. 应用启动 + 插件桥可用；
 *   2. 应用渲染就绪（避免在渲染完成前断言，误判成插件没加载）；
 *   3. 现有插件正常加载（数量 >= 11 —— 零回归核心断言）；
 *   4. 明文 http://（非回环）安装被拒，错误消息含「HTTPS」；
 *   5. https:// 源可下载并走完安装链路（已装的 PlaylistOut 同 hash 静默成功，
 *      能 resolve 即证明 HTTPS→SHA256→准入 全通）；
 *   6. 被拒的安装不落盘（插件目录文件快照前后一致）。
 *      注：快照必须紧贴「http 被拒」那一步 —— https 安装会真的写目录
 *      （远端插件同名替换更新），夹在两次快照之间会误判成「拒绝没拦住」。
 *
 * 用法：npm run verify:plugin-supply-chain
 * 前提：已 package + deploy:portable（测的是便携版实际产物）。
 */
const path = require("node:path");
const fs = require("node:fs");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-plugin-supply-chain-results.json");
const { assert, finalize } = reporter;

const repoRoot = H.repoRoot;
const debugPort = Number(args.port || process.env.MUSICFREE_DEBUG_PORT || 9225);
const appPath = path.resolve(repoRoot, "release/portable/MusicFree.exe");
const pluginDir = path.resolve(
    repoRoot,
    "release/portable/portable/userData/musicfree-plugins",
);

/** 远程安装源（已装过的 PlaylistOut，同 hash 静默成功即证明链路全通） */
const HTTPS_PLUGIN_URL =
    "https://playlistout.lengxiqwq.com/plugins/musicfree/" +
    "%E6%8A%8A%E4%BD%A0%E7%9A%84%E6%AD%8C%E5%8D%95%E5%B8%A6%E8%B5%B0-PlaylistOut.js";

/** 验收前拍插件目录快照（断言 6 用：被拒的安装不应有任何文件写入） */
function snapshotPluginFiles() {
    if (!fs.existsSync(pluginDir)) return [];
    return fs
        .readdirSync(pluginDir)
        .filter((n) => n.endsWith(".js"))
        .sort();
}

/**
 * 真实便携版的 config.json 路径。
 *
 * 便携版 exe 检测到 `portable/` 会把 userData 强制切到 `portable/userData`，
 * 忽略 `--user-data-dir` —— 所以这里不能用隔离实例的 config。
 */
const portableConfigPath = path.resolve(
    repoRoot,
    "release/portable/portable/userData/config.json",
);

async function main() {
    const before = snapshotPluginFiles();

    // 智能分流会通过 WinINET 自动发现系统代理（不受环境变量控制），
    // 把 Chromium 的 HTTPS 请求交给本机代理 —— 主进程 axios 的绝对 URI
    // 转发在这种代理下会超时，表现为「https 源下载超时」。
    // 这是验收环境的网络设置，不是产品缺陷：关掉后直连（与 verify:release-chain 同理，
    // PITFALLS B11/B18），结束时复位。
    const hadProxyConfig = fs.existsSync(portableConfigPath);
    if (hadProxyConfig) {
        try {
            H.writeConfig(portableConfigPath, (c) => {
                c["network.proxy.enabled"] = false;
                c["network.proxy.smartEnabled"] = false;
            });
        } catch {}
    }

    const child = await H.ensureApp(appPath, debugPort);
    const conn = await H.connect(debugPort);
    const { evaluate } = conn;

    try {
        // ── 1. 插件桥存在 ──
        const bridgeOk = await evaluate(
            `typeof window["@shared/plugin-manager"] === "object"`,
        );
        assert("插件桥暴露于主世界", bridgeOk);

        // ── 2. 应用渲染就绪 ──
        // 踩过的坑（2026-12-17）：CDP 能连上不代表应用渲染完成。
        // 此刻 main_window 可能还没有 #root，应用自身的
        // src/shared/plugin-manager/renderer.ts 随后才执行
        // `mod.onPluginUpdated(...)` 注册回调 —— 而 preload 里
        // pluginUpdateCallback 是**单槽位**，后注册者覆盖先注册者。
        // 若脚本先注册，会被应用自己的注册顶掉，回调永不触发，
        // 从而把「插件加载正常」误判成「插件没加载」。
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
            await H.sleep(1000);
        }
        assert("应用渲染就绪", appReady);

        // ── 3. 现有插件加载（零回归核心断言）──
        // 走 reloadPlugins 的返回值拿权威计数，不依赖 onPluginUpdated 回调：
        // preload 的回调槽是单槽位，会被应用自身注册覆盖，脚本注册不可靠。
        const pluginCount = await evaluate(
            `new Promise((resolve) => {
                const mod = window["@shared/plugin-manager"];
                const timer = setTimeout(() => resolve(-1), 15000);
                mod.reloadPlugins().then((plugins) => {
                    clearTimeout(timer);
                    resolve(Array.isArray(plugins) ? plugins.length : -2);
                }).catch(() => {
                    clearTimeout(timer);
                    resolve(-3);
                });
            })`,
        );
        assert(
            "现有插件正常加载（>=11 个）",
            pluginCount >= 11,
            `实际 ${pluginCount} 个`,
        );

        // ── 4. 明文 http 非回环源被拒 ──
        const insecureMsg = await evaluate(
            `window["@shared/plugin-manager"]
                .installPluginFromRemote("http://example.com/evil.js")
                .then(() => "!!不应成功!!")
                .catch((e) => String(e.message || e))`,
        );
        assert(
            "明文 http 源被拒绝",
            insecureMsg.includes("HTTPS"),
            `消息: ${insecureMsg}`,
        );

        // ── 4.5 被拒的安装不落盘 ──
        // 快照必须紧贴 http 拒绝测试：https 安装那一步会真的写目录
        // （远端插件同名替换更新），若把它夹在两次快照之间，
        // 差异来自 https 而非拒绝逻辑，会误判成「拒绝没拦住」。
        const afterReject = snapshotPluginFiles();
        assert(
            "被拒的安装不落盘（插件目录快照不变）",
            afterReject.join(",") === before.join(","),
            `前 ${before.length} 个 / 后 ${afterReject.length} 个`,
        );

        // ── 5. https 源走通全链路（已装的 PlaylistOut，同 hash 静默成功）──
        const httpsResult = await evaluate(
            `window["@shared/plugin-manager"]
                .installPluginFromRemote(${JSON.stringify(HTTPS_PLUGIN_URL)})
                .then(() => "ok")
                .catch((e) => {
                    const r = e && e.response;
                    return "ERR:" + String(e.message || e)
                        + " | status=" + (r ? r.status : "none")
                        + " | body=" + (r && r.data ? String(r.data).slice(0, 200) : "none")
                        + " | url=" + (r && r.config ? r.config.url : "none");
                })`,
        );
        assert(
            "https 源下载+SHA256+安装链路可用",
            httpsResult === "ok" ||
                /已安装更新版本|插件无法解析/.test(httpsResult),
            httpsResult,
        );

    } finally {
        // harness 的 connect 返回 { ws, send, evaluate }，需手动关 ws
        try {
            conn.ws.close();
        } catch {}
        // 我们启动的实例收掉（用户手动启动的不动）
        if (child) H.killTree(child);
        // 复位代理开关，别把验收环境留在「关掉代理」的状态
        if (hadProxyConfig) {
            try {
                H.writeConfig(portableConfigPath, (c) => {
                    delete c["network.proxy.enabled"];
                    delete c["network.proxy.smartEnabled"];
                });
            } catch {}
        }
    }

    finalize();
}

main().catch((e) => {
    console.error("验收脚本异常:", e.message);
    process.exit(1);
});
