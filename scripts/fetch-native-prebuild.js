/**
 * 原生模块预编译包（prebuild）下载与落地（2026-12-25，Electron 升级阶段 3）
 *
 * 背景：
 *   Electron 26 → 27 把模块 ABI 从 116 推到 118，@electron/rebuild 必须重新
 *   取得 better-sqlite3 的 `electron-v118` 预编译包。本机实测 prebuild-install
 *   直连 GitHub Releases 会长时间挂起（阶段 2 记录：直连 GitHub 仅 7.6 KB/s），
 *   失败后 @electron/rebuild 会 **fallback 到 node-gyp**，而本机没有 MSVC →
 *   打包失败，且 node-gyp 失败路径会**删掉现有的 .node**。
 *
 *   解决办法：先用国内镜像（npmmirror）把与目标 ABI 匹配的 tarball 拉下来，
 *   放到 prebuild-install 的**本地预编译**位置：
 *
 *     <module>/prebuilds/<name>-v<version>-<runtime>-v<abi>-<platform>-<arch>.tar.gz
 *
 *   该路径由 prebuild-install 的 util.localPrebuild() 决定（文件名取下载 URL 的
 *   basename，目录为相对模块目录的 'prebuilds'）。命中后 prebuild-install 直接解包，
 *   **不再联网下载**（本机直连 GitHub Releases 仅 7.6 KB/s，必然超时）。
 *
 *   ⚠️ 注意：不要把 .node 放进 prebuilds/<platform>-<arch>/electron-<abi>.node。
 *   @electron/rebuild 的 rebuild.js:143 会对该路径做「已预编译」判定，命中后
 *   **直接 return**（不解包、不复制、也不算完成），结果是 build/Release 里
 *   没有 .node，webpack 便打不进产物。副本改存在 .electron-prebuild-cache/ 下。
 *
 * 用法：
 *   node scripts/fetch-native-prebuild.js
 *   node scripts/fetch-native-prebuild.js --module better-sqlite3 --abi 118
 *   node scripts/fetch-native-prebuild.js --version 11.10.0 --abi 118
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const repoRoot = path.resolve(__dirname, "..");

/** 解析命令行参数 */
function parseArgs(argv) {
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith("--")) continue;
        const key = a.slice(2);
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) {
            out[key] = true;
        } else {
            out[key] = next;
            i++;
        }
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));

const MODULE = args.module || "better-sqlite3";
const RUNTIME = args.runtime || "electron";
const PLATFORM = args.platform || process.platform;
const ARCH = args.arch || process.arch;
const MIRROR = args.mirror || "https://registry.npmmirror.com/-/binary";

const moduleDir = path.join(repoRoot, "node_modules", MODULE);
const pkgPath = path.join(moduleDir, "package.json");
if (!fs.existsSync(pkgPath)) {
    console.error(`找不到模块：${pkgPath}`);
    process.exit(1);
}
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const VERSION = args.version || pkg.version;

/** 目标 ABI：显式指定优先，否则按 electron 版本推算 */
function resolveAbi() {
    if (args.abi) return String(args.abi);
    const electronVersion = require(path.join(repoRoot, "node_modules", "electron", "package.json"))
        .version;
    const getAbi = require("node-abi").getAbi;
    return String(getAbi(electronVersion, "electron"));
}
const ABI = resolveAbi();

const ASSET = `${MODULE}-v${VERSION}-${RUNTIME}-v${ABI}-${PLATFORM}-${ARCH}.tar.gz`;
const URL = `${MIRROR}/${MODULE}/v${VERSION}/${ASSET}`;

function log(...a) {
    console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

/** 从 tar 字节里取出单个文件（tar 为 512 字节头 + 负载的简单格式） */
function extractFromTar(tarBuf, wanted) {
    let offset = 0;
    while (offset + 512 <= tarBuf.length) {
        const header = tarBuf.subarray(offset, offset + 512);
        if (header.every((b) => b === 0)) break;
        const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
        const sizeField = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
        const size = parseInt(sizeField, 8) || 0;
        const type = String.fromCharCode(header[156]);
        const dataStart = offset + 512;
        if (name === wanted && (type === "0" || type === "\0")) {
            return tarBuf.subarray(dataStart, dataStart + size);
        }
        offset = dataStart + Math.ceil(size / 512) * 512;
    }
    return null;
}

/** 读二进制里的 register_module_vN 符号 */
function readAbi(buf) {
    const text = buf.toString("latin1");
    const m = [...text.matchAll(/register_module_v(\d+)/g)].map((x) => x[1]);
    return m.length ? [...new Set(m)] : null;
}

async function main() {
    log(`模块 ${MODULE}@${VERSION} · ${RUNTIME} ABI ${ABI} · ${PLATFORM}-${ARCH}`);
    log(`资产 ${ASSET}`);

    const res = await fetch(URL, { redirect: "follow" });
    if (!res.ok) {
        throw new Error(`下载失败：HTTP ${res.status}（${URL}）`);
    }
    const gz = Buffer.from(await res.arrayBuffer());
    log(`下载完成 ${gz.length} 字节`);

    const tar = zlib.gunzipSync(gz);
    const entry = `build/Release/${MODULE.replace(/-/g, "_")}.node`;
    const bin = extractFromTar(tar, entry);
    if (!bin) {
        throw new Error(`tar 内找不到 ${entry}`);
    }
    const abi = readAbi(bin);
    log(`解出 ${entry}：${bin.length} 字节 · ABI 符号 ${abi ? abi.join(",") : "无"}`);
    if (!abi || !abi.includes(ABI)) {
        throw new Error(`ABI 不符：期望 ${ABI}，实际 ${abi ? abi.join(",") : "无"}`);
    }

    // prebuild-install 的「本地预编译」查找路径由 util.localPrebuild() 决定：
    //   path.join(prefix, path.basename(downloadUrl))
    //   prefix 默认 'prebuilds'（相对模块目录，即 cwd），文件名是**下载包的 basename**，
    //   也就是 <name>-v<version>-<runtime>-v<abi>-<platform>-<arch>.tar.gz。
    // 因此把 tarball 原样放在 prebuilds/ 下即可让它跳过联网下载。
    const localDir = path.join(moduleDir, "prebuilds");
    fs.mkdirSync(localDir, { recursive: true });
    const localTarball = path.join(localDir, ASSET);
    fs.writeFileSync(localTarball, gz);
    log(`✓ 已放置本地预编译包：${path.relative(repoRoot, localTarball)}`);

    // ⚠️ 不要把 .node 放进 prebuilds/<platform>-<arch>/electron-<abi>.node：
    // @electron/rebuild 的 rebuild.js:143 会对该路径做「已预编译」判定，
    // 命中后**直接 return**（既不解包、也不复制、还不算完成），结果是
    // build/Release 里没有 .node，webpack 也就无法把原生模块打进产物。
    // 这里只保留一份副本供人工核对，放在不会被判定的目录下。
    const keepDir = path.join(moduleDir, ".electron-prebuild-cache", `${PLATFORM}-${ARCH}`);
    fs.mkdirSync(keepDir, { recursive: true });
    const keepFile = path.join(keepDir, `electron-${ABI}.node`);
    fs.writeFileSync(keepFile, bin);
    log(`✓ 已留存副本：${path.relative(repoRoot, keepFile)}`);

    const sha = crypto.createHash("sha256").update(bin).digest("hex");
    log(`二进制 SHA256 ${sha}`);
    log("打包时 prebuild-install 会命中该本地包直接解包，不联网、不进 node-gyp。");
}

main().catch((e) => {
    console.error("失败：", e.message || e);
    process.exitCode = 1;
});
