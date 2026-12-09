/**
 * 验证网页版的**部署目录布局**。
 *
 * 本机没装 Docker 时，靠这个脚本按 Dockerfile 的结构搭一份，
 * 用 Dockerfile 里那套环境变量把服务端跑起来，逐个接口验一遍。
 *
 * 覆盖的是 Dockerfile 里最容易出错的部分：
 * - 目录结构与相对路径（服务端按 `__dirname/../../themepacks` 找内置主题包）
 * - 环境变量（路径指向哪、前端产物读不读得到）
 * - 种子逻辑（内置插件 / 内置主题有没有被拷进数据目录）
 * - 运行期依赖（bundle 在 out/web-server/，node_modules 必须在它上面一层）
 *
 * 用法：
 *   node scripts/verify-web-deploy-layout.js            # 快：用仓库的 node_modules（junction）
 *   node scripts/verify-web-deploy-layout.js --prod-deps # 慢：只用生产依赖（= 镜像运行阶段）
 *   node scripts/verify-web-deploy-layout.js --prod-deps --npm-ci  # 慢 + 真跑 npm ci（要联网）
 *
 * --prod-deps 才是**镜像里真实发生的事**：Dockerfile 的运行阶段只装生产依赖，
 * 仓库里完整 node_modules 含 devDependencies，会把「某个包其实是 devDependency」
 * 这类问题藏起来（比如 electron：桌面版必需，网页版服务端用不上）。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const repo = path.resolve(__dirname, "..");
const sim = path.join(os.tmpdir(), "mf-web-deploy-sim");
const dataDir = path.join(sim, "data");
const port = Number(process.env.VERIFY_PORT || 8896);
/** 慢模式：真装生产依赖，跟 Dockerfile 运行阶段一致 */
const useProdDeps =
    process.argv.includes("--prod-deps") || process.env.VERIFY_PROD_DEPS === "1";
/** 慢模式下再叠加真跑 npm ci（默认走离线按锁文件拷贝，避免依赖网络） */
const useRealNpmCi =
    process.argv.includes("--npm-ci") || process.env.VERIFY_NPM_CI === "1";

/**
 * 按 package-lock.json 把**生产依赖**从仓库的 node_modules 搬进模拟目录。
 *
 * 锁文件里每个包都标了 dev:true（只被 devDependencies 依赖），
 * 把非 dev 的那些按锁文件给出的路径原样复制，得到的目录结构
 * 与 `npm ci --omit=dev` 一致。
 *
 * 跑的是同一个 lockfile 的另一份安装结果，所以不碰网络。
 */
function copyProdDepsFromLock() {
    const lock = JSON.parse(
        fs.readFileSync(path.join(repo, "package-lock.json"), "utf8"),
    );
    const packages = lock.packages || {};
    let count = 0;
    const missing = [];
    const skippedOptional = [];
    for (const [relPath, info] of Object.entries(packages)) {
        // 根条目（""）是项目自身，link 条目是 workspace 软链，都不用搬
        if (!relPath || info.link) continue;
        if (info.dev) continue;
        const from = path.join(repo, relPath);
        const to = path.join(sim, relPath);
        if (!fs.existsSync(from)) {
            // 可选依赖常常是平台专属的（比如 macOS 才有 fsevents），
            // 本机没装是正常的，Linux 镜像里也不会有
            if (info.optional || info.os || info.cpu) {
                skippedOptional.push(relPath);
                continue;
            }
            missing.push(relPath);
            continue;
        }
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true, dereference: true });
        count++;
    }
    if (skippedOptional.length) {
        console.log(
            `[verify] 跳过本机没有的可选依赖 ${skippedOptional.length} 个：${skippedOptional.join(", ")}`,
        );
    }
    if (missing.length) {
        console.error(
            `[verify] 仓库 node_modules 缺这些生产依赖（锁文件里有）：${missing.join(", ")}`,
        );
        console.error("[verify] 先跑一次 npm ci 再验证");
        process.exit(1);
    }
    return count;
}

function copyDir(from, to) {
    fs.cpSync(from, to, { recursive: true });
}

fs.rmSync(sim, { recursive: true, force: true });
fs.mkdirSync(path.join(sim, "out", "web-server"), { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

// ── 按 Dockerfile 的结构搭 ──
copyDir(path.join(repo, "out", "web-server"), path.join(sim, "out", "web-server"));
copyDir(path.join(repo, "web-dist"), path.join(sim, "web-dist"));
copyDir(path.join(repo, "res"), path.join(sim, "res"));
copyDir(path.join(repo, "themepacks"), path.join(sim, "themepacks"));
// 内置插件：镜像里是 `COPY deploy/plugins ./plugins`
copyDir(path.join(repo, "deploy", "plugins"), path.join(sim, "plugins"));

// 运行期依赖：服务端 bundle 把第三方包留成外部引用，
// node_modules 必须能从 bundle 往上找得到（镜像里是 /app/node_modules）
if (useProdDeps) {
    // 与 Dockerfile 运行阶段对齐：只装生产依赖。
    //
    // 默认走「离线按锁文件拷贝」：从 package-lock.json 里挑出所有非 dev 的包，
    // 按锁文件里的路径原样搬过来 —— 得到的目录结构等价于 `npm ci --omit=dev`，
    // 但不依赖网络（本机 npm 源偶尔 ECONNRESET）。
    //
    // 想跑真正的 npm 安装（CI / 有网环境）就加 --npm-ci。
    if (useRealNpmCi) {
        fs.copyFileSync(
            path.join(repo, "package.json"),
            path.join(sim, "package.json"),
        );
        fs.copyFileSync(
            path.join(repo, "package-lock.json"),
            path.join(sim, "package-lock.json"),
        );
        console.log("[verify] 慢模式：npm ci --omit=dev --ignore-scripts …");
        const install = spawnSync(
            "npm",
            [
                "ci",
                "--omit=dev",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--prefer-offline",
            ],
            { cwd: sim, stdio: "inherit", shell: process.platform === "win32" },
        );
        if (install.status !== 0) {
            console.error("[verify] 生产依赖安装失败，模拟中止");
            process.exit(1);
        }
    } else {
        const copied = copyProdDepsFromLock();
        console.log(`[verify] 慢模式：按锁文件离线拷贝生产依赖 ${copied} 个`);
    }
} else {
    fs.symlinkSync(
        path.join(repo, "node_modules"),
        path.join(sim, "node_modules"),
        "junction",
    );
}

const bundledPlugins = fs
    .readdirSync(path.join(sim, "plugins"))
    .filter((it) => it.endsWith(".js"));

console.log(`[verify] 模拟目录：${sim}`);
console.log(`[verify] 内置插件 ${bundledPlugins.length} 个`);

const child = spawn(
    "node",
    [path.join(sim, "out", "web-server", "index.js")],
    {
        cwd: sim,
        env: {
            ...process.env,
            NODE_ENV: "production",
            HOST: "127.0.0.1",
            PORT: String(port),
            MUSICFREE_WEB_ROOT: path.join(sim, "web-dist"),
            MUSICFREE_RES_PATH: path.join(sim, "res"),
            MUSICFREE_DATA_DIR: dataDir,
            MUSICFREE_BUILTIN_PLUGINS: path.join(sim, "plugins"),
            MUSICFREE_PROXY_ALLOWLIST: "music.126.net,gtimg.cn",
        },
        stdio: ["ignore", "pipe", "pipe"],
    },
);

let output = "";
child.stdout.on("data", (c) => (output += c.toString()));
child.stderr.on("data", (c) => (output += c.toString()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe(pathname, expectType) {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`);
    const body = await res.text();
    const type = res.headers.get("content-type") ?? "";
    return {
        ok: res.status === 200 && type.includes(expectType),
        status: res.status,
        type,
        length: body.length,
    };
}

/**
 * 等服务真正就绪后再探测。
 *
 * 服务端在初始化完成前，`/api/health` 会返回 503（这是刻意设计，见
 * src/server/index.ts 的 runtimeReady）。原先固定等 6 秒，机器负载高时
 * 初始化会超过 6 秒，导致健康检查假阴性 503、而随后所有 API 都正常。
 */
async function waitForReady(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    let lastStatus = null;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/health`);
            lastStatus = res.status;
            if (res.status === 200) {
                return { ready: true, status: lastStatus };
            }
        } catch {
            // 端口尚未监听，继续等
        }
        await sleep(200);
    }
    return { ready: false, status: lastStatus };
}

setTimeout(async () => {
    const ready = await waitForReady();
    console.log(
        `[verify] 服务就绪检查：${ready.ready ? "通过" : `超时（health=${ready.status}）`}`,
    );
    const cases = [
        ["/api/health", "application/json", "健康检查"],
        ["/", "text/html", "SPA 首页"],
        ["/manifest.json", "application/json", "PWA manifest"],
        ["/sw.js", "javascript", "Service Worker"],
        ["/icons/icon-192.png", "image/png", "PWA 图标"],
        ["/lang/zh-CN.json", "application/json", "语言包"],
        ["/api/theme/list", "application/json", "主题包列表"],
        ["/api/plugins", "application/json", "插件列表"],
    ];

    let failed = 0;
    for (const [pathname, type, desc] of cases) {
        try {
            const r = await probe(pathname, type);
            if (!r.ok) {
                failed++;
            }
            console.log(
                `[verify] ${r.ok ? "PASS" : "FAIL"} ${desc} ${pathname} → ${r.status} ${r.type} (${r.length}B)`,
            );
        } catch (e) {
            failed++;
            console.log(`[verify] FAIL ${desc} ${pathname} → ${e.message}`);
        }
    }

    // 内置插件播种
    const pluginDir = path.join(dataDir, "musicfree-plugins");
    const seeded = fs.existsSync(pluginDir) ? fs.readdirSync(pluginDir) : [];
    const pluginOk = seeded.length === bundledPlugins.length;
    if (!pluginOk) {
        failed++;
    }
    console.log(
        `[verify] ${pluginOk ? "PASS" : "FAIL"} 内置插件播种 → ${seeded.length}/${bundledPlugins.length}`,
    );

    // 内置主题播种（靠 __dirname/../../themepacks 解析）
    const themeDir = path.join(dataDir, "musicfree-themepacks");
    const themes = fs.existsSync(themeDir) ? fs.readdirSync(themeDir) : [];
    const themeOk = themes.length >= 3;
    if (!themeOk) {
        failed++;
    }
    console.log(
        `[verify] ${themeOk ? "PASS" : "FAIL"} 内置主题播种 → ${themes.join(", ")}`,
    );

    // ── 静态断言：bundle 的每个外部依赖都得在当前 node_modules 里解析得到 ──
    // 镜像里只有生产依赖，所以这一步直接对应「Docker 启动后会不会 MODULE_NOT_FOUND」
    const externals = collectExternals(
        path.join(sim, "out", "web-server", "index.js"),
    );
    const unresolved = [];
    for (const name of externals) {
        // electron 由服务端自带的替身接管（src/server/stubs/electron.ts），
        // bundle 里出现这个名字只是替身文件里的注释，不是真实 require
        if (STUBBED_EXTERNALS.has(name)) continue;
        try {
            require.resolve(name, { paths: [sim] });
        } catch {
            unresolved.push(name);
        }
    }
    if (unresolved.length) {
        failed++;
    }
    console.log(
        `[verify] ${
            unresolved.length ? "FAIL" : "PASS"
        } 运行期外部依赖可解析 → ${externals.length} 个` +
            (unresolved.length ? `，缺 ${unresolved.join(", ")}` : ""),
    );

    // 镜像里 --ignore-scripts 不编译原生模块，服务端不能依赖它们
    const nativeUsed = externals.filter((name) =>
        NATIVE_BUILD_EXTERNALS.has(name),
    );
    if (nativeUsed.length) {
        failed++;
    }
    console.log(
        `[verify] ${
            nativeUsed.length ? "FAIL" : "PASS"
        } 不依赖需编译的原生模块 → ${nativeUsed.length ? nativeUsed.join(", ") : "无"}`,
    );

    console.log("--- 服务端日志 ---");
    console.log(output.trim());

    try {
        child.kill();
    } catch {
        // 已经退出
    }
    // 等子进程真正退出，否则它还占着 node_modules 这个 junction，
    // 删目录会 EPERM
    await sleep(800);
    // junction 不能被 rmSync 递归删，先摘掉
    try {
        fs.unlinkSync(path.join(sim, "node_modules"));
    } catch {
        // 已经不在了（慢模式下是真实目录，会被整体删掉）
    }
    try {
        fs.rmSync(sim, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
        console.log(`[verify] 临时目录没删干净：${sim}`);
    }

    console.log(failed ? `\n[verify] ${failed} 项失败` : "\n[verify] 全部通过");
    process.exit(failed ? 1 : 0);
}, 6000);

/**
 * 这些包在服务端有自带的替身，不要求真的装在 node_modules 里。
 */
const STUBBED_EXTERNALS = new Set(["electron"]);

/**
 * 需要编译原生模块的包。
 *
 * 镜像里 `npm ci --ignore-scripts` 不会编译它们（slim 镜像没有工具链），
 * 装了也没有 .node 产物 —— 服务端一旦 require 它们就会在启动时炸。
 * 网页版用不到 sqlite（那套是死代码），图片处理也不走 sharp。
 */
const NATIVE_BUILD_EXTERNALS = new Set(["better-sqlite3", "sharp"]);

/**
 * 收集服务端 bundle 里**真实的**外部 require（排除注释里的字样与 Node 内置模块）。
 */
function collectExternals(bundlePath) {
    const src = fs.readFileSync(bundlePath, "utf8");
    const builtins = new Set(require("module").builtinModules);
    const names = new Set();
    const re = /require\(\s*["']([^"']+)["']\s*\)/g;
    let m;
    while ((m = re.exec(src)) !== null) {
        const name = m[1];
        // 相对路径 / 绝对路径 / 仓库内部别名 → 不是 npm 包
        if (name.startsWith(".") || path.isAbsolute(name)) continue;
        if (name.startsWith("@/") || name.startsWith("@shared/")) continue;
        const top = name.startsWith("@")
            ? name.split("/").slice(0, 2).join("/")
            : name.split("/")[0];
        if (builtins.has(top) || builtins.has(name)) continue;
        names.add(top);
    }
    return [...names].sort();
}
