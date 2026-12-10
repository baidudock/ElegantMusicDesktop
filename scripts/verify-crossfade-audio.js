/**
 * crossfade 听感验收：把「系统实际播出的声音」录下来，做客观判定 + 留下可回放的 WAV。
 *
 * 用法：
 *   npm run verify:crossfade-audio
 *   npm run verify:crossfade-audio -- --out tmp/crossfade-audio-results.json
 *
 * 前置：
 *   1. npm run package && npm run deploy:portable（需要入库便携版）
 *   2. Windows + 启用「立体声混音 / Stereo Mix」（录音用）；脚本会自动探测设备名
 *   3. ffmpeg 在 PATH 里；python3 可用（调用 scripts/audio-lab.py 分析）
 *
 * 它做什么：
 *   1. 启动 ffmpeg 录「立体声混音」（= 系统实际送出的声音，含应用播放的内容）
 *   2. 起隔离实例，播种 audio-lab 生成的一对**可辨别**素材
 *      （track-a = 440Hz 连续音；track-b = 唯一频率指纹，能反推内容位置）
 *   3. 播放第一首 → seek 到接近结尾 → 交叉发生 → 录完
 *   4. 把录音交给 audio-lab.py 做四项判定：
 *      无音量台阶 / 无爆音 / 无断层 / 无「从头重播」
 *   5. 产出录音 WAV 供人耳 A/B 对照（听不清也能看波形与频谱）
 *
 * 为什么用「录音」而不是让人守着听：
 *   人耳结论不可复现、不可存档、也没法在事后核对数值。
 *   录下来之后：① 判据可自动跑；② 结论可复现；③ 人耳随时回放对照；
 *   ④ 录音本身也是给人耳那三项（衔接是否突兀）的**证据**，
 *      人工听的是录音而不是现场，避免「当时没听清」。
 *
 * 关键姿势：
 *   - 立体声混音是中文设备名，ffmpeg 的 dshow 匹配不了中文，
 *     必须用 `-list_devices` 打出的 Alternative name（ASCII 的 device_cm/wave GUID）。
 *   - 交叉不是 seek 那一刻立刻发生（预取下一首是异步的），
 *     必须持续采样直到第二元素出现（见 PITFALLS B13）。
 *   - 录音要覆盖到「交叉结束后主元素接续播放」一段，
 *     否则「是否从头重播」无从判定。
 */
/* eslint-disable @typescript-eslint/no-require-imports */

const { spawn, spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const noCross = process.argv.includes("--no-cross");
const reporter = H.makeReporter(
    noCross
        ? "tmp/verify-crossfade-audio-nocross-results.json"
        : "tmp/verify-crossfade-audio-results.json",
);
const { assert, finalize } = reporter;
const report = { mode: noCross ? "no-cross" : "cross" };

const PY = process.platform === "win32" ? "python" : "python3";
const AUDIO_LAB = path.join(H.repoRoot, "scripts", "audio-lab.py");

/** 立体声混音设备名（Windows 本地化，可能是中文，必须探测） */
function detectStereoMix() {
    // ffmpeg 的设备列表走 **stderr**；且它可能以 0 退出（不抛异常），
    // 所以不能只靠 catch 分支取 stderr —— 必须用 spawnSync 同时拿两份输出。
    const r = spawnSync(
        "ffmpeg",
        ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
        { encoding: "utf8" },
    );
    const listing = `${r.stdout || ""}${r.stderr || ""}`;
    const lines = listing.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        if (!/立体声混音|stereo\s*mix/i.test(lines[i])) {
            continue;
        }
        // 优先用 Alternative name（ASCII），ffmpeg 的 dshow 匹配不了中文名
        const alt = lines[i + 1] || "";
        const m = alt.match(/Alternative name "([^"]+)"/);
        if (m) {
            return { device: m[1], label: lines[i].trim() };
        }
        const q = lines[i].match(/"([^"]+)"/);
        if (q) {
            return { device: q[1], label: lines[i].trim() };
        }
    }
    return null;
}

/** 开始录音，返回 { stop() } */
function startRecording(outWav, device, seconds) {
    const child = spawn(
        "ffmpeg",
        [
            "-hide_banner",
            "-loglevel", "error",
            "-f", "dshow",
            "-i", `audio=${device}`,
            "-t", String(seconds),
            "-ar", "48000",
            "-ac", "2",
            outWav,
            "-y",
        ],
        // stdin 保持打开：停止时写入 'q' 让 ffmpeg 正常收尾并 finalize WAV 头。
        // 直接 kill() 会让头部的帧数字段停在占位值 0x3FFFFFFF（= 22369 秒），
        // 后续按 getnframes() 推算的时长/有声区全部失真。
        { stdio: ["pipe", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (c) => {
        stderr += c.toString();
    });
    return {
        child,
        get stderr() {
            return stderr;
        },
        async stop() {
            try {
                child.stdin.write("q");
                child.stdin.end();
            } catch {}
            // 给 ffmpeg 收尾时间；超时才强杀（强杀会毁掉 WAV 头）
            const exited = await new Promise((resolve) => {
                const timer = setTimeout(() => resolve(false), 4000);
                child.once("exit", () => {
                    clearTimeout(timer);
                    resolve(true);
                });
            });
            if (!exited) {
                try {
                    child.kill();
                } catch {}
            }
            await H.sleep(600);
        },
    };
}

(async () => {
    let env;
    let recorder;
    try {
        // ---- 0) 环境前置 ----
        const mix = detectStereoMix();
        if (!mix) {
            throw new Error(
                "找不到「立体声混音 / Stereo Mix」设备。\n" +
                "请在 Windows「控制面板 → 声音 → 录制」里启用它，或改用其它录音设备。",
            );
        }
        report.stereoMix = { label: mix.label };

        // ---- 1) 素材：audio-lab 生成的可辨别的一对 ----
        const audioDir = path.join(H.repoRoot, "tmp", "audio-lab", "audio");
        if (!fs.existsSync(path.join(audioDir, "track-a.wav"))) {
            execFileSync(PY, [AUDIO_LAB, "gen", "--out", audioDir], {
                stdio: "inherit",
            });
        }

        // ---- 2) 隔离实例 ----
        env = H.prepareEnvironment(
            { ...args, audioDir: H.pathRelative(audioDir) },
            "crossfade-audio",
        );
        H.writeConfig(env.configPath, (c) => {
            c["audioDsp.enabled"] = !noCross;
            c["visualization.enabled"] = false;
            // 验收环境直连（不涉及更新，但保持一致）
            c["network.proxy.enabled"] = false;
            c["network.proxy.smartEnabled"] = false;
        });
        report.environment = {
            app: H.pathRelative(env.exe),
            audioDir: H.pathRelative(audioDir),
            port: env.port,
        };
        console.log(
            `隔离实例：${report.environment.app}\n` +
            `素材目录：${report.environment.audioDir}\n` +
            `录音设备：${mix.label}`,
        );

        // ---- 3) 先起录音，再起应用（否则漏掉开头）----
        const outDir = path.join(H.repoRoot, "tmp", "audio-lab", "out");
        fs.mkdirSync(outDir, { recursive: true });
        const wavPath = path.join(
            outDir,
            noCross ? "capture-nocross.wav" : "capture-crossfade.wav",
        );
        recorder = startRecording(wavPath, mix.device, 180);
        await H.sleep(1200);

        let child = null;
        let conn = null;
        try {
            await H.waitPortFree(env.port);
            child = await H.ensureApp(env.exe, env.port);
            conn = await H.connect(env.port);
            const { ws, send, evaluate } = conn;
            await H.waitReady(evaluate);

            const scanned = await H.seedAndReload({
                send,
                evaluate,
                audioDir: env.audioDir,
            });
            report.scanned = scanned;
            assert("本地音乐库扫描到 ≥2 首", scanned >= 2, `scanned=${scanned}`);

            const playing = await H.playFirst(evaluate);
            assert("第一首能正常播放", !!playing);
            // 音量拉到 1.0，避免默认音量过低导致录音信噪比差。
            // 直接写元素 volume：交叉基准音量取自 getEffectiveVolume()，
            // 而它读的是 store 里的 userVolume —— 元素音量与基准不一致会有偏差，
            // 所以这里同时写 localStorage 与元素本身。
            await evaluate(
                "(() => { try { localStorage.setItem('volume', '1'); } catch {} })()",
            );
            await evaluate(`(() => { if (window.ad) window.ad.volume = 1; })()`);

            const duration = await evaluate(
                "(() => window.ad ? window.ad.duration : null)()",
            );
            report.duration = duration;
            console.log(`\n正在播放，时长 ${Number(duration).toFixed(1)} 秒`);

            // seek 到「距结尾 8 秒」，交叉窗口 3 秒 → 落在窗口内
            const seekTarget = Math.max(0, (Number(duration) || 30) - 8);
            await evaluate(
                `(() => { if (window.ad) window.ad.currentTime = ${seekTarget}; })()`,
            );
            console.log("已 seek 到距结尾 8 秒处，等待交叉……");

            // ---- 4) 等交叉真的发生，并持续到交叉结束后（要看接续）----
            let crossed = false;
            let crossedAt = null;
            let secondaryAtFadeStart = null;
            const deadline = Date.now() + 120000;
            while (Date.now() < deadline) {
                const s = await evaluate(H.EXP.SAMPLE);
                if (s.secondary) {
                    if (!crossed) {
                        crossed = true;
                        crossedAt = Date.now();
                        secondaryAtFadeStart = s.secondary;
                        console.log(
                            "  交叉已开始（第二元素出现）" +
                            `  主音量 ${s.primary?.volume}  次音量 ${s.secondary.volume}`,
                        );
                    }
                } else if (crossed) {
                    const after = await evaluate(H.EXP.SAMPLE);
                    console.log(
                        "  交叉结束，主元素接续位置 " +
                        `${after.primary?.currentTime?.toFixed(2)} 秒`,
                    );
                    report.continuationSeconds = after.primary?.currentTime ?? null;
                    report.secondaryAtFadeStart = secondaryAtFadeStart;
                    // 再录 2 秒，把接续段也录进去
                    await H.sleep(2000);
                    break;
                }
                await H.sleep(80);
            }
            if (!noCross) {
                assert("交叉真的发生了（录到第二元素）", crossed);
            }
            report.crossed = crossed;

            ws.close();
        } finally {
            if (conn?.ws) {
                try {
                    conn.ws.close();
                } catch {}
            }
            H.killTree(child);
        }

        // ---- 5) 停录音 ----
        await recorder.stop();
        recorder = null;
        if (!fs.existsSync(wavPath)) {
            throw new Error(`录音文件没生成：${wavPath}`);
        }
        const size = fs.statSync(wavPath).size;
        report.capture = { path: H.pathRelative(wavPath), bytes: size };
        console.log(`\n录音完成：${report.capture.path}（${(size / 1024 / 1024).toFixed(1)} MB）`);

        // ---- 6) 分析 ----
        const repPath = path.join(outDir, "capture-analysis.json");
        let analysis = {};
        try {
            const stdout = execFileSync(
                PY,
                [AUDIO_LAB, "analyze", "--wav", wavPath, "--out", repPath],
                { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
            );
            analysis = JSON.parse(stdout);
        } catch (e) {
            analysis = JSON.parse(fs.readFileSync(repPath, "utf8"));
        }
        report.analysis = analysis;

        const v = analysis.verdicts || {};
        if (noCross) {
            // 关闭态判据与交叉态不同：没有淡出包络，核心是「切歌空档」与
            // 「下一首是否从第 0 秒开始」。空档优先用窄带指纹边界
            // （对录音底噪免疫），宽带 RMS 静音仅作旁证输出。
            assert(
                "切歌边界可测（A 带消失后检测到 B 指纹）",
                analysis.ok === true,
                analysis.error || `A 末=${analysis.aEnd}s B 起=${analysis.bOnset}s`,
            );
            assert(
                "无断层（切歌空档 ≤60ms）",
                v.noDropout === true,
                `指纹空档=${analysis.fingerprintGapMs}ms（宽带静音=${analysis.internalSilenceMs}ms，阈值 60ms）`,
            );
            assert(
                "下一首从第 0 秒开始（关闭态语义不变）",
                v.noReplayFromStart === true,
                `B 首槽频率=${analysis.bFirstFreq}Hz`,
            );
        } else {
            assert("录音里有声音", !analysis.error, analysis.error || "");
            assert("无音量台阶（淡出包络连续）", v.noVolumeStep === true,
                `淡出窗口 ${analysis.envelopeFrameCount} 帧中跳变帧=${analysis.envelopeJumpFrames}（阈值 3）` +
                ` 中位帧差=${analysis.envelopeMedianDiff} 最大帧差=${analysis.envelopeMaxDiff}` +
                (analysis.aBandSuspicious
                    ? ` 【A 带基线 ${analysis.aBaseAmplitude} 超过素材幅度 0.25，测量被 B 曲串扰，` +
                      `本项结论不可信；fadeStart 定位也会漂移 —— 见 PITFALLS B42】`
                    : ""));
            assert("无爆音（样本跳变未超正弦上限）", v.noClick === true,
                `最大跳变=${analysis.maxSampleJump} 理论上限=${analysis.theoreticalSineJump}`);
            assert("无断层（有声区内部无静音间隙）", v.noDropout === true,
                `内部静音=${analysis.internalSilenceMs}ms @${analysis.internalSilenceAt}s（阈值 60ms）`);
            assert("无从头重播（内容位置继续前进）", v.noReplayFromStart === true,
                `接续后首个位置=${analysis.firstContentPosAfterFade} 期望≥${analysis.expectedContentPos}`);
        }
    } catch (e) {
        assert("验收脚本执行无异常", false, e?.stack || String(e));
    } finally {
        if (recorder) {
            await recorder.stop();
        }
        if (env) {
            try {
                H.writeConfig(env.configPath, (c) => {
                    c["audioDsp.enabled"] = false;
                    c["visualization.enabled"] = false;
                    delete c["network.proxy.enabled"];
                    delete c["network.proxy.smartEnabled"];
                });
            } catch {}
        }
        finalize(args.out, report);
    }
})();
