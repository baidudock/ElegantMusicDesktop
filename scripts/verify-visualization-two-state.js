/**
 * 可视化开 / 关两态回归 + C1 互斥验收（真机 CDP）。
 *
 * 用法：
 *   npm run verify:visualization-two-state
 *   npm run verify:visualization-two-state -- --out tmp/visualization-results.json
 *
 * 前置同 verify:crossfade（默认自动镜像隔离实例 + 自生成测试音频）。
 * 两个验收脚本共用调试端口 9230，不要并行运行。
 *
 * 覆盖 audio-dsp/README.md 第 169 项与 stage2 设计文档 §8.5 的 C1：
 *   A. 两态下「拖动音量」：audio.volume 精确跟随、localStorage.volume 偏好回写、
 *      两态逐点一致（零差异）。
 *   B. 两态下「锁屏媒体键」：reload 前 hook MediaSession.setActionHandler，
 *      捕获 play/pause/nexttrack 并直接调用，两态行为一致。
 *   C. C1 互斥：关态切歌出现第二元素（对照组），开态同样流程全程不出现。
 *
 * 关键姿势（PITFALLS A14 / B15）：可视化开态必须走
 * appWindow.setVisualizationWindow(true) 真实建窗口，直接改 config 无效；
 * 阴性结论必须同时证明采样期间音频持续在播，否则是「没播所以没交叉」的假阴性。
 */
/* eslint-disable @typescript-eslint/no-require-imports */

const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-visualization-two-state-results.json");
const { assert, finalize } = reporter;
const report = {};
const VOL_SEQ = [0.2, 0.5, 0.9, 0.35];

async function runRound(vizOn, env) {
    const tag = vizOn ? "B" : "A";
    console.log(`\n===== 轮次 ${tag}：可视化${vizOn ? "开" : "关"} =====`);
    const round = { tag, vizOn };

    H.writeConfig(env.configPath, (c) => {
        c["audioDsp.enabled"] = true;
        c["visualization.enabled"] = false; // 开态一律走真实窗口
    });
    await H.waitPortFree(env.port);

    let child = null;
    let conn = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        const { ws, send, evaluate } = conn;
        await H.waitReady(evaluate);

        // SEED + 注入 media hook + reload + 等扫描（一次 reload 完成三件事）
        round.scanned = await H.seedAndReload({
            send,
            evaluate,
            audioDir: env.audioDir,
            injectMediaHook: true,
        });

        // 开态：真实创建可视化窗口（主进程写 config 并同步到 renderer）
        if (vizOn) {
            await evaluate(
                "window['@shared/utils'].appWindow.setVisualizationWindow(true)",
            );
            await H.sleep(2000);
        }

        round.cfg = await evaluate(H.EXP.READ_CFG);
        const list = await H.targets(env.port);
        round.pageTargets = list.filter((t) => t.type === "page").map((t) => t.url);
        round.hasVisualizationTarget = list.some(
            (t) =>
                t.type === "page" &&
                /visualization_window/i.test(t.url + " " + (t.title || "")),
        );

        round.playing = await H.playFirst(evaluate);

        // 拖动音量序列
        round.volumeSeq = [];
        for (const v of VOL_SEQ) {
            await evaluate(
                `(() => { if (window.ad) window.ad.volume = ${v}; return true; })()`,
            );
            await H.sleep(400);
            const actual = await evaluate("(() => window.ad ? window.ad.volume : null)()");
            const cfg = await evaluate(H.EXP.READ_CFG);
            round.volumeSeq.push({ set: v, actual, prefVolume: cfg.prefVolume });
        }

        // 交叉 / C1 采样必须直接基于 playFirst 的干净队列。
        // 不能先跑媒体键：nexttrack 会推进队列指针，可能让「下一首」缺失，
        // 交叉被白名单拒绝（实测 A 态对照组全程采不到第二元素）。
        round.replayPlaying = await H.waitPlaying(evaluate);
        const duration = await evaluate("(() => window.ad ? window.ad.duration : null)()");
        round.duration = duration;
        const seekTarget = Math.max(0, (duration || 30) - 8);
        round.seekTarget = seekTarget;
        await evaluate(`(() => { if (window.ad) window.ad.currentTime = ${seekTarget}; })()`);

        const sampleMs = vizOn ? 30000 : 60000; // 开态要采满全程才能断言「没有」
        const deadline = Date.now() + sampleMs;
        let sawSecondary = false;
        let maxWithSrc = 0;
        let playingSamples = 0;
        let total = 0;
        while (Date.now() < deadline) {
            let s;
            try {
                s = await evaluate(H.EXP.SAMPLE); 
            } catch {
                break; 
            }
            total++;
            maxWithSrc = Math.max(maxWithSrc, s.audioWithSrc);
            if (s.secondary) sawSecondary = true;
            if (s.primary && s.primary.hasSrc && !s.primary.paused) playingSamples++;
            if (!vizOn && sawSecondary) break; // 对照组出现即可停
            await H.sleep(100);
        }
        round.crossfade = { sawSecondary, maxWithSrc, playingSamples, total };

        // 锁屏媒体键放在交叉采样之后，避免污染交叉用的播放队列
        const mh = await evaluate(H.EXP.MEDIA_KEYS);
        round.mediaKeys = mh.keys;
        round.mediaHookError = mh.err;
        const before = await evaluate(H.EXP.PLAYER_STATE);
        await evaluate(
            "(() => { const h = window.__mediaHandlers || {}; if (h.pause) h.pause(); return true; })()",
        );
        await H.sleep(500);
        const afterPause = await evaluate(H.EXP.PLAYER_STATE);
        await evaluate(
            "(() => { const h = window.__mediaHandlers || {}; if (h.play) h.play(); return true; })()",
        );
        await H.sleep(500);
        const afterPlay = await evaluate(H.EXP.PLAYER_STATE);
        await evaluate(
            "(() => { const h = window.__mediaHandlers || {}; if (h.nexttrack) h.nexttrack(); return true; })()",
        );
        await H.sleep(1500);
        const afterNext = await evaluate(H.EXP.PLAYER_STATE);
        round.mediaStates = { before, afterPause, afterPlay, afterNext };

        if (vizOn) {
            try {
                await evaluate(
                    "window['@shared/utils'].appWindow.setVisualizationWindow(false)",
                );
            } catch {}
            await H.sleep(1000);
        }
        ws.close();
    } finally {
        if (conn?.ws) {
            try {
                conn.ws.close(); 
            } catch {} 
        }
        H.killTree(child);
        await H.sleep(2000);
    }
    return round;
}

(async () => {
    let env;
    try {
        env = H.prepareEnvironment(args, "viz-two-state");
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

        const A = await runRound(false, env);
        const B = await runRound(true, env);
        report.A = A;
        report.B = B;

        console.log("\n===== 对比断言 =====");

        assert("A 态：本地音乐扫描到 ≥2 首", A.scanned >= 2, `scanned=${A.scanned}`);
        assert("B 态：本地音乐扫描到 ≥2 首", B.scanned >= 2, `scanned=${B.scanned}`);
        assert("A 态：本地音乐能正常播放", !!A.playing);
        assert("B 态：本地音乐能正常播放", !!B.playing);

        assert("A 态：visualization.enabled = false（对照组确实未开）",
            A.cfg?.viz === false, `cfg=${JSON.stringify(A.cfg?.viz)}`);
        assert("B 态：visualization.enabled = true（主进程已同步到 renderer）",
            B.cfg?.viz === true, `cfg=${JSON.stringify(B.cfg?.viz)}`);
        assert("B 态：可视化窗口真实存在（CDP 多出可视化 page target）",
            B.hasVisualizationTarget || B.pageTargets.length > A.pageTargets.length,
            `A=${A.pageTargets.length} B=${B.pageTargets.length} vizTarget=${B.hasVisualizationTarget}`);

        const va = A.volumeSeq || [];
        const vb = B.volumeSeq || [];
        const volExact =
            va.length === VOL_SEQ.length &&
            va.every((x, i) => Math.abs((x.actual ?? -1) - VOL_SEQ[i]) < 0.002) &&
            vb.length === VOL_SEQ.length &&
            vb.every((x, i) => Math.abs((x.actual ?? -1) - VOL_SEQ[i]) < 0.002);
        assert("两态：音量最终值精确等于设定值（audio.volume 未被骨架二次改写）",
            volExact,
            `A=${va.map((x) => x.actual?.toFixed(3)).join("/")} B=${vb.map((x) => x.actual?.toFixed(3)).join("/")}`);
        assert("两态：音量序列逐点一致（零差异）",
            va.length === vb.length &&
            va.every((x, i) => Math.abs((x.actual ?? -1) - (vb[i]?.actual ?? -2)) < 0.002));
        const prefA = va.map((x) => String(x.prefVolume));
        const prefB = vb.map((x) => String(x.prefVolume));
        assert("拖动音量会回写用户音量偏好（下沉链路通）",
            new Set(prefA).size > 1, `A 偏好序列取值数=${new Set(prefA).size}`);
        assert("两态：音量偏好回写结果一致", prefA.join("|") === prefB.join("|"));

        const keyOk = (r) =>
            ["play", "pause", "nexttrack"].every((k) => (r?.mediaKeys || []).includes(k));
        assert("A 态：捕获到 play/pause/nexttrack 三个媒体键 handler", keyOk(A),
            `keys=${(A.mediaKeys || []).join(",")} hookErr=${A.mediaHookError}`);
        assert("B 态：捕获到 play/pause/nexttrack 三个媒体键 handler", keyOk(B),
            `keys=${(B.mediaKeys || []).join(",")} hookErr=${B.mediaHookError}`);
        const pauseOk = (r) => r?.mediaStates?.afterPause?.paused === true;
        const playOk = (r) => r?.mediaStates?.afterPlay?.paused === false;
        assert("A 态：pause 使播放暂停", pauseOk(A), JSON.stringify(A.mediaStates?.afterPause));
        assert("A 态：play 恢复播放", playOk(A), JSON.stringify(A.mediaStates?.afterPlay));
        assert("B 态：pause 使播放暂停", pauseOk(B), JSON.stringify(B.mediaStates?.afterPause));
        assert("B 态：play 恢复播放", playOk(B), JSON.stringify(B.mediaStates?.afterPlay));
        assert("两态：媒体键行为一致（零差异）",
            pauseOk(A) === pauseOk(B) && playOk(A) === playOk(B) &&
            A.mediaStates?.before?.paused === B.mediaStates?.before?.paused);

        assert("A 态（可视化关）：切歌出现第二元素，交叉机制正常（对照组）",
            A.crossfade?.sawSecondary === true,
            `saw=${A.crossfade?.sawSecondary} maxWithSrc=${A.crossfade?.maxWithSrc} samples=${A.crossfade?.total}`);
        assert("B 态（可视化开）：全程无第二元素，C1 互斥生效",
            B.crossfade?.sawSecondary === false && (B.crossfade?.maxWithSrc ?? 9) <= 1,
            `saw=${B.crossfade?.sawSecondary} maxWithSrc=${B.crossfade?.maxWithSrc} samples=${B.crossfade?.total}`);
        assert("B 态采样期间音频确实在播放（排除「没播所以没交叉」的假阴性）",
            (B.crossfade?.playingSamples ?? 0) > 20 && B.replayPlaying === true,
            `playingSamples=${B.crossfade?.playingSamples} replayPlaying=${B.replayPlaying}`);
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
