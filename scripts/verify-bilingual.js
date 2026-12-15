/**
 * 歌曲详情页「自动匹配双语字幕」真机验收（隔离实例）。
 *
 * 用法：npm run verify:bilingual（需先 npm run package）
 *
 * 覆盖：诊断桥与三语文案、纯决策/时间轴对齐预演、真实点击打开详情页、
 * 走产品同一出口 applyLyricText 的双语渲染、翻译按钮可用、设置开关接线。
 */

// 本文件由 Node 直接执行，是 CommonJS 脚本；require 是有意为之。
/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("node:path");
const H = require("./lib/acceptance-harness.js");

const results = [];
function assert(name, ok, detail) {
    results.push({ name, ok: !!ok, detail });
    console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function waitFor(evaluate, expression, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await evaluate(expression)) return true;
        } catch {
            // 页面正在导航，忽略这一次
        }
        await H.sleep(300);
    }
    return false;
}

async function mouse(send, x, y) {
    await send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left",
        clickCount: 1, buttons: 1,
    });
    await send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left",
        clickCount: 1, buttons: 0,
    });
}

async function click(send, evaluate, selector) {
    const pos = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!pos) return false;
    await mouse(send, pos.x, pos.y);
    return true;
}

/** 只有原文的主歌词 + 另一来源的翻译（时间戳略有偏移） */
const rawLrc = [
    "[00:01.00]第一句中文",
    "[00:05.00]第二句中文",
    "[00:09.00]第三句中文",
    "[00:13.00]第四句中文",
].join("\n");
const translation = [
    "[00:01.10]First line",
    "[00:05.20]Second line",
    "[00:09.00]Third line",
    "[00:13.10]Fourth line",
].join("\n");

const bridge = (expression) => `globalThis.__elegantMusicBilingual.${expression}`;

async function main() {
    console.log("详情页自动匹配双语字幕真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9241,
            sourceApp: path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "bilingual",
    );
    // 隔离实例会被复用：上一轮把开关关成了 false，这里显式重置，
    // 不删目录（目录大时安全删除工具会超时）。
    H.writeConfig(env.configPath, (cfg) => {
        cfg["lyric.bilingual.autoMatch"] = true;
    });
    let child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        let { send, evaluate } = conn;
        await H.waitReady(evaluate);

        const ready = await waitFor(
            evaluate,
            "!!globalThis.__elegantMusicBilingual",
            30000,
        );
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        const label = await evaluate(bridge("label()"));
        assert("详情页菜单文案落地", label === "自动匹配双语字幕", label);
        assert("自动匹配默认开启", (await evaluate(bridge("enabled()"))) === true);

        // 1) 纯决策 / 对齐预演（只读）
        const attach = await evaluate(
            bridge(`decide(${JSON.stringify(rawLrc)}, false, "", ${JSON.stringify(translation)})`),
        );
        assert("预演：单语 + 独立翻译 → 补翻译",
            attach.kind === "attach" && attach.alignedCount === 4,
            JSON.stringify(attach));
        const skip = await evaluate(
            bridge(`decide(${JSON.stringify(rawLrc)}, true, "", ${JSON.stringify(translation)})`),
        );
        assert("预演：已有翻译不动", skip.reason === "already-bilingual");
        const aligned = await evaluate(
            bridge(`align(${JSON.stringify(rawLrc)}, ${JSON.stringify(translation)})`),
        );
        assert("容差对齐用主歌词精确时间戳",
            aligned.includes("[00:01.00] First line") &&
                aligned.includes("[00:13.00] Fourth line"),
            aligned.replace(/\n/g, " | "));
        const tooFew = await evaluate(
            bridge(`decide(${JSON.stringify(rawLrc)}, false, "", "[00:01.00]Only one")`),
        );
        assert("翻译行太少时拒绝贴上", tooFew.kind === "skip");

        // 2) 注入本地音频并播放，让播放器有当前歌曲
        const scanned = await H.seedAndReload({
            send, evaluate, audioDir: env.audioDir,
        });
        assert("注入测试音频", scanned >= 2, `scanned=${scanned}`);
        const playing = await H.playFirst(evaluate);
        assert("播放第一首（currentMusic 就绪）", playing);

        // 3) 真实点击播放栏歌名打开歌曲详情页
        const opened = await click(send, evaluate, ".music-info .music-title span[role=button]");
        assert("真实点击打开详情页", opened);
        const detailReady = await waitFor(
            evaluate,
            "!!document.querySelector('.lyric-container')",
            15000,
        );
        assert("详情页歌词区已渲染", detailReady);

        // 4) 走产品同一出口把双语字幕应用到当前歌词
        const applied = await evaluate(
            bridge(`applyAligned(${JSON.stringify(rawLrc)}, ${JSON.stringify(translation)})`),
        );
        assert("双语歌词经 applyLyricText 生效",
            applied.ok && applied.count === 4 && applied.hasTranslation,
            JSON.stringify(applied));

        const bilingualReady = await waitFor(
            evaluate,
            "document.querySelectorAll('.lyric-item-translation').length >= 4",
            12000,
        );
        assert("详情页出现 4 行翻译（双语字幕）", bilingualReady);
        const rows = await evaluate(`(() => ({
            raw: Array.from(document.querySelectorAll('.lyric-container .lyric-item:not(.lyric-item-translation)'))
                .map(e => e.textContent.trim()).filter(Boolean),
            trans: Array.from(document.querySelectorAll('.lyric-item-translation'))
                .map(e => e.textContent.trim()),
        }))()`);
        assert("原文与译文按行对应",
            rows.raw.includes("第一句中文") && rows.trans.includes("First line") &&
                rows.trans.includes("Fourth line"),
            JSON.stringify(rows));
        const transButton = await evaluate(`(() => {
            const el = document.querySelector('.lyric-options-container .lyric-option-item');
            return el ? el.getAttribute('data-disabled') : null;
        })()`);
        assert("翻译开关已可用", transButton !== "true", `data-disabled=${transButton}`);

        // 5) 设置开关确实接线：关掉配置并重启实例
        H.writeConfig(env.configPath, (cfg) => {
            cfg["lyric.bilingual.autoMatch"] = false;
        });
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        send = conn.send;
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);
        const reReady = await waitFor(
            evaluate,
            "!!globalThis.__elegantMusicBilingual",
            30000,
        );
        assert("重启后诊断桥仍挂载", reReady);
        assert("设置页开关关闭后 enabled() 为 false",
            (await evaluate(bridge("enabled()"))) === false);
        const again = await evaluate(bridge("run(true)"));
        assert("关闭后手动重试返回 disabled",
            again.status === "disabled", JSON.stringify(again));
    } finally {
        if (conn) conn.ws.close();
        if (child) H.killTree(child);
    }

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${failed.length === 0 ? "✓" : "✗"} ${results.length - failed.length}/${results.length} 项通过`);
    if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
    console.error("\n✗ 验收异常：", e.message);
    process.exitCode = 1;
});
