/**
 * 启动便携版（release/portable/MusicFree.exe）。
 *
 * 用法：
 *   node scripts/launch-portable.js
 *   npm run start:portable
 *
 * ── 为什么不能直接 Start-Process / 双击就完事 ──────────────────────
 *
 * 1) ELECTRON_RUN_AS_NODE=1 会让 Electron 程序以**纯 Node 模式**启动：
 *    不拉起 Chromium，命令行参数被 Node 解析（报 "bad option: --xxx"），
 *    没有脚本参数时读空 stdin 后立刻以退出码 0 结束。
 *    症状是"双击没反应、进程闪一下就没"。这个变量是部分宿主环境注入的，
 *    应用自身完全不需要，必须剥掉。
 *
 * 2) NODE_OPTIONS 的 --require 钩子在打包应用里不生效（Electron 会打印
 *    "Most NODE_OPTIONs are not supported in packaged apps"），而且它给
 *    fs 的删除操作套了一层钩子，会改变应用自己的文件清理行为。
 *    同样剥掉。
 *
 * 3) **最重要的一条**：stdout/stderr 必须重定向到文件，不能继承父进程的管道。
 *    父进程（终端 / 工具会话）一退出，管道就没人读了；而这个应用会往 stdout
 *    灌大量搜索结果（实测单次搜索能刷 70KB+），写失败会连带把 GPU 子进程
 *    带崩（exit_code=-1073740791），浏览器进程随后一起退出。
 *    症状是"刚启动十几秒就自己没了"，且 Windows 事件日志里查不到崩溃记录
 *    （主进程是干净退出的，不是硬崩溃），极难定位。
 *    用文件承接 stdout 就彻底断开了这个依赖。
 *
 * 同时用 detached + unref 让应用脱离本脚本，脚本退出不影响它。
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const repoRoot = path.resolve(__dirname, "..");
const portableDir = path.join(repoRoot, "release", "portable");
const exePath = path.join(portableDir, "MusicFree.exe");

if (!fs.existsSync(exePath)) {
    console.error(
        `找不到便携版可执行文件：${exePath}\n` +
            "请先运行 npm run build:portable && npm run deploy:portable",
    );
    process.exit(1);
}

// 日志落在 release/portable/ 下 —— .gitignore 里的
// "release/portable/**/*.log" 已经把 *.log 排除掉，不会污染 git status。
//
// 每次启动先轮转一次：上一轮的 stderr 是复盘"上次为什么挂了"的关键证据
// （Chromium 的 FATAL 就写在里面），但如果直接追加，新一轮的输出会和历史
// 记录混在一起，看不出哪条属于哪次运行。
const outPath = path.join(portableDir, "launch.stdout.log");
const errPath = path.join(portableDir, "launch.stderr.log");

/** 把上一轮日志挪成 .prev.log（同样以 .log 结尾，不会被 git 收进去） */
function rotate(current, prev) {
    if (!fs.existsSync(current)) {
        return;
    }
    try {
        fs.rmSync(prev, { force: true });
        fs.renameSync(current, prev);
    } catch {
        // 轮转失败不该挡住启动
    }
}

rotate(outPath, path.join(portableDir, "launch.stdout.prev.log"));
rotate(errPath, path.join(portableDir, "launch.stderr.prev.log"));

const outFd = fs.openSync(outPath, "a");
const errFd = fs.openSync(errPath, "a");

// 剥掉宿主注入的、会影响 Electron 启动的环境变量
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const child = spawn(exePath, [], {
    cwd: portableDir,
    env,
    detached: true,
    stdio: ["ignore", outFd, errFd],
});

child.unref();
fs.closeSync(outFd);
fs.closeSync(errFd);

console.log(`便携版已启动，PID=${child.pid}`);
console.log(`stdout → ${outPath}`);
console.log(`stderr → ${errPath}`);

// 起 3 秒后回看一眼：启动即退（环境变量没剥干净 / 单实例锁被占）
// 是这里最常见的故障，早点发现比事后翻日志省事。
setTimeout(() => {
    if (process.platform !== "win32") {
        return;
    }
    const res = spawnSync(
        "tasklist",
        ["/FI", `PID eq ${child.pid}`, "/NH", "/FO", "CSV"],
        { encoding: "utf8" },
    );
    const alive = (res.stdout || "").includes(`"${child.pid}"`);
    console.log(
        alive
            ? `存活检查：PID ${child.pid} 仍在运行。`
            : `存活检查：PID ${child.pid} 已经不在了 —— 多半是便携版本来就开着，` +
              "新实例拿到单实例锁后自己退出了（这是正常行为）。",
    );
}, 3000);
