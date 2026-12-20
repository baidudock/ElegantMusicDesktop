/**
 * 可视化分析链路「懒启动」专项验收（2026-12-17，四批 T6）
 *
 * 背景：改动前 `bootstrap.ts` 无条件调用 `startVisualizationService()`，
 * 只要音频元素 playing 就 attach 分析器 → `new AudioContext()` 常驻。
 * 12-07 真机实测「alive AudioContext 恒为 1」，即用户从未打开过可视化窗口，
 * 分析链路也一直在跑。
 *
 * 改动后：attach 前置门槛 `hasFrameRequests` —— 只有可视化窗口真的拉过帧
 * 才允许创建 AudioContext。
 *
 * 断言：
 *   A 态（全程不开可视化窗口）：AudioContext 创建次数 = 0
 *   B 态（开可视化窗口后）      ：AudioContext 创建次数 ≥ 1
 *   两态都真的在播放            ：排除「没播所以没 attach」的假阴性
 *
 * 用法：npm run verify:viz-lazy-start
 */

const path = require("node:path");
const H = require("../scripts/lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-viz-lazy-start-results.json");
const { assert, finalize } = reporter;
const report = {};

/**
 * 注入到页面最早期：钩住 AudioContext 构造函数，记录创建次数与存活状态。
 * 必须用 addScriptToEvaluateOnNewDocument —— 因为 AudioContext 可能在
 * 页面加载阶段就被创建，事后统计会漏。
 */
const AUDIO_CONTEXT_HOOK = `
(() => {
    if (window.__vizCtxProbe) { return; }
    window.__vizCtxProbe = { created: 0, alive: 0, states: [] };
    const Native = window.AudioContext;
    if (!Native) { return; }
    const Wrapped = function (...args) {
        window.__vizCtxProbe.created += 1;
        const ctx = new Native(...args);
        window.__vizCtxProbe.alive += 1;
        window.__vizCtxProbe.states.push(ctx.state);
        const origClose = ctx.close.bind(ctx);
        ctx.close = (...a) => {
            window.__vizCtxProbe.alive = Math.max(0, window.__vizCtxProbe.alive - 1);
            return origClose(...a);
        };
        return ctx;
    };
    Wrapped.prototype = Native.prototype;
    window.AudioContext = Wrapped;
    if (window.webkitAudioContext) { window.webkitAudioContext = Wrapped; }
})();
`;

const READ_PROBE = `(() => {
    const p = window.__vizCtxProbe || { created: 0, alive: 0, states: [] };
    return { created: p.created, alive: p.alive, states: p.states.slice() };
})()`;

const PLAYING_PROBE = `(() => {
    const audios = Array.from(document.querySelectorAll('audio'));
    return {
        playing: audios.some(a => !a.paused && !a.ended && a.currentTime > 0),
        maxTime: Math.max(0, ...audios.map(a => a.currentTime || 0)),
    };
})()`;

async function runRound(vizOn, env) {
    const tag = vizOn ? "B" : "A";
    console.log(`\n===== 轮次 ${tag}：可视化${vizOn ? "开" : "关"} =====`);
    const round = { tag, vizOn };

    // harness 的 connect 已自动排除 visualization_window（见 PITFALLS B16）
    const { send, evaluate, ws } = await H.connect(env.port);
    try {
        // 必须在导航之前注入，否则漏掉早期创建的 context
        await send("Page.enable");
        await send("Page.addScriptToEvaluateOnNewDocument", {
            source: AUDIO_CONTEXT_HOOK,
        });

        await H.seedAndReload({
            send,
            evaluate,
            audioDir: env.audioDir,
            injectMediaHook: true,
        });

        round.playing = await H.playFirst(evaluate);

        // 开态：真实创建可视化窗口（与 verify:visualization-two-state 同一路径）
        if (vizOn) {
            await evaluate(
                "window['@shared/utils'].appWindow.setVisualizationWindow(true)",
            );
            await H.sleep(3000);
        }

        // 播放一段时间，让 playing 事件与 attach 逻辑充分触发
        await H.sleep(4000);

        round.probe = await evaluate(READ_PROBE);
        round.playState = await evaluate(PLAYING_PROBE);
        round.hasVizTarget = (await H.targets(env.port)).some(
            (t) =>
                t.type === "page" &&
                /visualization_window/i.test(t.url + " " + (t.title || "")),
        );
        console.log(
            `  [${tag}] AudioContext created=${round.probe.created} alive=${round.probe.alive}` +
                `  播放中=${round.playState.playing}  可视化窗口=${round.hasVizTarget}`,
        );
    } finally {
        try {
            ws.close();
        } catch {}
    }
    return round;
}

async function main() {
    const env = H.prepareEnvironment(args, "viz-lazy-start");
    let child = null;
    try {
        console.log(
            `隔离实例：${H.pathRelative(env.exe)}\n测试音频：${H.pathRelative(env.audioDir)}` +
                `${env.generated ? "（自动生成）" : "（调用方提供）"}`,
        );

        child = await H.ensureApp(env.exe, env.port);

        const A = await runRound(false, env);
        report.A = A;

        // A 态不关窗口也安全：可视化窗口从未打开，AudioContext 应恒为 0。
        // B 态直接在同一实例上开窗口（窗口是独立 page target，
        // 不影响主窗口的 AudioContext 计数）。
        const B = await runRound(true, env);
        report.B = B;

        // ── 断言 ──
        assert(
            "A 态（从未开可视化窗口）：AudioContext 创建次数为 0（懒启动生效）",
            A.probe.created === 0,
            `created=${A.probe.created} alive=${A.probe.alive}`,
        );
        assert(
            "A 态：确实在播放（排除「没播所以没 attach」的假阴性）",
            A.playState.playing === true,
            JSON.stringify(A.playState),
        );
        assert(
            "B 态：开可视化窗口后 AudioContext 被创建（可视化功能未失效）",
            B.probe.created >= 1,
            `created=${B.probe.created} alive=${B.probe.alive}`,
        );
        assert(
            "B 态：确实在播放",
            B.playState.playing === true,
            JSON.stringify(B.playState),
        );
        assert(
            "B 态：可视化窗口真实存在",
            B.hasVizTarget === true,
            `hasVizTarget=${B.hasVizTarget}`,
        );
    } finally {
        if (child) {
            H.killTree(child);
        }
        finalize("tmp/verify-viz-lazy-start-results.json", { report });
    }
}

main().catch((e) => {
    console.error("验收异常：", e);
    process.exit(1);
});
