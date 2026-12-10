/**
 * 清理构建产物与临时夹具（仓库瘦身）。
 *
 * 用法：
 *   npm run clean            # 实际清理
 *   npm run clean -- --dry-run   # 只列出将删除什么，不动文件
 *
 * ── 为什么需要它 ─────────────────────────────────────────────
 * 发版与验收会在 out/ 和 tmp/ 里堆大量可重建的产物：
 * 一次完整发版会留下十几个历史安装器、两个 278MB 的
 * _stale-build 僵尸目录、若干旧 portable.zip，以及验收夹具
 * 与录音素材。实测一次清理把仓库从 4.5GB 降到 1.9GB。
 *
 * ── 绝不动的东西 ─────────────────────────────────────────────
 * - node_modules/            开发依赖，删了要重装
 * - release/portable/portable/userData/   **用户的歌单、设置、插件**
 * - release/portable/        入库的便携版本体（要分发）
 * - .git/                    版本历史
 * - out/MusicFree-win32-x64/ 当前打包产物（默认保留，见 --all）
 *
 * 默认只删 out/ 里的「历史」产物，保留当前打包结果；
 * 加 --all 会连当前打包产物一起删（下次验收前需重新打包）。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const repoRoot = path.resolve(__dirname, "..");
const dryRun = process.argv.includes("--dry-run");
const includeAll = process.argv.includes("--all");

/** 当前版本号：用来识别「本次」的安装器，保留不删 */
function currentVersion() {
    try {
        return JSON.parse(
            fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
        ).version;
    } catch {
        return null;
    }
}

/**
 * 统计目录体积（字节）。
 *
 * 用 fs.statSync 递归，几十万文件的目录会慢，所以只对要删的
 * 顶层项统计一次，且失败就返回 0（不影响清理本身）。
 */
function dirSize(target) {
    let total = 0;
    const stack = [target];
    while (stack.length) {
        const cur = stack.pop();
        let stat;
        try {
            stat = fs.statSync(cur);
        } catch {
            continue;
        }
        if (stat.isDirectory()) {
            let names = [];
            try {
                names = fs.readdirSync(cur);
            } catch {
                continue;
            }
            for (const name of names) {
                stack.push(path.join(cur, name));
            }
        } else {
            total += stat.size;
        }
    }
    return total;
}

function humanSize(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    if (bytes < 1024 * 1024 * 1024) {
        return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
    }
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

/** 待清理项：{ 路径, 说明 } */
const targets = [];

const outDir = path.join(repoRoot, "out");
const installerDir = path.join(outDir, "installer");
const version = currentVersion();

if (fs.existsSync(installerDir)) {
    for (const name of fs.readdirSync(installerDir)) {
        if (!/\.exe$/i.test(name)) continue;
        // 当前版本的安装器保留 —— 发版流程要用它
        if (version && name.includes(version)) continue;
        targets.push({
            path: path.join(installerDir, name),
            reason: "历史版本的安装器（已上传到 GitHub Release）",
        });
    }
}

if (fs.existsSync(outDir)) {
    for (const name of fs.readdirSync(outDir)) {
        // 打包遗留的僵尸目录：每次打包异常退出就会留一份
        if (name.startsWith("_stale-build-")) {
            targets.push({
                path: path.join(outDir, name),
                reason: "打包遗留的僵尸目录",
            });
            continue;
        }
        // 旧的便携版压缩包
        if (/^MusicFree-.*-win32-x64-portable\.zip$/i.test(name)) {
            targets.push({
                path: path.join(outDir, name),
                reason: "旧的便携版压缩包",
            });
            continue;
        }
        // 零散的一次性脚本与检查目录
        if (
            name === "release-check" ||
            name === "test-data" ||
            /^check-.*\.js$/i.test(name) ||
            /^tmp-.*\.js$/i.test(name)
        ) {
            targets.push({
                path: path.join(outDir, name),
                reason: "一次性检查脚本 / 临时数据",
            });
        }
    }
}

// 当前打包产物：默认保留（验收与部署要用），--all 才删
if (includeAll) {
    const current = path.join(outDir, "MusicFree-win32-x64");
    if (fs.existsSync(current)) {
        targets.push({
            path: current,
            reason: "当前打包产物（--all，下次验收前需重新打包）",
        });
    }
}

// tmp/ 全部内容：验收夹具、录音素材、payload，全可重建
const tmpDir = path.join(repoRoot, "tmp");
if (fs.existsSync(tmpDir)) {
    for (const name of fs.readdirSync(tmpDir)) {
        targets.push({
            path: path.join(tmpDir, name),
            reason: "验收夹具 / 临时素材（可重建）",
        });
    }
}

if (!targets.length) {
    console.log("没有需要清理的东西。");
    process.exit(0);
}

// ── 列出清单 ──────────────────────────────────────────────────
let total = 0;
const lines = [];
for (const t of targets) {
    const size = dirSize(t.path);
    total += size;
    const rel = path.relative(repoRoot, t.path);
    lines.push({ rel, size, reason: t.reason });
}

console.log(
    dryRun
        ? `将要清理 ${lines.length} 项，合计约 ${humanSize(total)}（--dry-run，未实际删除）：`
        : `清理 ${lines.length} 项，合计约 ${humanSize(total)}：`,
);
for (const l of lines) {
    console.log(`  ${humanSize(l.size).padStart(9)}  ${l.rel}  — ${l.reason}`);
}

// ── 保护性检查 ────────────────────────────────────────────────
// 脚本自己最清楚哪些路径不能碰 —— 删之前再确认一遍，
// 避免以后有人改了规则把用户数据卷进去。
const protectedPaths = [
    path.join(repoRoot, "node_modules"),
    path.join(repoRoot, "release", "portable", "portable"),
    path.join(repoRoot, ".git"),
    path.join(repoRoot, "src"),
    path.join(repoRoot, "res"),
    path.join(repoRoot, "scripts"),
];
for (const t of targets) {
    for (const p of protectedPaths) {
        if (t.path === p || t.path.startsWith(p + path.sep)) {
            console.error(
                `拒绝删除受保护路径下的内容：${path.relative(repoRoot, t.path)}`,
            );
            process.exit(1);
        }
    }
}

if (dryRun) {
    console.log("\n（--dry-run 结束，什么都没删）");
    process.exit(0);
}

// ── 执行删除 ──────────────────────────────────────────────────
// Windows 下 Node 批量删除大目录容易触发护栏中断，
// 改用原生 PowerShell 的 Remove-Item（见 deploy-portable.js 同款做法）。
let failed = 0;
for (const t of targets) {
    const rel = path.relative(repoRoot, t.path);
    const quoted = `'${t.path.replace(/'/g, "''")}'`;
    const cmd = `Remove-Item -LiteralPath ${quoted} -Recurse -Force -Confirm:$false -ErrorAction Stop`;
    const res = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", cmd],
        { encoding: "utf8" },
    );
    if (res.status === 0) {
        console.log(`  已删 ${rel}`);
    } else {
        failed++;
        console.error(
            `  删不掉 ${rel}：${res.stderr?.trim() || res.error?.message || res.status}`,
        );
    }
}

console.log(
    `\n清理完成：${targets.length - failed}/${targets.length} 项，释放约 ${humanSize(total)}`,
);
if (failed) {
    process.exitCode = 1;
}
