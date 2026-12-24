/**
 * 通用 GitHub Release 资产并发分片下载器
 *
 * 背景：本机直连 GitHub Releases 极慢（Electron 二进制实测 7.6 KB/s），
 * 单走代理也不稳（range 请求超时）。本脚本用多并发小分片请求 +
 * 失败分片增量续传，绕过单连接带宽限制。
 *
 * 用法：
 *   node scripts/fetch-asset-mirror.js <url> <outFile> [expectedSha256]
 *
 * 例：
 *   node scripts/fetch-asset-mirror.js \
 *     "https://github.com/jrsoftware/issrc/releases/download/is-6_7_3/innosetup-6.7.3.exe" \
 *     tmp/tools/innosetup-6.7.3.exe \
 *     9c73c3bae7ed48d44112a0f48e66742c00090bdb5bef71d9d3c056c66e97b732
 *
 * 分片策略：每片 CHUNK 字节，MAX_CONCURRENCY 路并发。
 * 每片用 Range 请求取 [start+have, end]，失败重试并续传。
 */

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const URL = process.argv[2];
const OUT = process.argv[3];
const EXPECTED = process.argv[4] || null;

const CHUNK = 1 << 20; // 1 MiB
const MAX_CONCURRENCY = 8;
const MAX_RETRY = 6;

function log(...a) {
    console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

async function remoteSize() {
    const res = await fetch(URL, { method: "HEAD", redirect: "follow" });
    if (!res.ok) throw new Error(`HEAD HTTP ${res.status}`);
    const len = Number(res.headers.get("content-length"));
    if (!len) throw new Error("HEAD 无 content-length");
    return len;
}

async function fetchRange(start, end) {
    const res = await fetch(URL, {
        headers: { Range: `bytes=${start}-${end}` },
        redirect: "follow",
    });
    if (!res.ok && res.status !== 206) {
        throw new Error(`HTTP ${res.status}`);
    }
    return Buffer.from(await res.arrayBuffer());
}

async function downloadPart(index, start, end, partPath) {
    const want = end - start + 1;
    let have = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
    for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
        if (have >= want) return true;
        try {
            const buf = await fetchRange(start + have, end);
            if (!buf.length) throw new Error("空响应");
            fs.appendFileSync(partPath, buf);
            have += buf.length;
        } catch (e) {
            if (attempt === MAX_RETRY - 1) {
                log(`✗ 分片 ${index} 失败：${e.message}`);
                return false;
            }
            await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        }
    }
    return have >= want;
}

async function main() {
    const total = await remoteSize();
    log(`目标 ${total} 字节 · ${Math.ceil(total / CHUNK)} 片`);

    const partDir = `${OUT}.parts`;
    fs.mkdirSync(partDir, { recursive: true });
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });

    const jobs = [];
    for (let i = 0; i * CHUNK < total; i++) {
        const start = i * CHUNK;
        const end = Math.min(total - 1, start + CHUNK - 1);
        jobs.push({ index: i, start, end });
    }

    const t0 = Date.now();
    let done = 0;
    let failed = 0;
    let cursor = 0;
    const workers = Array.from({ length: MAX_CONCURRENCY }, async () => {
        while (true) {
            const job = jobs[cursor++];
            if (!job) break;
            const pp = path.join(partDir, `p-${job.index}`);
            const ok = await downloadPart(job.index, job.start, job.end, pp);
            done++;
            if (!ok) failed++;
            if (done % 10 === 0 || done === jobs.length) {
                const pct = ((done / jobs.length) * 100).toFixed(0);
                log(`进度 ${done}/${jobs.length} (${pct}%)  ${(done / ((Date.now() - t0) / 1000)).toFixed(1)} 片/s`);
            }
        }
    });
    await Promise.all(workers);

    if (failed > 0) throw new Error(`${failed} 片下载失败`);

    log("合并…");
    const out = fs.createWriteStream(OUT);
    for (let i = 0; i < jobs.length; i++) {
        const p = path.join(partDir, `p-${i}`);
        if (fs.existsSync(p)) out.write(fs.readFileSync(p));
    }
    await new Promise((res, rej) => {
        out.on("finish", res);
        out.on("error", rej);
        out.end();
    });

    const size = fs.statSync(OUT).size;
    log(`完成 ${size} 字节（期望 ${total}）`);
    if (size !== total) throw new Error("大小不符");

    const h = crypto.createHash("sha256");
    h.update(fs.readFileSync(OUT));
    const actual = h.digest("hex");
    if (EXPECTED && actual !== EXPECTED) {
        throw new Error(`SHA256 不符：${actual} != ${EXPECTED}`);
    }
    log(`✓ SHA256 ${actual}`);
    fs.rmSync(partDir, { recursive: true, force: true });
    log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((e) => {
    console.error("失败：", e.message || e);
    process.exitCode = 1;
});
