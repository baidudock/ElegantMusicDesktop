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

/**
 * 伪翻译：网易云对**没有翻译**的歌也会返回 tlyric —— 里面只有时间戳、没有文字。
 * 真实样本：网易云「晴天」id=186016 的 tlyric。
 */
const stampOnlyTranslation = [
    "[00:00.950]",
    "[00:01.950]",
    "[00:02.950]",
    "[00:03.950]",
    "[00:04.950]",
    "[00:05.950]",
    "[00:28.950]",
    "[00:32.380]",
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
            bridge(`decide(${JSON.stringify(rawLrc)}, "", "", ${JSON.stringify(translation)})`),
        );
        assert("预演：单语 + 独立翻译 → 补翻译",
            attach.kind === "attach" && attach.alignedCount === 4,
            JSON.stringify(attach));
        const skip = await evaluate(
            bridge(`decide(${JSON.stringify(rawLrc)}, ${JSON.stringify(translation)}, "", ${JSON.stringify(translation)})`),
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
            bridge(`decide(${JSON.stringify(rawLrc)}, "", "", "[00:01.00]Only one")`),
        );
        assert("翻译行太少时拒绝贴上", tooFew.kind === "skip");

        // 1a) 保底算法：整份采用搜来的网易歌词（新算法核心）
        // 网易原文与译文时间戳不一致时，旧算法因跨音源对齐失败，
        // 新算法整份采用，原文+译文天生一套时间轴，直接 replace。
        const neteaseRaw = [
            "[00:01.00]晴天",
            "[00:03.20]故事的小黄花",
            "[00:07.50]从出生那年就飘着",
        ].join("\n");
        // 真实网易原文与译文时间戳一一对应（整份采用后 LyricParser 才能逐行配对）
        const neteaseTrans = [
            "[00:01.00]Sunny Day",
            "[00:03.20]The little yellow flower",
            "[00:07.50]Floating since the year of birth",
        ].join("\n");
        const adopt = await evaluate(
            bridge(`decideNetease(${JSON.stringify(neteaseRaw)}, ${JSON.stringify(neteaseTrans)})`),
        );
        assert("保底：整份采用网易歌词（replace 带原文+译文）",
            adopt.kind === "replace" &&
                adopt.reason === "netease-with-translation" &&
                adopt.rawLrc === neteaseRaw &&
                adopt.translation === neteaseTrans,
            JSON.stringify(adopt));

        // 1a-2) 同曲跨度校验：时间跨度作为参考指标，挡掉明显错配的歌
        // 当前歌词跨度与候选接近 → 仍整份采用
        const spanCurrent = [
            "[00:00.00]作词",
            "[00:30.00]第一句",
            "[01:30.00]第二句",
            "[03:40.00]末句",
        ].join("\n");
        const spanCandidateSame = [
            "[00:00.00]作词",
            "[00:31.00]First line",
            "[01:32.00]Second line",
            "[03:38.00]Last line",
        ].join("\n");
        const spanTransSame = [
            "[00:31.00]译文一",
            "[01:32.00]译文二",
            "[03:38.00]译文三",
        ].join("\n");
        const sameSpan = await evaluate(
            bridge(`decideNetease(${JSON.stringify(spanCandidateSame)}, ${JSON.stringify(spanTransSame)}, ${JSON.stringify(spanCurrent)})`),
        );
        assert("跨度校验：同曲跨度接近仍整份采用",
            sameSpan.kind === "replace" && sameSpan.reason === "netease-with-translation",
            JSON.stringify(sameSpan));
        // 候选跨度远小于当前（同名翻唱/错配片段）→ 拒绝
        const spanCandidateShort = [
            "[00:00.00]作词",
            "[00:05.00]First line",
            "[00:20.00]Second line",
            "[00:48.00]Last line",
        ].join("\n");
        const spanTransShort = [
            "[00:05.00]译文一",
            "[00:20.00]译文二",
            "[00:48.00]译文三",
        ].join("\n");
        const crossSpan = await evaluate(
            bridge(`decideNetease(${JSON.stringify(spanCandidateShort)}, ${JSON.stringify(spanTransShort)}, ${JSON.stringify(spanCurrent)})`),
        );
        assert("跨度校验：错歌（跨度差大）被拒绝",
            crossSpan.kind === "skip" && crossSpan.reason === "netease-span-mismatch",
            JSON.stringify(crossSpan));
        const adoptInline = await evaluate(
            bridge(`decideNetease(${JSON.stringify([
                "[00:01.00]第一句中文 First line",
                "[00:05.00]第二句中文 Second line",
                "[00:09.00]第三句中文 Third line",
            ].join("\n"))}, "")`),
        );
        assert("保底：中英混排正文整份采用",
            adoptInline.kind === "replace" && adoptInline.reason === "netease-inline-bilingual",
            JSON.stringify(adoptInline));
        const adoptSkip = await evaluate(
            bridge(`decideNetease(${JSON.stringify(rawLrc)}, ${JSON.stringify(stampOnlyTranslation)})`),
        );
        assert("保底：伪翻译不整份采用",
            adoptSkip.kind === "skip", JSON.stringify(adoptSkip));

        // 1b) 伪翻译（只有时间戳没有文字）必须被识破
        const stampHasText = await evaluate(
            bridge(`hasTranslation(${JSON.stringify(stampOnlyTranslation)})`),
        );
        assert("伪翻译被识破（没有文字不算译文）", stampHasText === false,
            `hasTranslation=${stampHasText}`);
        const realHasText = await evaluate(
            bridge(`hasTranslation(${JSON.stringify(translation)})`),
        );
        assert("真译文被认出来", realHasText === true);
        const stampDecide = await evaluate(
            bridge(`decide(${JSON.stringify(rawLrc)}, "", "", ${JSON.stringify(stampOnlyTranslation)})`),
        );
        assert("候选是伪翻译时不采用",
            stampDecide.kind === "skip" && stampDecide.reason === "candidate-not-bilingual",
            JSON.stringify(stampDecide));
        const currentStampDecide = await evaluate(
            bridge(`decide(${JSON.stringify(rawLrc)}, ${JSON.stringify(stampOnlyTranslation)}, "", ${JSON.stringify(translation)})`),
        );
        assert("当前是伪翻译时不当作「已经是双语」",
            currentStampDecide.kind === "attach",
            JSON.stringify(currentStampDecide));

        // 1b-2) 正文假阳性：大量中文夹两行英文制作名单，不算「已是双语」
        const noisyRaw = Array.from({ length: 58 }, (_, i) =>
            `[00:${String(i).padStart(2, "0")}.00]第${i}句中文歌词`,
        ).concat(["[01:00.00]Guitar: Johnny", "[01:05.00]Mixed by Studio Y"]).join("\n");
        const noisyDecide = await evaluate(
            bridge(`decide(${JSON.stringify(noisyRaw)}, "", "", ${JSON.stringify(translation)})`),
        );
        assert("大量中文夹零星英文制作名单不算「已是双语」",
            noisyDecide.reason !== "already-bilingual",
            JSON.stringify(noisyDecide));

        // 1c) 来源优先级：网易云优先
        const rankNetease = await evaluate(
            bridge(`rank("音乐排行榜", ${JSON.stringify(translation)}, ${JSON.stringify(rawLrc)})`),
        );
        const rankOther = await evaluate(
            bridge(`rank("QQ音乐", "", ${JSON.stringify(rawLrc)})`),
        );
        assert("网易云来源被认出", rankNetease.netease === true);
        assert("网易云+译文的优先级高于其它来源单语",
            rankNetease.priority > rankOther.priority,
            `netease=${rankNetease.priority} other=${rankOther.priority}`);
        const rankStamp = await evaluate(
            bridge(`rank("音乐排行榜", ${JSON.stringify(stampOnlyTranslation)}, ${JSON.stringify(rawLrc)})`),
        );
        assert("伪翻译不提升优先级",
            rankStamp.hasTranslation === false && rankStamp.priority < rankNetease.priority,
            JSON.stringify(rankStamp));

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

        // 4b) 新保底算法产物整份替换：网易原文 + 自带译文天生对齐，直接渲染成双语。
        const neteaseApplied = await evaluate(
            bridge(`applyNetease(${JSON.stringify(neteaseRaw)}, ${JSON.stringify(neteaseTrans)})`),
        );
        assert("保底：整份替换走产品出口生效",
            neteaseApplied.ok && neteaseApplied.hasTranslation,
            JSON.stringify(neteaseApplied));
        await waitFor(
            evaluate,
            "Array.from(document.querySelectorAll('.lyric-item-translation')).some(e => e.textContent.includes('Sunny Day'))",
            12000,
        );
        const neteaseRows = await evaluate(`(() => ({
            raw: Array.from(document.querySelectorAll('.lyric-container .lyric-item:not(.lyric-item-translation)'))
                .map(e => e.textContent.trim()).filter(Boolean),
            trans: Array.from(document.querySelectorAll('.lyric-item-translation'))
                .map(e => e.textContent.trim()),
        }))()`);
        assert("保底：整份替换后原文换成网易歌词且译文同行渲染",
            neteaseRows.raw.includes("故事的小黄花") &&
                neteaseRows.trans.includes("Sunny Day"),
            JSON.stringify(neteaseRows));

        // 5) 伪翻译不应被当成译文应用
        // 网易云对没有翻译的歌也会返回只有时间戳的 tlyric。
        // 桥层 alignTranslation 对纯时间戳译文产不出有效行，正确做法是直接拒绝，
        // 而不是把一份空译文写进去让翻译按钮亮着却什么都不显示。
        // （注意：此处不能测按钮状态——上一步的真译文已把它点亮，状态已被前序用例改变。
        //   LyricParser 面对伪翻译不点灯的分支由 lyric-parser.test.ts 单测覆盖。）
        const stampApplied = await evaluate(
            bridge(`applyAligned(${JSON.stringify(rawLrc)}, ${JSON.stringify(stampOnlyTranslation)})`),
        );
        assert("伪翻译被拒绝应用（不写入空译文）",
            stampApplied.ok === false && stampApplied.hasTranslation === false,
            JSON.stringify(stampApplied));

        // 6) 设置开关确实接线：关掉配置并重启实例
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
        // run() 的前置检查顺序是「无音乐 → no-music」先于「未开启 → disabled」，
        // 重启后 currentMusic 为空，先播一首让它就绪，才能测到 disabled 分支。
        const replayed = await H.playFirst(evaluate);
        assert("重启后重新播放（currentMusic 就绪）", replayed);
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
