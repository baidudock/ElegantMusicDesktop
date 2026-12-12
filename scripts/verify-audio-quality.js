/**
 * 音质判定真实音频端到端验证。
 *
 * 用 ffmpeg 现场生成几种真实编码的音频（不依赖外部素材），
 * 交给 core/audio-quality/pure.ts 解析，断言容器/码率/分级都符合预期。
 * 这样既不靠"构造字节"自欺，也不依赖会失效的在线素材。
 *
 * 用法：npm run verify:audio-quality
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const FIXTURES = path.join(ROOT, "tmp", "audio-quality-fixtures");

function findFfmpeg() {
    const candidates = [
        "ffmpeg",
        "C:/Users/Lenovo/AppData/Local/Microsoft/WinGet/Links/ffmpeg.exe",
    ];
    for (const c of candidates) {
        const r = spawnSync(c, ["-version"], { encoding: "utf8" });
        if (r.status === 0) {
            return c;
        }
    }
    return null;
}

function generate(ffmpeg, outName, codecArgs) {
    const out = path.join(FIXTURES, outName);
    const args = [
        "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        ...codecArgs, out, "-loglevel", "error",
    ];
    const r = spawnSync(ffmpeg, args, { encoding: "utf8" });
    if (r.status !== 0) {
        throw new Error(`生成 ${outName} 失败：${r.stderr || r.stdout}`);
    }
    return out;
}

async function main() {
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) {
        console.error("✗ 找不到 ffmpeg，无法生成真实音频夹具");
        process.exit(1);
    }
    fs.mkdirSync(FIXTURES, { recursive: true });

    generate(ffmpeg, "cbr320.mp3", ["-codec:a", "libmp3lame", "-b:a", "320k"]);
    generate(ffmpeg, "cbr128.mp3", ["-codec:a", "libmp3lame", "-b:a", "128k"]);
    generate(ffmpeg, "lossless.flac", ["-codec:a", "flac"]);
    generate(ffmpeg, "pcm.wav", ["-codec:a", "pcm_s16le"]);
    generate(ffmpeg, "aac.m4a", ["-codec:a", "aac", "-b:a", "192k"]);

    const { evaluateAudioQuality } = await import(
        `file://${path.join(ROOT, "src/renderer/core/audio-quality/pure.ts").replace(/\\/g, "/")}`,
    );

    const cases = [
        {
            file: "cbr320.mp3",
            check: (r) =>
                r.format.container === "MP3" &&
                r.grade === "high" &&
                r.format.bitrateKbps >= 300 &&
                r.confidence === "high",
            expect: "MP3 320k → high",
        },
        {
            file: "cbr128.mp3",
            check: (r) =>
                r.format.container === "MP3" &&
                r.grade === "low" &&
                r.format.bitrateKbps >= 100 &&
                r.format.bitrateKbps <= 160,
            expect: "MP3 128k → low",
        },
        {
            file: "lossless.flac",
            check: (r) => r.format.container === "FLAC" && r.grade === "lossless",
            expect: "FLAC → lossless",
        },
        {
            file: "pcm.wav",
            check: (r) =>
                r.format.container === "WAV" &&
                r.format.codec === "PCM" &&
                r.grade === "lossless" &&
                r.format.sampleRate === 44100 &&
                r.format.bitsPerSample === 16,
            expect: "WAV PCM 44.1k/16 → lossless",
        },
        {
            file: "aac.m4a",
            check: (r) => r.format.container === "M4A" && r.grade === "unknown",
            expect: "M4A 头部短读 → unknown（诚实兜底）",
        },
    ];

    let pass = 0;
    let fail = 0;
    console.log("音质判定真实音频验证（ffmpeg 现场生成）：\n");
    for (const c of cases) {
        const bytes = new Uint8Array(fs.readFileSync(path.join(FIXTURES, c.file)));
        const result = evaluateAudioQuality(bytes);
        const ok = c.check(result);
        const mark = ok ? "✓" : "✗";
        console.log(
            `  ${mark} ${c.file.padEnd(14)} ${c.expect}  [实测 ${result.format.container} / ${result.grade} / ${result.format.bitrateKbps ?? "-"}kbps]`,
        );
        if (ok) pass++;
        else fail++;
    }
    console.log(`\n结果：${pass}/${cases.length} 通过`);
    if (fail > 0) {
        process.exit(1);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
