#!/usr/bin/env node
/**
 * ElegantMusic 分阶段发版脚本。
 *
 * 用法：
 *   node scripts/release.js <阶段> [选项]
 *   npm run release -- <阶段> [选项]
 *
 * 阶段（与 docs/release-pipeline.md 的六阶段一一对应）：
 *   status                     只读：版本、tag、工作区、本地资产、线上 Release 状态
 *   check                      阶段0：静态验收 + 运行实例/用户数据检查
 *   bump   --version <v>       阶段1：四处版本 bump（--version 必填）
 *   build                      阶段2：打包 + 部署便携版 + 产物校验
 *   assets                     阶段3：payload + 双安装器 + stub 入库 + SHA 写回
 *   commit [--message <m>]     阶段4：提交已暂存改动 + tag + push（触发 CI）
 *   finalize [--notes <f>]     阶段5：补资产 + 取 digest + 中文正文 + version.json
 *   verify [--from <v>]        阶段6：发布链 12/12 真机验收
 *
 * 全局选项：
 *   --dry-run     只打印将要执行的命令/改动，不落盘、不联网、不确认
 *   --yes         跳过所有交互确认（仅在已人工复核后使用）
 *   --version <v> 版本号，格式 1.0.0-beta.N，必须大于当前版本
 *   --notes <f>   中文正文文件，默认 tmp/release-notes-<version>.md
 *   --message <m> commit 信息，默认 fix(release): 发布 <version>
 *   --from <v>    verify 的旧版本号，默认当前 beta - 1
 *
 * 安全护栏：
 *   1. 线上操作（push / tag / gh release）默认逐项交互确认，需输入 yes；
 *   2. 脚本从不执行 git add -A / git add . —— 工作区里可能有用户自己的
 *      导出歌单或图片，bump / assets 只精确 git add 自己改过的文件；
 *   3. commit 阶段只提交「已暂存」的内容，未暂存的源码改动由维护者自行 add；
 *   4. 所有写操作都校验版本号格式与递增；check 阶段若发现运行中的实例直接失败
 *      （打包会 EBUSY，部署会 robocopy 占用）；
 *   5. --dry-run 下所有外部命令都只打印不执行，可用于演练整条链路。
 *
 * 其它约定见 docs/release-pipeline.md；踩坑见 .workbuddy/memory/PITFALLS.md。
 */
/* eslint-disable @typescript-eslint/no-require-imports */

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const readline = require("node:readline");

const ROOT = path.resolve(__dirname, "..");
const REPO = "baidudock/ElegantMusicDesktop";
const TAG_PREFIX = "mf-v";
const VERSION_RE = /^\d+\.\d+\.\d+-beta\.\d+$/;

const P = {
    pkg: path.join(ROOT, "package.json"),
    portablePkg: path.join(ROOT, "release/portable/resources/app/package.json"),
    versionJson: path.join(ROOT, "release/version.json"),
    issOnline: path.join(ROOT, "release/installer/build-online-installer.iss"),
    issOffline: path.join(ROOT, "release/installer/build-offline-installer.iss"),
    installerDir: path.join(ROOT, "release/installer"),
    sevenZip: path.join(ROOT, "release/installer/7z/7zr.exe"),
    outApp: path.join(ROOT, "out/MusicFree-win32-x64"),
    outInstaller: path.join(ROOT, "out/installer"),
    payload: path.join(ROOT, "tmp/MusicFree-payload.7z"),
    userData: path.join(ROOT, "release/portable/portable/userData"),
    portableLogo: path.join(ROOT, "release/portable/resources/res/logo.png"),
    logo: path.join(ROOT, "res/logo.png"),
};

// ---------------------------------------------------------------- 参数与状态

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : null;

function getOpt(name) {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : null;
}
function hasFlag(name) {
    return argv.includes(`--${name}`);
}

const state = {
    dryRun: hasFlag("dry-run"),
    yes: hasFlag("yes"),
};

function fail(msg) {
    throw new Error(msg);
}
function info(msg) {
    console.log(msg);
}
function step(title) {
    console.log(`\n${"=".repeat(64)}\n  ${title}\n${"=".repeat(64)}`);
}
function rel(p) {
    return path.relative(ROOT, p).replace(/\\/g, "/");
}

// ---------------------------------------------------------------- 子进程工具

/** gh 走 API，必须清掉代理环境变量（PITFALLS B25） */
function cleanProxyEnv() {
    const env = { ...process.env };
    for (const k of [
        "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
        "ALL_PROXY", "all_proxy",
    ]) {
        delete env[k];
    }
    return env;
}

/** 真机/打包前必须删掉宿主注入的 ELECTRON_RUN_AS_NODE 与 NODE_OPTIONS（B33） */
function cleanElectronEnv(extra = {}) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    return { ...env, ...extra };
}

/** git 统一带 sslBackend 参数，绕开本机 schannel missing close_notify（B25） */
function gitArgs(args) {
    return ["-c", "http.sslBackend=openssl", "-c", "http.version=HTTP/1.1", ...args];
}

/**
 * 执行一条命令。dry-run 下只打印。
 * @returns {string} stdout
 */
function run(label, cmd, args, opts = {}) {
    const {
        cwd = ROOT, env = process.env, allowFailure = false, quiet = false,
    } = opts;
    const shown = `${cmd} ${args.join(" ")}`;
    if (!quiet) {
        console.log(`\n> ${shown}${cwd !== ROOT ? `   [cwd=${rel(cwd)}]` : ""}`);
    }
    if (state.dryRun) {
        console.log("  (dry-run，未执行)");
        return "";
    }
    const spawnOpts = {
        cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    };
    let r = spawnSync(cmd, args, spawnOpts);
    // Windows 上 npm/npx 是 .cmd 脚本，spawnSync 不带 shell 时找不到（ENOENT）。
    // 仅在这类命令上回退到 shell；git/gh 能直接找到，保持原样以避开 jq 表达式转义问题。
    if (r.error && (r.error.code === "ENOENT") && /^(npm|npx|pnpm|yarn|tasklist)$/i.test(cmd)) {
        r = spawnSync(cmd, args, { ...spawnOpts, shell: true });
    }
    if (r.error) {
        fail(`${label} 无法执行：${r.error.message}`);
    }
    if (r.status !== 0 && !allowFailure) {
        fail(`${label} 失败（退出码 ${r.status}）：\n${r.stderr || r.stdout || ""}`.slice(0, 4000));
    }
    return (r.stdout || "") + (r.stderr || "");
}

/** gh 命令：清代理 + 显式 -R */
function gh(apiPath, jq) {
    const args = ["api", apiPath];
    if (jq) args.push("--jq", jq);
    return run("gh api", "gh", args, { env: cleanProxyEnv(), quiet: true }).trim();
}

async function confirm(prompt) {
    if (state.dryRun || state.yes) {
        info(`  [自动确认] ${prompt}`);
        return true;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise((resolve) => {
        rl.question(`${prompt}\n  输入 yes 继续，其它任意输入取消：`, resolve);
    });
    rl.close();
    if (answer.trim().toLowerCase() !== "yes") {
        fail("用户取消");
    }
    return true;
}

// ---------------------------------------------------------------- 版本与文件

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, "utf8"));
}
function readText(file) {
    return fs.readFileSync(file, "utf8");
}
function writeText(file, text) {
    if (state.dryRun) {
        console.log(`  (dry-run) 将写入 ${rel(file)}（${text.length} 字符）`);
        return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}
function currentVersion() {
    return readJson(P.pkg).version;
}
function requireVersion() {
    const v = getOpt("version");
    if (!v) fail("缺少 --version <v>，例如 --version 1.0.0-beta.23");
    if (!VERSION_RE.test(v)) fail(`版本号格式不对：${v}，应为 1.0.0-beta.N`);
    return v;
}
function betaNumber(v) {
    const m = /-beta\.(\d+)$/.exec(v);
    return m ? Number(m[1]) : null;
}
function assertNewer(oldV, newV) {
    const a = betaNumber(oldV);
    const b = betaNumber(newV);
    if (a === null || b === null) fail(`无法比较版本：${oldV} → ${newV}`);
    if (b <= a) fail(`新版本 ${newV} 必须大于当前版本 ${oldV}`);
}
function sha256(file) {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function replaceOnce(text, re, replacement, label) {
    if (!re.test(text)) fail(`在 ${label} 里没找到待替换内容（正则 ${re}）`);
    return text.replace(re, replacement);
}

// ---------------------------------------------------------------- 阶段实现

function stageStatus() {
    step("状态总览");
    const versions = {
        "package.json": readJson(P.pkg).version,
        "portable package.json": readJson(P.portablePkg).version,
        "version.json": readJson(P.versionJson).version,
    };
    for (const [k, v] of Object.entries(versions)) info(`  ${k}: ${v}`);

    info("\n[git]");
    info("  HEAD          " + run("git", "git", ["rev-parse", "--short", "HEAD"], { quiet: true }).trim());
    info("  origin/master " + run("git", "git", ["rev-parse", "--short", "origin/master"], { quiet: true, allowFailure: true }).trim());
    const tags = run("git", "git", ["tag", "-l", `${TAG_PREFIX}*`, "--sort=-version:refname"], { quiet: true })
        .trim().split("\n").filter(Boolean).slice(0, 5);
    info("  最近 tag      " + (tags.join(", ") || "(无)"));
    const st = run("git", "git", ["status", "--short"], { quiet: true }).trim();
    info("  工作区        " + (st ? `\n${st}` : "干净"));

    info("\n[本地资产]");
    const assets = [
        P.payload,
        path.join(P.outInstaller, `MusicFreeSetup-${versions["package.json"]}.exe`),
        path.join(P.installerDir, `MusicFreeSetup-Online-${versions["package.json"]}.exe`),
    ];
    for (const f of assets) {
        info(`  ${fs.existsSync(f) ? sha256(f) : "(缺失)"}  ${rel(f)}`);
    }
    info(`  userData      ${fs.existsSync(P.userData) ? "存在" : "缺失（危险）"} ${rel(P.userData)}`);

    info("\n[线上 Release]");
    try {
        const tag = `${TAG_PREFIX}${versions["package.json"]}`;
        const line = gh(
            `repos/${REPO}/releases/tags/${tag}`,
            ".assets[] | \"\\(.name)  \\(.digest)\"",
        );
        info(line || "(无资产)");
    } catch (e) {
        info(`  查询失败：${e.message.split("\n")[0]}`);
    }
    info("\n只读阶段，未做任何改动。");
}

function stageCheck() {
    step("阶段 0：前置检查与静态验收");
    const v = currentVersion();
    if (!VERSION_RE.test(v)) fail(`当前版本号格式异常：${v}`);

    info("\n[0.1] 运行实例检查");
    const tl = run("tasklist", "tasklist", ["/FI", "IMAGENAME eq MusicFree.exe"], {
        allowFailure: true, quiet: true,
    });
    if (/MusicFree\.exe/i.test(tl)) {
        fail("仍有 MusicFree.exe 在运行，打包会 EBUSY、部署会 robocopy 占用。请先关闭全部实例（含从 out/ 启动的）。");
    }
    info("  OK：无运行实例");

    if (!fs.existsSync(P.userData)) fail(`用户数据目录缺失：${rel(P.userData)}，不要继续`);
    info(`  OK：userData 存在（${(fs.readdirSync(P.userData).length)} 项）`);

    info("\n[0.2] 静态验收");
    run("tsc", "npx", ["tsc", "--noEmit"], { env: cleanElectronEnv() });
    const testOut = run("npm test", "npm", ["test"], { env: cleanElectronEnv() });
    const failN = /^# fail (\d+)/m.exec(testOut);
    const cancelN = /^# cancelled (\d+)/m.exec(testOut);
    if (failN && Number(failN[1]) !== 0) fail(`单测 # fail = ${failN[1]}`);
    if (cancelN && Number(cancelN[1]) !== 0) fail(`单测 # cancelled = ${cancelN[1]}（只看 pass 会漏掉被取消的测试）`);
    info("  单测 fail / cancelled 均为 0");
    run("conventions", "npm", ["run", "verify:conventions"], { env: cleanElectronEnv() });
    run("eslint", "npx", ["eslint", "./src", "--no-fix"], { env: cleanElectronEnv() });
    run("git diff --check", "git", gitArgs(["diff", "--check"]));
    info("\n阶段 0 完成。下一步：node scripts/release.js bump --version <新版本>");
}

function stageBump() {
    step("阶段 1：版本 bump（四处）");
    const oldV = currentVersion();
    const newV = requireVersion();
    assertNewer(oldV, newV);

    const tag = `${TAG_PREFIX}${newV}`;
    const p1 = readText(P.pkg);
    const p2 = readText(P.portablePkg);
    const i1 = readText(P.issOnline);
    const i2 = readText(P.issOffline);

    const bumpPkg = (text) => replaceOnce(text, /("version"\s*:\s*)"[^"]+"/, `$1"${newV}"`, "package.json");
    writeText(P.pkg, bumpPkg(p1));
    writeText(P.portablePkg, bumpPkg(p2));
    writeText(P.issOnline, replaceOnce(
        replaceOnce(i1, /(#define MyAppVersion ")[^"]+(")/, `$1${newV}$2`, "build-online-installer.iss"),
        /(#define PayloadTag "mf-v)[^"]+(")/, `$1${newV}$2`, "build-online-installer.iss",
    ));
    writeText(P.issOffline, replaceOnce(
        i2, /(#define MyAppVersion ")[^"]+(")/, `$1${newV}$2`, "build-offline-installer.iss",
    ));

    info(`\n  ${oldV} → ${newV}  tag 将为 ${tag}`);
    info("  注意：DownloadPage.Add 的 payload SHA256 留到 assets 阶段按实际产物写入。");

    if (!state.dryRun) {
        run("git add", "git", gitArgs(["add",
            rel(P.pkg), rel(P.portablePkg), rel(P.issOnline), rel(P.issOffline),
        ]));
        info("  已精确 git add 这 4 个文件（未使用 git add -A，不会碰你自己的导出文件）。");
    }
    info("\n阶段 1 完成。下一步：node scripts/release.js build");
}

function stageBuild() {
    step("阶段 2：打包与部署便携版");
    const v = currentVersion();
    const pv = readJson(P.portablePkg).version;
    const i1 = readText(P.issOnline);
    const i2 = readText(P.issOffline);
    if (v !== pv || !i1.includes(`"${v}"`) || !i2.includes(`"${v}"`)) {
        fail(`版本不一致：package=${v}, portable=${pv}，请确认 iss 也已 bump`);
    }

    const tl = run("tasklist", "tasklist", ["/FI", "IMAGENAME eq MusicFree.exe"], {
        allowFailure: true, quiet: true,
    });
    if (/MusicFree\.exe/i.test(tl)) fail("仍有 MusicFree.exe 在运行，先关闭再打包");

    // B33：out/ 下的 portable 目录会让 forge 的 rmdir 步骤失败
    const stalePortable = path.join(P.outApp, "portable");
    if (fs.existsSync(stalePortable)) {
        info(`  发现 ${rel(stalePortable)}（验收夹具残留），打包前必须删除`);
        if (!state.dryRun) {
            fs.rmSync(stalePortable, { recursive: true, force: true });
            info("  已删除");
        }
    }

    info("\n[2.1] electron-forge package（约 4–8 分钟）");
    run("package", "npx", ["electron-forge", "package"], {
        env: cleanElectronEnv({ NODE_OPTIONS: "--max-old-space-size=6144" }),
        quiet: false,
    });

    info("\n[2.2] 部署便携版");
    run("deploy:portable", "npm", ["run", "deploy:portable"], { env: cleanElectronEnv() });

    if (!state.dryRun) {
        const outPkg = path.join(P.outApp, "resources/app/package.json");
        const ov = readJson(outPkg).version;
        if (ov !== v) fail(`产物版本 ${ov} != 期望 ${v}`);
        info(`  产物版本 OK：${ov}`);
        const a = crypto.createHash("md5").update(fs.readFileSync(P.logo)).digest("hex");
        const outLogo = path.join(P.outApp, "resources/res/logo.png");
        const b = crypto.createHash("md5").update(fs.readFileSync(outLogo)).digest("hex");
        if (a !== b) fail(`logo md5 不一致：${a} vs ${b}`);
        info("  logo md5 一致");
        const locales = path.join(ROOT, "release/portable/locales");
        const left = fs.readdirSync(locales).filter((n) => n.endsWith(".pak"));
        const expected = ["en-GB.pak", "en-US.pak", "zh-CN.pak", "zh-TW.pak"].sort();
        if (JSON.stringify(left.sort()) !== JSON.stringify(expected)) {
            fail(`便携版语言包不是 4 个：${left.join(", ")}`);
        }
        info("  语言包仅保留 4 个");
        const sizeMB = fs.readdirSync(P.userData)
            .reduce((n, f) => n + fs.statSync(path.join(P.userData, f)).size, 0) / 1024 / 1024;
        info(`  userData 完好：约 ${sizeMB.toFixed(0)} MB`);
    }
    info("\n阶段 2 完成。下一步：node scripts/release.js assets");
    info("  人工核对：三语新 key 是否进产物与便携版副本、界面文案是否正确。");
}

function stageAssets() {
    step("阶段 3：payload 与双安装器");
    const v = currentVersion();

    info("\n[3.1] 打 payload（先删旧归档：7z 是追加不是重建）");
    if (!state.dryRun && fs.existsSync(P.payload)) fs.rmSync(P.payload);
    if (!fs.existsSync(P.sevenZip)) fail(`找不到 7zr.exe：${rel(P.sevenZip)}`);
    // cwd 是 outApp，归档路径必须相对它写（../../tmp/...），不能相对仓库根。
    const archiveFromOut = path.relative(P.outApp, P.payload).replace(/\\/g, "/");
    run("7zr", P.sevenZip, [
        "a", "-t7z", "-mx=9", "-xr!portable", "-xr!*.log",
        archiveFromOut, "./*",
    ], { cwd: P.outApp });

    if (state.dryRun) {
        info("\n阶段 3 dry-run 结束。");
        return;
    }

    const payloadSha = sha256(P.payload);
    const sizeMB = fs.statSync(P.payload).size / 1024 / 1024;
    info(`  payload：${sizeMB.toFixed(1)} MiB，SHA256 ${payloadSha}`);

    info("\n[3.2] 把 payload SHA256 写回在线安装器 .iss");
    const iss = readText(P.issOnline);
    const updated = replaceOnce(
        iss,
        /(DownloadPage\.Add\(PayloadURL,\s*'payload\.7z',\s*')[0-9a-fA-F]{64}('\))/,
        `$1${payloadSha}$2`,
        "build-online-installer.iss",
    );
    writeText(P.issOnline, updated);

    info("\n[3.3] 编译两个安装器（Inno Setup 6.7+）");
    const iscc = path.join(process.env.LOCALAPPDATA || "", "Programs", "Inno Setup 6", "ISCC.exe");
    if (!fs.existsSync(iscc)) fail(`找不到 ISCC.exe：${iscc}`);
    run("ISCC online", iscc, ["build-online-installer.iss"], { cwd: P.installerDir });
    run("ISCC offline", iscc, ["build-offline-installer.iss"], { cwd: P.installerDir });

    info("\n[3.4] 在线 stub 入库，删除上一版 stub");
    const stub = path.join(P.outInstaller, `MusicFreeSetup-Online-${v}.exe`);
    if (!fs.existsSync(stub)) fail(`找不到在线 stub：${rel(stub)}`);
    const dest = path.join(P.installerDir, path.basename(stub));
    fs.copyFileSync(stub, dest);
    let removed = 0;
    for (const name of fs.readdirSync(P.installerDir)) {
        if (name.startsWith("MusicFreeSetup-Online-") && name.endsWith(".exe") && name !== path.basename(stub)) {
            fs.rmSync(path.join(P.installerDir, name));
            removed++;
        }
    }
    info(`  入库 ${path.basename(dest)}，删除旧 stub ${removed} 个`);

    run("git add", "git", gitArgs(["add",
        rel(P.pkg), rel(P.portablePkg), rel(P.issOnline), rel(P.issOffline), rel(dest),
    ]));
    info("\n[3.5] 本地三资产 SHA256（用于阶段 5 交叉校验）");
    info(`  ${payloadSha}  ${rel(P.payload)}`);
    const offline = path.join(P.outInstaller, `MusicFreeSetup-${v}.exe`);
    info(`  ${sha256(offline)}  ${rel(offline)}`);
    info(`  ${sha256(dest)}  ${rel(dest)}`);

    info("\n阶段 3 完成。下一步：node scripts/release.js commit");
}

async function stageCommit() {
    step("阶段 4：提交、tag 与 CI（线上操作，需确认）");
    const v = currentVersion();
    const tag = `${TAG_PREFIX}${v}`;

    const staged = run("git diff --cached", "git", gitArgs(["diff", "--cached", "--name-only"]), { quiet: true }).trim();
    if (!staged) {
        // 暂存区为空有两种可能：① 用户忘了 add；② 上一次跑本阶段时 commit 已成功，
        // 只是后续步骤失败，重跑时暂存区自然空了。后者是正常的恢复路径，
        // 不该把人卡住 —— 判据是「工作区是否还有待提交的改动」。
        const dirty = run("git status", "git", gitArgs(["status", "--porcelain"]), { quiet: true }).trim();
        if (dirty) {
            fail("暂存区为空，但工作区仍有未提交改动：请先手动 git add 你本次的源码改动。\n"
                + "  脚本只提交已暂存内容，从不 git add -A（避免误提交你的导出歌单 / 图片）。\n"
                + "  未提交内容：\n" + dirty);
        }
        info("  暂存区为空且工作区干净：沿用已有提交，继续执行打 tag 与推送。");
    } else {
        info("  已暂存待提交：\n" + staged);
    }
    const unstaged = run("git diff", "git", gitArgs(["diff", "--name-only"]), { quiet: true }).trim();
    if (unstaged) {
        info("  注意：以下已跟踪改动未暂存，本次不会提交：\n" + unstaged);
    }

    if (staged) {
        const msg = getOpt("message") || `fix(release): 发布 ${v}`;
        await confirm(`提交信息：${msg}\n  注意 pre-commit 的 lint-staged 约 2 分钟，请耐心等待。`);
        run("git commit", "git", gitArgs(["commit", "-m", msg]));
    }

    info("\n[4.1] 同步远端（推 tag 前若有新提交需先 rebase）");
    run("git fetch", "git", gitArgs(["fetch", "origin", "master"]));
    const head = run("HEAD", "git", ["rev-parse", "HEAD"], { quiet: true }).trim();
    const remote = run("origin/master", "git", ["rev-parse", "origin/master"], { quiet: true }).trim();
    // 判据是「远端是否为本地 HEAD 的祖先」，而不是「两者是否相等」。
    // 本地领先（正是刚做完的版本 bump 提交）是发版的正常状态，
    // 此时直接推送即可；只有远端有本地没有的提交才需要 rebase。
    if (head !== remote) {
        // 判据用「双向领先计数」而不是退出码：run() 只回传 stdout+stderr 文本，
        // 拿不到 merge-base --is-ancestor 的退出码。
        //   remote..head = 本地领先几个提交；head..remote = 远端领先几个提交。
        // 远端领先数为 0 ⇒ 远端是本地 HEAD 的祖先 ⇒ 可以直接推。
        const ahead = Number(
            run("rev-list ahead", "git",
                ["rev-list", "--count", `${remote}..${head}`], { quiet: true }).trim() || 0);
        const behind = Number(
            run("rev-list behind", "git",
                ["rev-list", "--count", `${head}..${remote}`], { quiet: true }).trim() || 0);
        if (behind > 0) {
            fail(`本地 HEAD (${head.slice(0, 8)}) 落后于 origin/master (${remote.slice(0, 8)}) ${behind} 个提交。\n`
                + "  请先人工执行 git rebase origin/master 并复核冲突，再重跑本阶段。");
        }
        info(`  本地领先 origin/master ${ahead} 个提交（远端为本地祖先），直接推送即可。`);
    }

    if (!state.dryRun && /^\s*$/.test(run("git tag check", "git", ["tag", "-l", tag], { quiet: true }))) {
        run("git tag", "git", ["tag", tag]);
    } else {
        info(`  tag ${tag} 已存在或 dry-run，跳过创建`);
    }

    await confirm(`推送 master 与 tag ${tag}（推 tag 会立即触发 CI 创建 Release）`);
    run("push master", "git", gitArgs(["push", "origin", "master"]));
    run("push tag", "git", gitArgs(["push", "origin", tag]));

    info("\n阶段 4 完成。CI 跑完后再执行 finalize。");
    info(`  查看 CI：https://github.com/${REPO}/actions`);
    info("  用 gh run view <run-id> 确认两个 job 均 success（gh run watch 可能被 502 中断）。");
}

function digitsFromNotes(notes, digests) {
    let out = notes;
    if (/<PENDING>/.test(out)) {
        out = out.replace(/<PENDING>/, digests.map((d) => `${d.sha}  ${d.name}`).join("\n"));
        writeText(getOpt("notes") || path.join(ROOT, `tmp/release-notes-${currentVersion()}.md`), out);
    }
    return out;
}

async function stageFinalize() {
    step("阶段 5：补资产、中文正文、version.json（线上操作，需确认）");
    const v = currentVersion();
    const tag = `${TAG_PREFIX}${v}`;
    const notesPath = getOpt("notes") || path.join(ROOT, `tmp/release-notes-${v}.md`);

    const local = [
        { file: P.payload, name: "MusicFree-payload.7z" },
        { file: path.join(P.outInstaller, `MusicFreeSetup-${v}.exe`), name: `MusicFreeSetup-${v}.exe` },
        { file: path.join(P.installerDir, `MusicFreeSetup-Online-${v}.exe`), name: `MusicFreeSetup-Online-${v}.exe` },
    ];
    for (const a of local) if (!fs.existsSync(a.file)) fail(`缺少本地资产：${rel(a.file)}`);

    info("\n[5.1] 确认 CI 已产出 Release（应有便携 zip）");
    const existing = gh(`repos/${REPO}/releases/tags/${tag}`, ".assets[] | .name");
    if (!existing.includes(`MusicFree-${v}-win32-x64-portable.zip`)) {
        fail("Release 里还没有 CI 产出的便携 zip，等 CI 跑完再继续");
    }

    info("\n[5.2] 补传 3 个本地资产");
    await confirm("上传 payload + 离线安装器 + 在线 stub（--clobber 覆盖同名资产）");
    run("gh release upload", "gh", [
        "release", "upload", tag, "-R", REPO,
        ...local.map((a) => rel(a.file)), "--clobber",
    ], { env: cleanProxyEnv() });

    info("\n[5.3] 取 4 个资产 digest，交叉校验本地 SHA256");
    const lines = gh(
        `repos/${REPO}/releases/tags/${tag}`,
        ".assets[] | \"\\(.digest)  \\(.name)\"",
    ).split("\n").filter(Boolean);
    const digests = lines.map((line) => {
        const m = /^sha256:([0-9a-f]{64})\s+(.+)$/.exec(line.trim());
        if (!m) fail(`无法解析 digest 行：${line}`);
        return { sha: m[1], name: m[2].trim() };
    });
    if (digests.length !== 4) fail(`Release 资产应为 4 个，实际 ${digests.length}`);
    const byName = new Map(digests.map((d) => [d.name, d.sha]));
    for (const a of local) {
        const remoteSha = byName.get(a.name);
        const localSha = sha256(a.file);
        if (remoteSha !== localSha) {
            fail(`${a.name} 的线上 digest 与本地 SHA256 不一致：${remoteSha} vs ${localSha}`);
        }
        info(`  OK  ${a.name}`);
    }
    info(digests.map((d) => `  ${d.sha}  ${d.name}`).join("\n"));

    info("\n[5.4] 准备中文正文");
    if (!fs.existsSync(notesPath)) {
        const prev = v.replace(/-beta\.(\d+)$/, (_, n) => `-beta.${Number(n) - 1}`);
        const log = run("git log", "git", ["log", `${TAG_PREFIX}${prev}..HEAD`, "--pretty=format:- %s"], { quiet: true }).trim();
        const skeleton = [
            "## 本期更新",
            "",
            log || "- （请补充本期改动）",
            "",
            "---",
            "",
            "## 安装方式",
            "",
            "| 资产 | 适用场景 |",
            "| --- | --- |",
            `| \`MusicFreeSetup-Online-${v}.exe\` | 常规安装，需联网下载完整程序包 |`,
            `| \`MusicFreeSetup-${v}.exe\` | 离线安装，无需联网 |`,
            `| \`MusicFree-${v}-win32-x64-portable.zip\` | 便携版，解压即用 |`,
            "",
            "---",
            "",
            "## 资产 SHA256",
            "",
            "```",
            "<PENDING>",
            "```",
            "",
        ].join("\n");
        writeText(notesPath, skeleton);
        fail(`已生成正文模板：${rel(notesPath)}\n  请人工补充「本期更新」的可读描述后，重跑 finalize。`);
    }
    const notes = digitsFromNotes(readText(notesPath), digests);
    if (!/^## 本期更新/.test(notes)) fail("中文正文首行必须是 `## 本期更新`（发布链验收判据）");
    if (!/<PENDING>/.test(readText(notesPath)) && !notes.includes(digests[0].sha)) {
        fail(`正文里没有四个资产 SHA256，请检查 ${rel(notesPath)}`);
    }

    info("\n[5.5] 编辑 Release 中文正文");
    await confirm(`用 ${rel(notesPath)} 覆盖 Release 正文`);
    run("gh release edit", "gh", [
        "release", "edit", tag, "-R", REPO, "--notes-file", rel(notesPath),
    ], { env: cleanProxyEnv() });

    info("\n[5.6] 同步 CI 回写的 version.json，再改成本地中文正文");
    if (!state.dryRun) {
        run("git fetch", "git", gitArgs(["fetch", "origin", "master"]));
        const head = run("HEAD", "git", ["rev-parse", "HEAD"], { quiet: true }).trim();
        const remote = run("origin/master", "git", ["rev-parse", "origin/master"], { quiet: true }).trim();
        if (head !== remote) {
            // 阶段 5 的场景与阶段 4 不同：CI 会往 master 回写 version.json，
            // 远端**必然**多出提交。本地要做的不是 rebase，而是拉取并合并
            // （本地只有 version.json 一处待写，冲突面极小）。
            const behind = Number(
                run("rev-list behind", "git",
                    ["rev-list", "--count", `${head}..${remote}`], { quiet: true }).trim() || 0);
            if (behind > 0) {
                info(`  远端领先 ${behind} 个提交（CI 回写 version.json），拉取并合并。`);
                run("git pull", "git", gitArgs(["pull", "--no-rebase", "origin", "master"]));
            }
        }
    }
    const changeLog = notes.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 50);
    const vj = readJson(P.versionJson);
    vj.version = v;
    vj.changeLog = changeLog;
    vj.download = [`https://github.com/${REPO}/releases/tag/${tag}`];
    writeText(P.versionJson, JSON.stringify(vj, null, 2) + "\n");

    if (!state.dryRun) {
        run("git add version.json", "git", gitArgs(["add", rel(P.versionJson)]));
        await confirm(`提交并推送 version.json 回写（changeLog ${changeLog.length} 行）`);
        run("git commit", "git", gitArgs(["commit", "-m", `docs(release): 回写 ${v} 中文更新说明与资产 SHA256`]));
        run("git push", "git", gitArgs(["push", "origin", "master"]));
    }
    info("\n阶段 5 完成。下一步：node scripts/release.js verify");
    info("  验收通过后：GITEE_TOKEN=<token> node scripts/release.js gitee（同步到 Gitee）");
}

function stageVerify() {
    step("阶段 6：发布链真机验收（12/12）");
    const v = currentVersion();
    const from = getOpt("from") || v.replace(/-beta\.(\d+)$/, (_, n) => `-beta.${Number(n) - 1}`);
    if (!from) fail("无法推导 --from，请显式指定");
    const out = run("verify:release-chain", "npm", [
        "run", "verify:release-chain", "--", "--target", v, "--from", from, "--tag", `${TAG_PREFIX}${v}`,
    ], { env: cleanElectronEnv() });
    if (!/12\/12/.test(out)) fail("验收未达 12/12，请查看 tmp/verify-release-chain-results.json");
    info("\n12/12 通过。发版链路完成！");
    info("  最后人工核对：HEAD == origin/master、三处版本一致、userData 完好、工作区无意外改动。");
    info("  并追加 docs/releases/<version>-rollback.md 回滚记录（见 docs/releases/1.0.0-beta.22-rollback.md）。");
}

// ---------------------------------------------------------------- Gitee 同步

/** 从 gitee remote 解析 owner/repo；解析失败回退到已知仓库 */
function giteeTarget() {
    const url = run("git remote", "git", ["remote", "get-url", "gitee"], {
        quiet: true, allowFailure: true,
    }).trim();
    const m = /gitee\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
    if (m) return { owner: m[1], repo: m[2] };
    return { owner: "gastation", repo: "elegant-music-desktop" };
}

/** Gitee API v5 调用；json 走 JSON body，form 走 multipart */
async function giteeFetch(method, apiPath, opts = {}) {
    const { json, form } = opts;
    const init = { method };
    if (json) {
        init.headers = { "Content-Type": "application/json;charset=UTF-8" };
        init.body = JSON.stringify(json);
    } else if (form) {
        init.body = form;
    }
    const res = await fetch(`https://gitee.com/api/v5${apiPath}`, init);
    const text = await res.text();
    let data;
    try {
        data = JSON.parse(text);
    } catch {
        data = text;
    }
    return { status: res.status, ok: res.ok, data };
}

/**
 * 阶段 7：把本次 Release 同步到 Gitee（tag + 4 个资产）。
 * token 只从环境变量 GITEE_TOKEN 读取，绝不写盘、不进命令行、不打印。
 */
async function stageGitee() {
    step("阶段 7：同步 Release 到 Gitee（线上操作，需确认）");
    const v = currentVersion();
    const tag = `${TAG_PREFIX}${v}`;
    const { owner, repo } = giteeTarget();
    const isBeta = /-beta\./.test(v);
    const notesPath = getOpt("notes") || path.join(ROOT, `tmp/release-notes-${v}.md`);

    const assetsDir = path.join(ROOT, "tmp", `gitee-${v}`);
    const assets = [
        { file: P.payload, name: "MusicFree-payload.7z" },
        { file: path.join(P.outInstaller, `MusicFreeSetup-${v}.exe`), name: `MusicFreeSetup-${v}.exe` },
        { file: path.join(P.installerDir, `MusicFreeSetup-Online-${v}.exe`), name: `MusicFreeSetup-Online-${v}.exe` },
        { file: path.join(assetsDir, `MusicFree-${v}-win32-x64-portable.zip`), name: `MusicFree-${v}-win32-x64-portable.zip` },
    ];

    info(`  目标：https://gitee.com/${owner}/${repo}`);
    info(`  tag：${tag}   prerelease：${isBeta}`);

    if (state.dryRun) {
        info("\n[dry-run] 将执行：");
        info(`  git push gitee ${tag}`);
        info(`  GET  /repos/${owner}/${repo}/releases/tags/${tag}`);
        info(`  不存在则 POST /repos/${owner}/${repo}/releases`);
        for (const a of assets) info(`  上传 ${a.name}`);
        return;
    }

    const token = process.env.GITEE_TOKEN;
    if (!token) {
        fail("缺少 GITEE_TOKEN 环境变量。\n"
            + "  Gitee「设置 → 私人令牌」生成（权限含 projects/repo），然后：\n"
            + "  bash: GITEE_TOKEN=<token> node scripts/release.js gitee\n"
            + "  ps:   $env:GITEE_TOKEN=\"<token>\"; node scripts/release.js gitee");
    }

    info("\n[7.1] 令牌预检");
    const me = await giteeFetch("GET", `/user?access_token=${encodeURIComponent(token)}`);
    if (!me.ok) fail(`Gitee 令牌无效或无权限（HTTP ${me.status}）：${JSON.stringify(me.data).slice(0, 300)}`);
    info(`  OK：${me.data.login || me.data.name || "已验证"}`);

    info("\n[7.2] 推送 tag 到 Gitee（mirror 只读时这里会失败，看输出）");
    const pushOut = run("push tag -> gitee", "git", gitArgs(["push", "gitee", tag]), { allowFailure: true });
    info("  " + (pushOut.trim() || "(无输出)").split("\n").join("\n  "));

    info("\n[7.3] 查询 Gitee Release");
    const res = await giteeFetch("GET", `/repos/${owner}/${repo}/releases/tags/${tag}?access_token=${encodeURIComponent(token)}`);
    let releaseId;
    if (res.status === 404) {
        const body = fs.existsSync(notesPath) ? readText(notesPath) : `发布 ${v}`;
        await confirm(`在 Gitee 创建 Release ${tag}（prerelease=${isBeta}）`);
        const created = await giteeFetch("POST", `/repos/${owner}/${repo}/releases`, {
            json: {
                access_token: token,
                tag_name: tag,
                name: tag,
                body,
                target_commitish: "master",
                prerelease: isBeta,
            },
        });
        if (!created.ok) {
            fail(`创建 Gitee Release 失败（HTTP ${created.status}）：${JSON.stringify(created.data).slice(0, 500)}\n`
                + "  若提示 tag 不存在，可能是 Gitee 仓库为只读镜像、7.2 的 tag 未推上。");
        }
        releaseId = created.data.id;
        info(`  已创建 release id=${releaseId}`);
    } else if (res.ok) {
        releaseId = res.data.id;
        info(`  Release 已存在 id=${releaseId}，复用`);
    } else {
        fail(`查询 Gitee Release 失败（HTTP ${res.status}）：${JSON.stringify(res.data).slice(0, 500)}`);
    }
    if (!releaseId) fail("未能取得 Gitee Release id");

    info("\n[7.4] 准备资产（便携 zip 缺失时从 GitHub 拉）");
    if (!fs.existsSync(assets[3].file)) {
        fs.mkdirSync(assetsDir, { recursive: true });
        run("gh release download", "gh", [
            "release", "download", tag, "-R", REPO,
            "-p", "*portable.zip", "-D", rel(assetsDir), "--clobber",
        ], { env: cleanProxyEnv() });
    }
    for (const a of assets) if (!fs.existsSync(a.file)) fail(`缺少资产：${rel(a.file)}`);

    info("\n[7.5] 上传附件（同名已存在则跳过，保证可重复执行）");
    const existing = new Set((res.data.assets || []).map((x) => x.name));
    for (const a of assets) {
        if (existing.has(a.name)) {
            info(`  跳过（已存在）：${a.name}`);
            continue;
        }
        const sizeMiB = (fs.statSync(a.file).size / 1024 / 1024).toFixed(1);
        info(`  上传 ${a.name}（${sizeMiB} MiB）…`);
        const blob = await fs.openAsBlob(a.file);
        const form = new FormData();
        form.append("access_token", token);
        form.append("file", blob, a.name);
        const up = await giteeFetch("POST", `/repos/${owner}/${repo}/releases/${releaseId}/attach_files`, { form });
        if (!up.ok) {
            fail(`上传 ${a.name} 失败（HTTP ${up.status}）：${JSON.stringify(up.data).slice(0, 500)}\n`
                + "  常见原因：单附件超出 Gitee 限制。可先只传安装器，或到 Gitee 页面手动补传。");
        }
        info("    OK");
    }

    info("\n[7.6] 复核 Gitee Release 资产");
    const final = await giteeFetch("GET", `/repos/${owner}/${repo}/releases/tags/${tag}?access_token=${encodeURIComponent(token)}`);
    if (!final.ok) fail(`复核失败（HTTP ${final.status}）`);
    const names = (final.data.assets || []).map((x) => x.name);
    info(`  线上资产 ${names.length} 个：${names.join(", ") || "(无)"}`);
    info(`\n阶段 7 完成：https://gitee.com/${owner}/${repo}/releases/tag/${tag}`);
}

// ---------------------------------------------------------------- 入口

const HELP = `ElegantMusic 分阶段发版脚本

用法：node scripts/release.js <阶段> [选项]

阶段：
  status                     只读状态总览
  check                      阶段0 静态验收 + 清场检查
  bump   --version <v>       阶段1 四处版本 bump
  build                      阶段2 打包 + 部署便携版
  assets                     阶段3 payload + 双安装器 + stub 入库
  commit [--message <m>]     阶段4 提交 + tag + push（触发 CI）
  finalize [--notes <f>]     阶段5 补资产 + 中文正文 + version.json
  verify [--from <v>]        阶段6 发布链 12/12 验收
  gitee                      阶段7 同步 tag + 4 资产到 Gitee Release（需 GITEE_TOKEN）

选项：
  --dry-run     只打印不执行（可演练整条链路）
  --yes         跳过确认（仅在人工复核后使用）
  --version <v> 版本号 1.0.0-beta.N，必须递增
  --notes <f>   中文正文，默认 tmp/release-notes-<version>.md
  --message <m> commit 信息
  --from <v>    verify 的旧版本

详见 docs/release-pipeline.md。`;

/** 这三个阶段强依赖真实暂存区 / 线上 Release / 真机验收结果，dry-run 读不到真实状态 */
const DRY_RUN_PREVIEW = {
    commit: [
        "git diff --cached --name-only           # 先确认暂存区有本次源码改动",
        "git commit -m 'fix(release): 发布 <v>'    # lint-staged 约 2 分钟",
        "git fetch origin master && 校验 HEAD == origin/master",
        "git tag mf-v<v>",
        "git push origin master && git push origin mf-v<v>   # 触发 CI",
    ],
    finalize: [
        "gh release upload mf-v<v> -R <repo> <3 个资产> --clobber",
        "gh api repos/<repo>/releases/tags/mf-v<v> --jq '.assets[].digest'  # 交叉校验 SHA",
        "gh release edit mf-v<v> -R <repo> --notes-file tmp/release-notes-<v>.md",
        "git fetch origin master  # 同步 CI 回写的 version.json",
        "改 release/version.json → git commit → git push",
    ],
    verify: [
        "env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run verify:release-chain",
        "  # 要求 12/12；结果在 tmp/verify-release-chain-results.json",
    ],
};

async function main() {
    if (!command || command === "--help" || command === "-h" || command === "help") {
        info(HELP);
        return;
    }
    // status 是纯只读阶段，dry-run 下也应真实查询，否则展示全是空值。
    if (command === "status") state.dryRun = false;
    if (state.dryRun) {
        info("【DRY-RUN】以下命令与改动只打印，不实际执行。\n");
        if (DRY_RUN_PREVIEW[command]) {
            step(`阶段 ${command}（依赖真实线上状态，仅预览命令）`);
            info(DRY_RUN_PREVIEW[command].map((s) => "  " + s).join("\n"));
            info("\n真实发版时去掉 --dry-run 重跑本阶段即可。");
            return;
        }
    }
    switch (command) {
        case "status": stageStatus(); break;
        case "check": stageCheck(); break;
        case "bump": stageBump(); break;
        case "build": stageBuild(); break;
        case "assets": stageAssets(); break;
        case "commit": await stageCommit(); break;
        case "finalize": await stageFinalize(); break;
        case "verify": stageVerify(); break;
        case "gitee": await stageGitee(); break;
        default: fail(`未知阶段：${command}\n\n${HELP}`);
    }
}

main().catch((e) => {
    console.error(`\n[失败] ${e.message}`);
    if (!state.dryRun) {
        console.error("修复后可单独重跑当前阶段（分阶段设计保证可重复执行）。");
    }
    process.exit(1);
});
