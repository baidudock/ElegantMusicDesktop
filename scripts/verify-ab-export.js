/**
 * AB 片段导出：真实音频文件端到端验收。
 *
 * 装配测试（exporter.assembly.test.ts）用的是人造 Uint8Array，
 * 本夹具改用**真实 CBR MP3**（含 ID3 标签与真实帧结构），驱动产品里
 * 原样的 exporter.ts / export.pure.ts / exporter-fs.ts，真实读字节、
 * 真实裁剪、真实落盘，再用 music-metadata 独立量产出文件时长。
 *
 * 判据来自设计契约：为避免把音频帧切在中间，起点向前、终点向后
 * 各留 0.05s 余量 → 产出恒比区间多约 0.1s，且**与区间长度无关**。
 * 帧对齐带来 ±0.03s 波动，故取正向余量带 (0.02, 0.2)，并额外要求
 * 多个区间的偏差极差 < 0.1s（防「比例误差」伪装成余量）。
 *
 * 驱动层说明：Electron 的 contextBridge 暴露对象冻结且不可配置，
 * 保存对话框无法在 CDP 里替换，因此这里用 Node module hooks 提供
 * trackPlayer / fsUtil / dialogUtil 的等价替身；被验证的裁剪、映射、
 * 落盘代码全部是产品原样代码。UI 交互与面板由
 * verify:desktop / tmp/verify-ab-export-cdp.js 真机覆盖。
 *
 * 素材：优先 tmp/acceptance-audio/test-track.mp3（真实素材）；
 * 不存在时用 ffmpeg 生成一段 150s / 128kbps CBR MP3，夹具自包含。
 * 也可用 --source=<path> 指定任意音频文件。
 */

// 本文件由 Node 直接执行（`npm run verify:ab-export`），是 CommonJS 脚本；
// require 是有意为之，不是 TypeScript 模块里的误用。
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { parseFile } = require("music-metadata");
const nodeModule = require("node:module");

const registerHooks = nodeModule.registerHooks;
const repoRoot = process.cwd();
const srcRoot = path.join(repoRoot, "src");
const outDir = path.resolve(repoRoot, "tmp/verify-ab-export");
fs.mkdirSync(outDir, { recursive: true });

const mk = (code) => "data:text/javascript," + encodeURIComponent(code);

/** 找一个可用素材；没有就用 ffmpeg 现生成一段 CBR MP3 */
function prepareSource() {
    const arg = process.argv.find((a) => a.startsWith("--source="));
    if (arg) {
        const p = path.resolve(repoRoot, arg.slice("--source=".length));
        if (!fs.existsSync(p)) throw new Error(`找不到 --source 指定的文件：${p}`);
        return p;
    }
    const preferred = path.resolve(repoRoot, "tmp/acceptance-audio/test-track.mp3");
    if (fs.existsSync(preferred)) return preferred;

    const generated = path.join(outDir, "source-cbr-128k.mp3");
    if (!fs.existsSync(generated)) {
        execFileSync(
            "ffmpeg",
            [
                "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=150",
                "-c:a", "libmp3lame", "-b:a", "128k",
                "-id3v2_version", "3", "-write_id3v1", "1",
                "-metadata", "title=AB export acceptance fixture",
                generated,
            ],
            { stdio: "pipe" },
        );
    }
    return generated;
}

(async () => {
    const srcPath = prepareSource();
    const sourceMeta = await parseFile(srcPath);
    const duration = sourceMeta.format.duration;
    const srcSize = fs.statSync(srcPath).size;

    console.log("=== 源音频 ===");
    console.log(
        JSON.stringify(
            {
                file: path.relative(repoRoot, srcPath).replace(/\\/g, "/"),
                size: srcSize,
                duration: +duration.toFixed(3),
                bitrate: sourceMeta.format.bitrate,
                codec: sourceMeta.format.codec,
                codecProfile: sourceMeta.format.codecProfile,
                bytesPerSecond: +(srcSize / duration).toFixed(3),
                note: "size/duration 与标称比特率的差值来自 ID3 标签",
            },
            null,
            2,
        ),
    );

    const srcUrl = pathToFileURL(srcPath).href;
    globalThis.__e2e = {
        duration,
        readFileBytes: async (p) => new Uint8Array(fs.readFileSync(p)),
        writeFileBytes: async (p, bytes) => {
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, Buffer.from(bytes));
        },
        addFileScheme: (p) => pathToFileURL(p).href,
        currentMusic: {
            platform: "本地",
            url: srcUrl,
            title: "acceptance-fixture",
            artist: "verify-ab-export",
        },
    };

    // measureAudioDuration 用 new Audio() 读 metadata；Node 里装等价桩，
    // 回报由 music-metadata 独立量出的真实时长。
    const AudioStub = class {
        constructor() {
            this.preload = "";
            this.onloadedmetadata = null;
            this.onerror = null;
            this.duration = globalThis.__e2e.duration;
            this._src = "";
        }
        removeAttribute() {}
        set src(value) {
            this._src = value;
            setTimeout(() => {
                if (this.duration > 0) this.onloadedmetadata?.();
                else this.onerror?.();
            }, 0);
        }
        get src() {
            return this._src;
        }
    };
    globalThis.Audio = AudioStub;
    // 本地文件分支不应发起网络请求
    globalThis.fetch = async () => {
        throw new Error("本地文件分支不应发起 fetch");
    };

    const utilsStub = mk(`
export const dialogUtil = {
  async showSaveDialog() {
    return { canceled: false, filePath: globalThis.__e2e.outPath };
  },
};
export const fsUtil = {
  addFileScheme: (p) => globalThis.__e2e.addFileScheme(p),
  readFileBytes: async (p) => globalThis.__e2e.readFileBytes(p),
  writeFileBytes: async (p, bytes) => globalThis.__e2e.writeFileBytes(p, bytes),
};
`);
    const trackPlayerStub = mk(`
const obj = {
  get progress() {
    return { currentTime: 0, duration: globalThis.__e2e.duration };
  },
  get currentMusic() { return globalThis.__e2e.currentMusic; },
  getCurrentMediaSource() { return null; },
};
export default obj;
`);
    const specMocks = new Map([
        ["@/common/media-util", mk(`export function getInternalData(item, key) { return item?.internal?.[key]; }`)],
        ["@/common/constant", mk(`export const localPluginName = "本地";`)],
        ["@shared/service-manager/renderer", mk(`export default { RequestForwarderService: { forwardRequest: (u) => u } };`)],
        ["@/common/normalize-util", mk(`export function encodeUrlHeaders(url) { return url; }`)],
        ["@shared/utils/renderer", utilsStub],
        ["@renderer/core/track-player", trackPlayerStub],
    ]);

    function aliasBase(specifier) {
        if (specifier.startsWith("@/")) return path.join(srcRoot, specifier.slice(2));
        if (specifier.startsWith("@shared/")) return path.join(srcRoot, "shared", specifier.slice(8));
        if (specifier.startsWith("@renderer/")) return path.join(srcRoot, "renderer", specifier.slice(10));
        return null;
    }
    const typeStub = mk("export const __typeOnly = undefined;");
    registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specMocks.has(specifier)) {
                return { url: specMocks.get(specifier), shortCircuit: true };
            }
            const base = aliasBase(specifier);
            if (base) {
                for (const suffix of [".ts", ".tsx", ".js", "/index.ts"]) {
                    if (fs.existsSync(base + suffix)) {
                        return { url: pathToFileURL(base + suffix).href, shortCircuit: true };
                    }
                }
                return { url: typeStub, shortCircuit: true };
            }
            return nextResolve(specifier, context);
        },
    });

    const exporter = await import(
        pathToFileURL(path.join(srcRoot, "renderer/core/ab-loop/exporter.ts")).href,
    );
    const pure = await import(
        pathToFileURL(path.join(srcRoot, "renderer/core/ab-loop/export.pure.ts")).href,
    );

    // 区间按素材时长取相对位置，任意长度的素材都能跑
    const cases = [
        { a: 0.5, b: 2.5 },
        { a: duration * 0.1, b: duration * 0.1 + 10 },
        { a: duration * 0.3, b: duration * 0.3 + 20 },
        { a: duration * 0.6, b: duration * 0.6 + 20 },
    ].map((c) => ({ a: +c.a.toFixed(3), b: +c.b.toFixed(3) }));

    console.log("\n=== 导出结果 ===");
    const rows = [];
    let pass = 0;
    for (const c of cases) {
        const outPath = path.join(outDir, `segment-${c.a}-${c.b}.mp3`);
        fs.rmSync(outPath, { force: true });
        globalThis.__e2e.outPath = outPath;

        const result = await exporter.exportAbSegment(c, { filePath: outPath });
        if (!result.ok) {
            console.log(`FAIL  ${c.a}–${c.b}s  → ${result.reason} ${result.error || ""}`);
            rows.push({ range: `${c.a}-${c.b}`, ok: false, reason: result.reason });
            continue;
        }

        const stat = fs.statSync(outPath);
        let measured = null;
        let codec = null;
        try {
            const m = await parseFile(outPath);
            measured = m.format.duration;
            codec = m.format.codec;
        } catch {
            measured = null;
        }

        const expected = +(c.b - c.a).toFixed(3);
        const delta = measured === null ? null : +(measured - expected).toFixed(3);
        const byteRange = pure.computeByteRange(c, srcSize, duration);
        const row = {
            range: `${c.a}-${c.b}`,
            expectedSec: expected,
            byteRange,
            writtenBytes: result.bytes,
            fileBytes: stat.size,
            measuredSec: measured === null ? null : +measured.toFixed(3),
            deltaSec: delta,
            codec,
            // 契约：正向恒定余量（前 0.05s + 后 0.05s），与区间长度无关
            ok:
                measured !== null &&
                stat.size > 0 &&
                stat.size < srcSize &&
                delta > 0.02 &&
                delta < 0.2,
        };
        rows.push(row);
        if (row.ok) pass += 1;
        console.log(
            `${row.ok ? "PASS" : "FAIL"}  ${c.a}–${c.b}s  ` +
                `期望 ${expected}s / 量得 ${row.measuredSec}s / 偏差 ${delta}s  ` +
                `字节区间 [${byteRange.start}, ${byteRange.end}]  ` +
                `落盘 ${stat.size}B  codec=${codec}`,
        );
    }

    const deltas = rows.filter((r) => r.deltaSec !== null).map((r) => r.deltaSec);
    const spread =
        deltas.length > 1
            ? +(Math.max(...deltas) - Math.min(...deltas)).toFixed(3)
            : null;
    const constantOk = deltas.length === cases.length && spread < 0.1;

    console.log(`\n${pass}/${cases.length} 通过（正向余量带 0.02–0.2s）`);
    console.log(
        `余量恒定性：${deltas.join(" / ")}s，极差 ${spread}s ` +
            `${constantOk ? "PASS" : "FAIL"}（设计值 0.1s = 前 0.05s + 后 0.05s）`,
    );
    fs.writeFileSync(
        path.join(outDir, "report.json"),
        JSON.stringify(
            {
                source: {
                    file: path.relative(repoRoot, srcPath).replace(/\\/g, "/"),
                    size: srcSize,
                    duration,
                },
                rows,
                spread,
                constantOk,
            },
            null,
            2,
        ),
    );
    process.exitCode = pass === cases.length && constantOk ? 0 : 1;
})().catch((e) => {
    console.error("验证异常：", e.stack || e.message);
    process.exitCode = 1;
});
