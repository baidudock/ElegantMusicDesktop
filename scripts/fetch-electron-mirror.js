/**
 * Electron 二进制并发分片下载器（国内镜像加速）
 *
 * 背景：本机直连 GitHub Releases 下载 Electron 二进制极慢（实测 7.6 KB/s，
 * 100 MB 需 3.8 小时），而 npmmirror 镜像单连接 2.5 MB/s。
 * 本脚本用 12 并发 range 分片下载，失败分片增量续传，最后用官方 SHA256 校验。
 *
 * 用法：
 *   node scripts/fetch-electron-mirror.js 26.6.10
 *
 * 产物落到 Electron 官方缓存目录（<userData>/electron/Cache/<sha256-of-zip>），
 * 使 `npm install electron@<ver>` 的 postinstall 直接命中缓存、跳过下载。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const VERSION = process.argv[2] || "26.6.10";
const PLATFORM = "win32";
const ARCH = "x64";
const CONCURRENCY = 12;

const MIRROR = `https://registry.npmmirror.com/-/binary/electron/v${VERSION}`;
const OFFICIAL = `https://github.com/electron/electron/releases/download/v${VERSION}`;
const FILE = `electron-v${VERSION}-${PLATFORM}-${ARCH}.zip`;

const workDir = path.join(os.tmpdir(), `elec-dl-${VERSION}`);
const partDir = path.join(workDir, "parts");
const outFile = path.join(workDir, FILE);

// Electron 官方缓存目录（Windows 上是 %LOCALAPPDATA%\electron\Cache）
const cacheRoot = path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "electron",
    "Cache",
);

function log(...a) {
    console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

/** 取远程文件大小（优先镜像，回落官方） */
async function remoteSize() {
    for (const base of [MIRROR, OFFICIAL]) {
        try {
            const res = await fetch(`${base}/${FILE}`, {
                method: "HEAD",
                redirect: "follow",
            });
            if (res.ok) {
                const len = Number(res.headers.get("content-length"));
                if (len > 0) {
                    log(`远程大小 ${len} 字节（源：${base.startsWith(MIRROR) ? "npmmirror" : "github"}）`);
                    return len;
                }
            }
        } catch (e) {
            log(`HEAD 失败 ${base}: ${e.message}`);
        }
    }
    throw new Error("无法确定远程文件大小");
}

/** 取官方 SHA256 */
async function officialSha256() {
    const res = await fetch(`${MIRROR}/SHASUMS256.txt`);
    if (!res.ok) {
        throw new Error(`取 SHASUMS256 失败：${res.status}`);
    }
    const text = await res.text();
    for (const line of text.split("\n")) {
        const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/);
        if (m && m[2].trim() === FILE) {
            return m[1];
        }
    }
    throw new Error(`SHASUMS256 里没有 ${FILE}`);
}

/** 下载单个分片（支持续传） */
async function fetchPart(index, start, end) {
    const partPath = path.join(partDir, `part-${index}`);
    let have = 0;
    if (fs.existsSync(partPath)) {
        have = fs.statSync(partPath).size;
    }
    const want = end - start + 1;
    if (have >= want) {
        return { index, ok: true, bytes: have };
    }
    const from = start + have;
    const headers = { Range: `bytes=${from}-${end}` };
    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            const res = await fetch(`${MIRROR}/${FILE}`, { headers });
            if (!res.ok && res.status !== 206) {
                throw new Error(`HTTP ${res.status}`);
            }
            const buf = Buffer.from(await res.arrayBuffer());
            fs.appendFileSync(partPath, buf);
            const total = fs.statSync(partPath).size;
            if (total >= want) {
                return { index, ok: true, bytes: total };
            }
            // 不完整则继续下一轮续传
            lastErr = new Error(`分片 ${index} 不完整 ${total}/${want}`);
        } catch (e) {
            lastErr = e;
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
    }
    return { index, ok: false, error: lastErr ? lastErr.message : "unknown" };
}

async function main() {
    fs.mkdirSync(partDir, { recursive: true });
    const total = await remoteSize();
    const sha = await officialSha256();
    log(`目标 ${FILE} · ${total} 字节 · SHA256 ${sha.slice(0, 16)}…`);

    const chunk = Math.ceil(total / CONCURRENCY);
    const jobs = [];
    for (let i = 0; i < CONCURRENCY; i++) {
        const start = i * chunk;
        const end = Math.min(total - 1, start + chunk - 1);
        if (start > end) break;
        jobs.push({ index: i, start, end });
    }
    log(`分 ${jobs.length} 片，每片约 ${chunk} 字节`);

    const t0 = Date.now();
    let done = 0;
    let failed = 0;
    const workers = Array.from({ length: CONCURRENCY }, async () => {
        while (jobs.length) {
            const job = jobs.shift();
            if (!job) break;
            const r = await fetchPart(job.index, job.start, job.end);
            done++;
            if (r.ok) {
                if (done % 4 === 0 || done === jobs.length + 1) {
                    const pct = ((done / (jobs.length + 1)) * 100).toFixed(0);
                    log(`进度 ${done}/${jobs.length + 1} (${pct}%)`);
                }
            } else {
                failed++;
                log(`✗ 分片 ${job.index} 失败：${r.error}`);
            }
        }
    });
    await Promise.all(workers);

    if (failed > 0) {
        throw new Error(`${failed} 个分片下载失败`);
    }

    // 合并
    log("合并分片…");
    const out = fs.createWriteStream(outFile);
    for (let i = 0; i < CONCURRENCY; i++) {
        const p = path.join(partDir, `part-${i}`);
        if (!fs.existsSync(p)) continue;
        out.write(fs.readFileSync(p));
    }
    await new Promise((res, rej) => {
        out.on("finish", res);
        out.on("error", rej);
        out.end();
    });

    const size = fs.statSync(outFile).size;
    log(`合并完成 ${size} 字节（期望 ${total}）`);
    if (size !== total) {
        throw new Error(`大小不符：${size} != ${total}`);
    }

    // 校验 SHA256
    log("校验 SHA256…");
    const h = crypto.createHash("sha256");
    h.update(fs.readFileSync(outFile));
    const actual = h.digest("hex");
    if (actual !== sha) {
        throw new Error(`SHA256 不符：${actual} != ${sha}`);
    }
    log(`✓ SHA256 校验通过`);

    // 放入 Electron 官方缓存。
    // ⚠️ 缓存目录名 = **下载 URL（去掉文件名）的 SHA256**，不是 zip 自身的 SHA256 ——
    // 见 @electron/get/dist/cjs/Cache.js 的 getCacheDirectory()。用 zip 哈希会放错地方，
    // 导致 install.js 仍然去 GitHub 下载并 ETIMEDOUT。
    const downloadUrl = `${OFFICIAL}/${FILE}`;
    const parsed = new URL(downloadUrl);
    const strippedUrl = `${parsed.origin}${parsed.pathname
        .split("/")
        .slice(0, -1)
        .join("/")}`;
    const cacheDirName = crypto
        .createHash("sha256")
        .update(strippedUrl)
        .digest("hex");
    const cacheDir = path.join(cacheRoot, cacheDirName);
    fs.mkdirSync(cacheDir, { recursive: true });
    const dest = path.join(cacheDir, FILE);
    fs.copyFileSync(outFile, dest);
    log(`✓ 已放入缓存：${dest}`);
    log(`  （缓存目录名 = SHA256("${strippedUrl}") = ${cacheDirName.slice(0, 16)}…）`);

    // 清理临时目录
    try {
        fs.rmSync(workDir, { recursive: true, force: true });
    } catch {}
    log(`总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => {
    console.error("失败：", e.message || e);
    process.exitCode = 1;
});
