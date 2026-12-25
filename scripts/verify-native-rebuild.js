/**
 * 原生模块重编译（Electron 升级阶段 1）真机验收（2026-12-24）
 *
 * 背景：
 *   升级前 `forge.config.ts` 的 `rebuildConfig: { onlyModules: [] }` = 跳过全部重编译，
 *   better-sqlite3 沿用与旧 Electron 绑死的二进制 → **升级 Electron 即崩**
 *   （歌单库 / 备份 / 本地音乐三条链路）。
 *
 *   本次改动：`onlyModules: ["better-sqlite3"]` + better-sqlite3 锁 11.10.0
 *   （提供 `electron-v116` / `electron-v118` 预编译包的版本）→ 打包时由 @electron/rebuild
 *   自动走 prebuild-install 下载匹配 ABI 的二进制，**无需本机 MSVC**。
 *
 * 判据设计：
 *   ABI 数字对得上 ≠ 能跑。所以核心判据是**在 Electron 运行时真加载 + 真建库**：
 *   better-sqlite3 的宿主是**主进程**（`src/shared/database/preload.ts` 的
 *   `new Database(appDbPath)`），渲染进程 nodeIntegration 关闭、拿不到 require。
 *   因此用「隔离实例启动后主进程是否建出库与表、日志有无模块 ABI 错误」作为真实判据。
 *
 * 断言：
 *   A. 打包产物 better_sqlite3.node 的 **ABI = 118**（Electron 27.x 的模块 ABI）
 *   B. 隔离实例启动后**主进程建出 SQLite 库文件**（加载成功的必要条件）
 *   C. 库中**建出业务表**（meta / Databases）—— 证明不是空壳
 *   D. **无模块 ABI 错误**（日志中不得出现 NODE_MODULE_VERSION / was compiled against）
 *   E. WAL 特征文件存在（`-journal` 旁文件）—— pragma journal_mode=WAL 生效
 *   F. 依赖版本与 rebuildConfig 配置一致性
 *
 * 用法：npm run verify:native-rebuild
 */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-native-rebuild-results.json");
const { assert, finalize } = reporter;
const report = {};

// ABI 118 = Electron 27.x 的模块 ABI（node-abi 实测值）；Electron 25.3.0 / 26.x 为 116
const EXPECTED_ABI = "118";

/** 从二进制里读 register_module_vN 符号 */
function readAbi(nodePath) {
    if (!fs.existsSync(nodePath)) {
        return null;
    }
    const buf = fs.readFileSync(nodePath);
    const text = buf.toString("latin1");
    const matches = [...text.matchAll(/register_module_v(\d+)/g)].map((m) => m[1]);
    return matches.length ? [...new Set(matches)] : null;
}

/** 递归找 better_sqlite3.node */
function findNativeBinary(root) {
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
}

/** 用 Python 的 sqlite3 读表名（验证真建表） */
function listSqliteTables(dbPath) {
    const py = `
import sqlite3, json, sys
p = sys.argv[1]
con = sqlite3.connect(p)
rows = con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
print(json.dumps([r[0] for r in rows]))
`;
    try {
        const out = execFileSync("python", ["-c", py, dbPath], { encoding: "utf8" });
        return JSON.parse(out.trim());
    } catch {
        return null;
    }
}

async function main() {
    const repoRoot = path.resolve(__dirname, "..");
    const env = H.prepareEnvironment(args, "native-rebuild", { skipAudio: true });

    /* ---------- A. 打包产物的 ABI ---------- */
    console.log("\nA. 打包产物 better_sqlite3.node 的 ABI");
    const productBin = findNativeBinary(path.join(env.appDir, "resources", "app"));
    assert("打包产物里能找到 better_sqlite3.node", !!productBin, productBin || "未找到");
    report.productPath = productBin;
    if (!productBin) {
        return;
    }

    const abi = readAbi(productBin);
    report.productAbi = abi;
    assert(
        `打包产物 ABI = ${EXPECTED_ABI}（Electron 27.x）`,
        !!abi && abi.includes(EXPECTED_ABI),
        abi ? `实际 ${abi.join(",")}` : "读不到 ABI 符号",
    );

    /* ---------- B~E. 隔离实例运行时真加载 + 真建库 ---------- */
    console.log("\nB~E. 隔离实例运行时：主进程真加载 + 真建库");
    const dbDir = path.join(env.appDir, "portable", "userData", "databases");
    const dbPath = path.join(dbDir, "Databases.db");
    report.dbPath = dbPath;

    let child = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        // 等主进程完成数据库初始化
        await H.sleep(4000);

        // B. 库文件存在（运行中即可判定 —— 能建出文件说明模块加载成功）
        assert(
            "主进程建出 SQLite 库文件（加载成功）",
            fs.existsSync(dbPath),
            fs.existsSync(dbPath) ? `${fs.statSync(dbPath).size} 字节` : dbPath,
        );

        // E. WAL 特征：journal_mode=WAL 时 SQLite 会创建 -wal / -journal 旁文件
        const sideFiles = fs.existsSync(dbDir)
            ? fs
                  .readdirSync(dbDir)
                  .filter((f) => f.startsWith("Databases.db-"))
            : [];
        assert(
            `WAL 生效（存在旁文件 ${sideFiles.join(",") || "无"}）`,
            sideFiles.length > 0,
        );
    } finally {
        if (child) {
            H.killTree(child);
        }
    }

    // 应用已退出 → SQLite 锁释放，此时才能读表
    await H.sleep(1500);

    /* ---------- C. 库中建出业务表 ---------- */
    console.log("\nC. 库中业务表结构");
    if (fs.existsSync(dbPath)) {
        const tables = listSqliteTables(dbPath);
        report.tables = tables;
        assert(
            "库中建出业务表（meta / Databases）",
            Array.isArray(tables) &&
                tables.includes("meta") &&
                tables.includes("Databases"),
            tables ? tables.join(", ") : "读表失败",
        );
    } else {
        assert("库中建出业务表（meta / Databases）", false, "库文件不存在");
    }

    /* ---------- D. 主进程日志不得有模块 ABI 错误 ---------- */
    console.log("\nD. 主进程日志模块加载错误筛查");
    const logPath = path.join(env.appDir, "portable", "userData", "logs", "main.log");
    let abiErrors = [];
    if (fs.existsSync(logPath)) {
        const log = fs.readFileSync(logPath, "utf8");
        abiErrors = log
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

    /* ---------- F. 依赖版本与配置一致性 ---------- */
    console.log("\nF. 依赖版本与配置一致性");
    const pkg = JSON.parse(
        fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
    );
    const bs3Ver = pkg.dependencies["better-sqlite3"];
    report.declaredVersion = bs3Ver;
    assert(
        `package.json 锁定 better-sqlite3 = 11.10.0（实际 ${bs3Ver}）`,
        bs3Ver === "11.10.0",
    );

    const forgeSrc = fs.readFileSync(path.join(repoRoot, "forge.config.ts"), "utf8");
    const m = forgeSrc.match(/rebuildConfig:\s*\{([^}]*)\}/);
    report.rebuildConfig = m ? m[1].trim() : null;
    assert(
        "forge.config.ts 的 rebuildConfig 只含 better-sqlite3",
        !!m && /better-sqlite3/.test(m[1]) && !/sharp/.test(m[1]),
        report.rebuildConfig || "未匹配到",
    );
    assert(
        "rebuildConfig 不再是空数组（重编译已启用）",
        !!m && !/\[\s*\]/.test(m[1]),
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
