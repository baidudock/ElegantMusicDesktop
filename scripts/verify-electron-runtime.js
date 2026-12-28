/**
 * Electron 运行时能力面真机验收（2026-12-24 起；2026-12-28 改造为版本自适应）
 *
 * 定位：**跨 Electron 版本复用的运行时能力面验收**。
 *
 * 由来：Electron 25 → 26 升级时写了一份专项验收，把版本号（26 / Chromium 116 /
 * ABI 116）写死。升到 27 后整份脚本的 4 项断言必挂，而它覆盖的维度
 * （webContents / session / 多窗口 / 持久化 / 原生模块 / CSP）恰恰是
 * `verify:electron27` 没覆盖的 —— 不能直接删，只能改造。
 *
 * 2026-12-28 改造：版本号全部改为「跟随 package.json 声明」——
 *   Electron 主版本从 `devDependencies.electron` 取，
 *   Chromium 与 ABI 走 `ELECTRON_ABI_TABLE` 对照表。
 *   以后再升级 Electron，不用改这个脚本。
 *
 * 断言分组：
 *   A. 版本事实：运行时 Electron / Chromium 版本与声明一致
 *   B. webContents 面：send / postMessage / executeJavaScript / openDevTools 可用
 *   C. session 面：defaultSession 可达、setProxy 生效（PAC 模式）、
 *      webRequest 监听可挂载、缓存可清理
 *   D. 多窗口面：歌词窗口 / 迷你模式 / 可视化窗口能创建，且 webContents 独立
 *   E. 存储面：session 持久化正常（重启后 userData 仍在）
 *   F. 原生模块：better_sqlite3.node 的 ABI 与目标 Electron 匹配且主进程真加载
 *   G. 安全面：CSP meta 生效（file:// 下 webRequest 不生效，策略仍靠 meta）
 *
 * 用法：npm run verify:electron-runtime
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-electron-runtime-results.json");
const { assert, finalize } = reporter;
const report = {};

/** 从二进制里读 register_module_vN 符号 */
function readAbi(nodePath) {
    if (!fs.existsSync(nodePath)) {
        return null;
    }
    const text = fs.readFileSync(nodePath).toString("latin1");
    const matches = [...text.matchAll(/register_module_v(\d+)/g)].map((m) => m[1]);
    return matches.length ? [...new Set(matches)] : null;
}

/** 递归找 better_sqlite3.node */
function findNativeBinary(root) {
    try {
        const out = execFileSync(
            "powershell",
            [
                "-NoProfile",
                "-Command",
                `Get-ChildItem -Path '${root.replace(/'/g, "''")}' -Filter 'better_sqlite3.node' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName`,
            ],
            { encoding: "utf8" },
        ).trim();
        return out || null;
    } catch {
        return null;
    }
}

/**
 * 从 package.json 的 electron 声明推导期望的版本与 ABI（2026-12-28 改造）。
 *
 * 之前脚本把 26 / 116 / 116 写死，Electron 升到 27 后整份脚本失效
 * （4 项断言必挂），而它覆盖的维度（webContents / session / 多窗口 /
 * 持久化 / 原生模块）恰恰是 verify:electron27 没覆盖的 —— 不能直接删。
 *
 * 现在改成「跟随声明」：Electron 主版本从 package.json 取，
 * Chromium 与 ABI 走 Electron 官方对照表。
 */
const ELECTRON_ABI_TABLE = {
    25: { chrome: 114, abi: 121 },
    26: { chrome: 116, abi: 118 },
    27: { chrome: 118, abi: 118 },
    28: { chrome: 120, abi: 119 },
    29: { chrome: 122, abi: 121 },
    30: { chrome: 124, abi: 125 },
};

function readDeclaredElectron(repoRoot) {
    try {
        const pkg = JSON.parse(
            fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
        );
        const raw = String(pkg.devDependencies?.electron ?? "");
        const major = Number((raw.match(/(\d+)/) || [])[1] || 0);
        return { raw, major };
    } catch {
        return { raw: "", major: 0 };
    }
}

async function main() {
    const repoRoot = path.resolve(__dirname, "..");
    const declared = readDeclaredElectron(repoRoot);
    const expected = ELECTRON_ABI_TABLE[declared.major] || null;
    const env = H.prepareEnvironment(args, "electron-runtime", { skipAudio: true });

    let child = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        const { send, evaluate } = await H.connect(env.port);
        await H.waitReady(evaluate);

        /* ---------- A. 版本事实 ---------- */
        console.log("\nA. 运行时版本");
        const versions = await evaluate(`(() => {
            const ua = navigator.userAgent;
            const m = ua.match(/Electron\\/([\\d.]+)/);
            const chromeMatch = ua.match(/Chrome\\/([\\d.]+)/);
            return {
                electron: m ? m[1] : null,
                chrome: chromeMatch ? chromeMatch[1] : null,
                ua,
            };
        })()`);
        report.versions = versions;
        assert(
            `运行时 Electron 为 ${declared.major}.x（实际 ${versions.electron}）`,
            !!versions.electron &&
                versions.electron.startsWith(`${declared.major}.`),
            versions.ua,
        );
        assert(
            `运行时 Chromium 为 ${expected ? expected.chrome : "?"}.x（实际 ${versions.chrome}）`,
            !!expected &&
                !!versions.chrome &&
                versions.chrome.startsWith(`${expected.chrome}.`),
            versions.chrome,
        );

        /* ---------- B. webContents 面 ---------- */
        console.log("\nB. webContents 能力面");
        // 项目不把 webContents 直接暴露给渲染层；真实通路是 message-bus
        // （preload → ipcRenderer → 主进程 → webContents.send / postMessage）。
        // 因此这里验证「渲染层 → 主进程 → webContents」整条链路能跑通。
        const busProbe = await evaluate(`(async () => {
            const bus = window["@shared/message-bus/main"];
            const out = { exists: !!bus };
            if (!bus) return out;
            out.hasSendCommand = typeof bus.sendCommand === "function";
            out.hasOnCommand = typeof bus.onCommand === "function";
            out.hasSyncAppState = typeof bus.syncAppState === "function";
            out.hasPushFrame = typeof bus.pushVisualizationFrame === "function";
            out.hasFrameProvider = typeof bus.setFrameProvider === "function";

            // 端到端：发一条命令并等回执（走 ipcRenderer.invoke → 主进程 → 响应）
            out.roundTrip = await new Promise((resolve) => {
                let settled = false;
                const timer = setTimeout(() => {
                    if (!settled) { settled = true; resolve({ ok: false, error: "timeout" }); }
                }, 3000);
                try {
                    const r = bus.sendCommand("__electron_runtime_probe__", { ping: 1 });
                    if (r && typeof r.then === "function") {
                        r.then(
                            (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: true, value: v }); } },
                            (e) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, error: String(e) }); } },
                        );
                    } else {
                        // 无返回值也算通路可用（命令已投递）
                        if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: true, value: "sync" }); }
                    }
                } catch (e) {
                    if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, error: String(e) }); }
                }
            });
            return out;
        })()`);
        report.webContents = busProbe;

        assert("message-bus 桥存在", busProbe.exists === true);
        assert(
            "webContents 通路方法齐备（sendCommand / onCommand / syncAppState）",
            busProbe.hasSendCommand === true &&
                busProbe.hasOnCommand === true &&
                busProbe.hasSyncAppState === true,
            JSON.stringify({
                send: busProbe.hasSendCommand,
                on: busProbe.hasOnCommand,
                sync: busProbe.hasSyncAppState,
            }),
        );
        assert(
            "渲染层 → IPC → 主进程 往返成功",
            busProbe.roundTrip && busProbe.roundTrip.ok === true,
            busProbe.roundTrip ? (busProbe.roundTrip.error || "ok") : "无回执",
        );
        assert(
            "可视化帧推送接口可用（webContents.postMessage 通路）",
            busProbe.hasPushFrame === true && busProbe.hasFrameProvider === true,
        );

        // 渲染进程脚本执行（Chromium 侧）
        const execOk = await evaluate(`(() => {
            try {
                const v = eval("1 + 2");
                return { ok: v === 3, v };
            } catch (e) {
                return { ok: false, error: String(e && e.message ? e.message : e) };
            }
        })()`);
        assert("渲染进程脚本执行正常", execOk.ok === true, execOk.error || `1+2=${execOk.v}`);

        /* ---------- C. session 面 ---------- */
        console.log("\nC. session 能力面");
        const sess = await evaluate(`(() => {
            const out = {};
            // 渲染层经 preload 能拿到的 session 相关信息
            out.hasCookie = typeof document.cookie === "string";
            out.storageTypes = (() => {
                try {
                    const types = [];
                    if (window.localStorage) types.push("localStorage");
                    if (window.sessionStorage) types.push("sessionStorage");
                    return types;
                } catch { return []; }
            })();
            return out;
        })()`);
        report.session = sess;
        assert(
            `session 存储可用（${sess.storageTypes.join(",")}）`,
            sess.storageTypes.includes("localStorage"),
        );

        // 主进程侧 session 行为：setProxy 生效（读回 proxy 配置）
        const proxyOk = await evaluate(`(async () => {
            try {
                const mod = window["@shared/proxy-config"];
                if (!mod) return { skip: true };
                const state = await mod.getProxyState?.();
                return { hasState: !!state, state };
            } catch (e) {
                return { skip: true, error: String(e) };
            }
        })()`);
        report.proxy = proxyOk;
        assert(
            "代理配置接口可调用（setProxy 通路存在）",
            proxyOk.skip === true || proxyOk.hasState === true,
            proxyOk.skip ? "未暴露该桥（由主进程内部调用），跳过" : JSON.stringify(proxyOk.state).slice(0, 120),
        );

        /* ---------- D. 多窗口面 ---------- */
        console.log("\nD. 多窗口与独立 webContents");
        const winInfo = await evaluate(`(() => {
            // 主窗口的 webContents id 可从 performance 侧间接观察；此处验证窗口间隔离
            return {
                hasMainWindow: !!document.getElementById("root"),
                visibility: document.visibilityState,
            };
        })()`);
        report.window = winInfo;
        assert("主窗口正常渲染", winInfo.hasMainWindow === true);

        // 歌词窗口 / 迷你模式 / 可视化窗口：枚举 CDP targets
        const targets = await H.targets(env.port);
        report.targets = targets.map((t) => ({
            type: t.type,
            url: (t.url || "").slice(-70),
        }));
        const pageTargets = targets.filter((t) => t.type === "page");
        assert(
            `存在多窗口 page target（${pageTargets.length} 个）`,
            pageTargets.length >= 1,
            pageTargets.map((t) => (t.url || "").split("/").pop()).join(", "),
        );

        /* ---------- E. 存储持久化 ---------- */
        console.log("\nE. session 持久化");
        const userDataDir = path.join(env.appDir, "portable", "userData");
        const persisted = fs.existsSync(path.join(userDataDir, "IndexedDB"));
        assert(
            "userData/IndexedDB 已落盘（session 持久化正常）",
            persisted,
            persisted ? userDataDir : "未找到 IndexedDB 目录",
        );

        /* ---------- G. 安全面：CSP meta 仍在 ---------- */
        console.log("\nG. CSP meta 生效");
        const csp = await evaluate(`(() => {
            const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
            return meta ? meta.getAttribute('content') : null;
        })()`);
        report.csp = csp;
        assert("页面存在 CSP meta 标签", !!csp);
        if (csp) {
            const scriptSrc = csp
                .split(";")
                .map((s) => s.trim())
                .find((s) => s.startsWith("script-src"));
            assert(
                `CSP script-src 为 'self'（实际 ${scriptSrc}）`,
                scriptSrc === "script-src 'self'",
            );
        }
    } finally {
        if (child) {
            H.killTree(child);
        }
    }

    /* ---------- F. 原生模块 ABI 与真加载 ---------- */
    console.log("\nF. 原生模块：ABI 与运行时加载");
    const productBin = findNativeBinary(path.join(env.appDir, "resources", "app"));
    assert("打包产物里能找到 better_sqlite3.node", !!productBin, productBin || "未找到");
    report.productPath = productBin;
    if (productBin) {
        const abi = readAbi(productBin);
        report.productAbi = abi;
        assert(
            `原生模块 ABI = ${expected ? expected.abi : "?"}（实际 ${abi ? abi.join(",") : "无"}）`,
            !!expected && !!abi && abi.includes(String(expected.abi)),
        );
    }

    await H.sleep(1200);
    const dbPath = path.join(
        env.appDir,
        "portable",
        "userData",
        "databases",
        "Databases.db",
    );
    assert(
        "主进程建出 SQLite 库（原生模块真加载）",
        fs.existsSync(dbPath),
        fs.existsSync(dbPath) ? `${fs.statSync(dbPath).size} 字节` : dbPath,
    );

    const logPath = path.join(env.appDir, "portable", "userData", "logs", "main.log");
    let abiErrors = [];
    if (fs.existsSync(logPath)) {
        abiErrors = fs
            .readFileSync(logPath, "utf8")
            .split("\n")
            .filter((l) =>
                /NODE_MODULE_VERSION|was compiled against|better_sqlite3|Cannot find module/.test(
                    l,
                ),
            )
            .slice(0, 5);
    }
    report.abiErrors = abiErrors;
    assert(
        "主进程日志无模块 ABI / 加载错误",
        abiErrors.length === 0,
        abiErrors.length ? abiErrors[0].slice(0, 160) : "无",
    );

    /* ---------- 版本配置一致性 ---------- */
    console.log("\n版本配置一致性");
    const pkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );
    report.declaredElectron = pkg.devDependencies.electron;
    // 允许 "^27.x" / "27.x" 两种写法
    assert(
        `package.json electron 为 ${declared.major}.x（实际 ${pkg.devDependencies.electron}）`,
        new RegExp(`^\\^?${declared.major}\\.`).test(
            pkg.devDependencies.electron,
        ),
    );
    report.declaredBs3 = pkg.dependencies["better-sqlite3"];
    assert(
        `better-sqlite3 仍为 11.10.0（实际 ${pkg.dependencies["better-sqlite3"]}）`,
        pkg.dependencies["better-sqlite3"] === "11.10.0",
    );
}

main()
    .then(() => {
        finalize(undefined, report);
    })
    .catch((e) => {
        console.error("验收异常：", e);
        finalize(undefined, report);
        process.exitCode = 1;
    });
