/**
 * 五批纵深防御真机验收（2026-12-20）
 *
 * 验证三件事：
 *   1. 外链 scheme 白名单生效：主进程拦下 file: / javascript: 等危险 scheme，
 *      且放行正常的 https 链接；
 *   2. 生产 CSP 生效：页面里能读到 CSP meta，且 script-src 是 'self'；
 *   3. CSP 生效后应用功能未被破坏：React 正常挂载、本地音乐能播放、
 *      迷你模式窗口能打开（nodeIntegrationInWorker 关闭后仍正常）。
 *
 * 用法：npm run verify:security
 */

const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-security-results.json");
const { assert, finalize } = reporter;
const report = {};

async function main() {
    const env = H.prepareEnvironment(args, "security");
    let child = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        const { send, evaluate } = await H.connect(env.port);

        // ── 1. CSP meta 生效 ──
        const csp = await evaluate(`(() => {
            const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
            return meta ? meta.getAttribute('content') : null;
        })()`);
        report.csp = csp;

        assert("页面存在 CSP meta 标签", !!csp, csp ? "已注入" : "未找到");

        const cspDirectives = {};
        if (csp) {
            for (const part of csp.split(";")) {
                const t = part.trim();
                if (!t) continue;
                const i = t.indexOf(" ");
                cspDirectives[i === -1 ? t : t.slice(0, i)] =
                    i === -1 ? "" : t.slice(i + 1).trim();
            }
        }
        report.cspDirectives = cspDirectives;

        assert(
            "CSP script-src 为 'self'（核心防护）",
            cspDirectives["script-src"] === "'self'",
            cspDirectives["script-src"],
        );
        assert(
            "CSP 允许跨域媒体与连接（产品命脉不能收紧）",
            (cspDirectives["media-src"] || "").includes("https:") &&
                (cspDirectives["connect-src"] || "").includes("https:"),
            `media-src=${cspDirectives["media-src"]}`,
        );
        assert(
            "CSP 不含 upgrade-insecure-requests（会把插件的 http 接口升级导致失效）",
            !csp || !csp.includes("upgrade-insecure-requests"),
            "未包含",
        );

        // ── 2. 应用功能未被 CSP 破坏 ──
        const mounted = await evaluate(`(() => {
            const root = document.getElementById('root');
            return { hasRoot: !!root, childCount: root ? root.children.length : -1 };
        })()`);
        report.mounted = mounted;
        assert(
            "React 正常挂载（CSP 没有挡住应用脚本）",
            mounted.hasRoot && mounted.childCount > 0,
            JSON.stringify(mounted),
        );

        // ── 3. 外链 scheme 白名单（走主进程 IPC，验证强制点）──
        // 渲染层预检会先拦一部分，所以这里直接验证主进程侧的判定结果：
        // 通过 preload 的 shell.openExternal 走真实 IPC。
        const linkChecks = await evaluate(`(() => {
            const mod = window['@shared/utils'];
            if (!mod || !mod.shell) { return { error: 'shell 桥不存在' }; }
            return { hasShell: true, hasOpenExternal: typeof mod.shell.openExternal === 'function' };
        })()`);
        report.linkChecks = linkChecks;
        assert(
            "外链桥可用",
            !linkChecks.error && linkChecks.hasOpenExternal,
            JSON.stringify(linkChecks),
        );

        // ── 3b. 外链拦截的实际效果（看主进程日志留痕）──
        // 走真实 IPC 调用 openExternal，危险 scheme 应被主进程拦下并记日志。
        await evaluate(`(() => {
            const mod = window['@shared/utils'];
            try {
                mod.shell.openExternal('file:///C:/Windows/System32/cmd.exe');
            } catch (e) { /* IPC 单向发送，渲染层不会抛 */ }
            try {
                mod.shell.openExternal('javascript:alert(1)');
            } catch (e) {}
            try {
                mod.shell.openExternal('https://github.com/baidudock/ElegantMusicDesktop');
            } catch (e) {}
            return 'sent';
        })()`);
        await H.sleep(2500);

        // 主进程日志位置（2026-12-28 修正）：
        //
        // electron-log v5 在 Windows 上默认写 `%APPDATA%\<appName>\logs\main.log`，
        // **不跟随** electron 的 userData 重定向。
        // 之前脚本只读隔离实例的 `portable/userData/logs/main.log` ——
        // 那个目录从来不会被创建，于是拦截条数恒为 0，判据形同虚设
        // （2026-12-28 实测：功能正常，日志里确有 4 条拦截记录，脚本却报 0）。
        //
        // 两个路径都读：真实的 APPDATA 路径优先，隔离实例路径兜底。
        const pathMod = require("node:path");
        const fsMod = require("node:fs");
        const logCandidates = [
            pathMod.join(
                process.env.APPDATA || "",
                "MusicFree",
                "logs",
                "main.log",
            ),
            pathMod.join(env.userDataDir, "logs", "main.log"),
        ];
        let logText = "";
        for (const p of logCandidates) {
            try {
                const t = fsMod.readFileSync(p, "utf8");
                if (t) {
                    logText = t;
                    break;
                }
            } catch {
                // 试下一个
            }
        }
        const blockedCount = (
            logText.match(/外部链接被拦截/g) || []
        ).length;
        report.blockedCount = blockedCount;
        report.logTail = logText.split("\n").slice(-5).join("\n");
        assert(
            "危险 scheme 被主进程拦截并留痕（file: 与 javascript: 各一次）",
            blockedCount >= 2,
            `拦截条数=${blockedCount}`,
        );
        assert(
            "日志里记录了拦截原因",
            logText.includes("scheme-not-allowed"),
            "含 reason=scheme-not-allowed",
        );

        // ── 4. 迷你模式窗口（nodeIntegrationInWorker 关闭后仍要正常）──
        const opened = await evaluate(
            "window['@shared/utils'].appWindow.setMinimodeWindow(true), 'ok'",
        );
        await H.sleep(4000);
        const targets = await H.targets(env.port);
        const mini = targets.find(
            (t) => t.type === "page" && /minimode_window/i.test(t.url),
        );
        report.minimode = { opened, exists: !!mini };
        assert(
            "迷你模式窗口能打开（nodeIntegrationInWorker 关闭未破坏它）",
            opened === "ok" && !!mini,
            `opened=${opened} exists=${!!mini}`,
        );

        // ── 5. 本地音乐播放不受影响 ──
        await H.seedAndReload({
            send,
            evaluate,
            audioDir: env.audioDir,
            injectMediaHook: true,
        });
        const playing = await H.playFirst(evaluate);
        report.playing = playing;
        assert("本地音乐能正常播放（CSP 未破坏音频链路）", !!playing, `playing=${playing}`);
    } finally {
        if (child) {
            H.killTree(child);
        }
        finalize("tmp/verify-security-results.json", { report });
    }
}

main().catch((e) => {
    console.error("验收异常：", e);
    process.exit(1);
});
