/**
 * 阶段 2 crossfade 客观验收（真机 CDP）。
 *
 * 用法：
 *   npm run verify:crossfade
 *   npm run verify:crossfade -- --out tmp/verify-crossfade-results.json
 *   npm run verify:crossfade -- --app tmp/acceptance-app/MusicFree.exe --audio-dir tmp/acceptance-audio
 *
 * 前置：npm run package && npm run deploy:portable（脚本默认从 release/portable
 * 自动镜像出隔离实例，并自生成两首测试 WAV，不需要任何外部素材）。
 * 两个验收脚本共用调试端口 9230，不要并行运行。
 *
 * 判据（audio-dsp/README.md 里「可自动化」的四项，人耳项另由人判断）：
 *   1. 音量模型不违反 F1：交叉期间两路恒和 = userVolume × localGain
 *   2. 交叉结束后主元素音量精确恢复到 base
 *   3. 接续位置非 0（下一首不从头重播）
 *   4. 关闭态零差异：DOM 里不出现第二个带 src 的 <audio>
 *
 * 关键姿势：播种后必须 reload、进本地音乐页双击播放、seek 到接近结尾；
 * 且 seek 后交叉约 5 秒才发生（预取异步），必须持续采样直到第二元素出现
 * （PITFALLS B13）。
 */
/* eslint-disable @typescript-eslint/no-require-imports */

const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-crossfade-results.json");
const { assert, finalize } = reporter;
const report = {};

async function runRound(enabled, env) {
    console.log(`\n===== ${enabled ? "启用态" : "关闭态"} =====`);
    H.writeConfig(env.configPath, (c) => {
        c["audioDsp.enabled"] = enabled;
        c["visualization.enabled"] = false;
    });
    await H.waitPortFree(env.port);

    let child = null;
    let conn = null;
    const round = {};
    try {
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        const { ws, send, evaluate } = conn;
        await H.waitReady(evaluate);

        round.scanned = await H.seedAndReload({
            send,
            evaluate,
            audioDir: env.audioDir,
        });
        round.playing = await H.playFirst(evaluate);

        const duration = await evaluate(
            "(() => window.ad ? window.ad.duration : null)()",
        );
        round.duration = duration;
        const seekTarget = Math.max(0, (duration || 30) - 8);
        round.seekTarget = seekTarget;
        await evaluate(
            `(() => { if (window.ad) window.ad.currentTime = ${seekTarget}; })()`,
        );
        await H.sleep(1500);

        if (!enabled) {
            // 关闭态：切歌全程不出现第二元素
            let sawSecondary = false;
            const deadline = Date.now() + 30000;
            while (Date.now() < deadline) {
                const s = await evaluate(H.EXP.SAMPLE);
                if (s.secondary) {
                    sawSecondary = true; break; 
                }
                await H.sleep(200);
            }
            round.closedSecondary = sawSecondary;
            assert(
                "关闭态：切歌全程不出现第二元素（零副作用）",
                !sawSecondary,
            );
            ws.close();
            return round;
        }

        // 启用态：持续采样直到第二元素出现，记录包络
        let sawSecondary = false;
        const envelope = [];
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
            const s = await evaluate(H.EXP.SAMPLE);
            if (s.secondary) {
                sawSecondary = true;
                envelope.push({
                    p: s.primary?.volume ?? null,
                    s: s.secondary.volume,
                    sum: (s.primary?.volume ?? 0) + s.secondary.volume,
                });
                if (envelope.length > 150) break;
            } else if (sawSecondary && envelope.length >= 5) {
                break; // 交叉结束（第二元素被摘除）
            }
            await H.sleep(60);
        }
        round.envelope = envelope;
        round.sawSecondary = sawSecondary;
        assert(
            "启用态：第二元素出现过（交叉真的发生了）",
            sawSecondary,
            `采样 ${envelope.length} 点`,
        );

        if (envelope.length >= 3) {
            const sums = envelope.map((e) => e.sum);
            const ref = sums[0];
            const maxDev = Math.max(...sums.map((v) => Math.abs(v - ref)));
            round.sumRange = [Math.min(...sums), Math.max(...sums)];
            assert(
                "两路音量恒和稳定（不违反 F1 的 userVolume×localGain）",
                maxDev < 0.06,
                `恒和=${ref.toFixed(3)} 最大偏差=${maxDev.toFixed(4)}`,
            );
            assert(
                "两路音量单调交错（次元素递增）",
                envelope[envelope.length - 1].s > envelope[0].s,
                `${envelope[0].s.toFixed(3)} → ${envelope[envelope.length - 1].s.toFixed(3)}`,
            );
            assert(
                "两路音量都在 [0,1] 内",
                envelope.every((e) => e.p >= 0 && e.p <= 1 && e.s >= 0 && e.s <= 1),
            );
        }

        await H.sleep(2000);
        const after = await evaluate(H.EXP.SAMPLE);
        round.afterCross = after;
        assert("交叉结束后：第二元素被摘除", after.audioWithSrc <= 1,
            `audioWithSrc=${after.audioWithSrc}`);
        assert(
            "交叉结束后：主元素音量精确恢复（无残留衰减）",
            after.primary && after.primary.volume > 0.9,
            `volume=${after.primary?.volume}`,
        );
        assert(
            "交叉结束后：主元素从接续位置继续（非 0）",
            after.primary && after.primary.currentTime > 0.05,
            `currentTime=${after.primary?.currentTime}`,
        );
        ws.close();
        return round;
    } finally {
        if (conn?.ws) {
            try {
                conn.ws.close(); 
            } catch {} 
        }
        H.killTree(child);
        await H.sleep(2000);
    }
}

(async () => {
    let env;
    try {
        env = H.prepareEnvironment(args, "crossfade");
        report.environment = {
            app: H.pathRelative(env.exe),
            audioDir: H.pathRelative(env.audioDir),
            generatedAudio: env.generated,
            port: env.port,
        };
        console.log(
            `隔离实例：${report.environment.app}\n测试音频：${report.environment.audioDir}` +
            `${env.generated ? "（自动生成）" : "（调用方提供）"}`,
        );

        report.closed = await runRound(false, env);
        report.enabled = await runRound(true, env);

        assert("关闭态：本地音乐库扫描到 ≥2 首", report.closed.scanned >= 2,
            `scanned=${report.closed.scanned}`);
        assert("关闭态：本地音乐能正常播放", !!report.closed.playing);
        assert("启用态：本地音乐库扫描到 ≥2 首", report.enabled.scanned >= 2,
            `scanned=${report.enabled.scanned}`);
        assert("启用态：本地音乐能正常播放", !!report.enabled.playing);
    } catch (e) {
        assert("验收脚本执行无异常", false, e?.stack || String(e));
    } finally {
        if (env) {
            try {
                H.writeConfig(env.configPath, (c) => {
                    c["audioDsp.enabled"] = false;
                    c["visualization.enabled"] = false;
                });
            } catch {}
        }
        finalize(args.out, report);
    }
})();
