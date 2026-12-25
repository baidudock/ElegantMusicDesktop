/**
 * 「MV 自动匹配（名字/歌手/时长评分）+ 人工改选」真机验收（隔离实例）。
 *
 * 用法：node scripts/verify-mv-match.js（需先 npm run package）
 *
 * 覆盖：
 * - 纯评分：官方 MV 满分可信；现场版/字幕版等错版扣分；时长差太远降分
 * - 纯评分：候选 artist 是 UP 主名时，靠「标题里出现歌曲歌手名」拿歌手分
 * - 只读预演 autoMatch：高置信度命中最佳候选
 * - 完整动作 apply：写绑定 + 弹出 MV 播放器 + 提示条可改选
 * - 低置信度：弹候选列表（按匹配度排序、带分数），人工点选可覆盖绑定
 * - 弹窗内点搜索按钮会真的重新检索（不必再点一次「搜索 MV」）
 * - 无插件：退化为 unsupported，不误播，但照样当场给候选列表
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
            // 页面正在导航/重渲染，忽略这一次
        }
        await H.sleep(300);
    }
    return false;
}

async function mouse(send, x, y, button = "left") {
    await send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button, clickCount: 1,
        buttons: button === "right" ? 2 : 1,
    });
    await send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button, clickCount: 1, buttons: 0,
    });
}

const box = (evaluate, expression, scroll = true) => evaluate(`(() => {
    const el = ${expression};
    if (!el) return null;
    ${scroll ? "el.scrollIntoView({ block: 'center', inline: 'center' });" : ""}
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2,
             vw: innerWidth, vh: innerHeight };
})()`);

const song = {
    platform: "verify", id: "mv-song",
    title: "Because I Love You",
    artist: "Shakin' Stevens",
    duration: 210,
};

const officialMv = {
    platform: "verify", id: "mv1",
    title: "Because I Love You (官方MV)",
    artist: "Shakin' Stevens",
    duration: 216,
    isOfficialMv: true,
};
const liveMv = {
    platform: "verify", id: "mv3",
    title: "Because I Love You (Live 现场版)",
    artist: "Shakin' Stevens",
    duration: 213,
};
const wrongMv = {
    platform: "verify", id: "mv2",
    title: "Yesterday Once More",
    artist: "Carpenters",
    duration: 210,
};

/** 清掉隔离实例上一轮写入的 MV 绑定，只在 CDP 里操作，不删目录 */
const CLEAN_STATE = `(async () => {
    try {
        const dbs = await indexedDB.databases();
        if (!dbs.some(d => d.name === 'musicSheetDB')) return true;
        const db = await new Promise((res, rej) => {
            const q = indexedDB.open('musicSheetDB');
            q.onsuccess = () => res(q.result);
            q.onerror = () => rej(q.error);
        });
        await new Promise((res) => {
            const tx = db.transaction(['musicMv'], 'readwrite');
            tx.objectStore('musicMv').clear();
            tx.oncomplete = res;
            tx.onerror = res;
        });
        db.close();
        return true;
    } catch (e) {
        return String(e);
    }
})()`;

const bridge = "__elegantMusicMvMatch";
const MODAL = ".modal--music-video-search-container";
const MV_PLAYER = ".modal--mv-player-container";

async function main() {
    console.log("MV 自动匹配真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9242,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "mv-match",
        { skipAudio: true },
    );
    let child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        let { send, evaluate } = conn;
        await H.waitReady(evaluate);

        const ready = await waitFor(
            evaluate,
            `!!globalThis.${bridge}`,
            30000,
        );
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        const cleaned = await evaluate(CLEAN_STATE);
        assert("隔离实例状态已重置", cleaned === true, String(cleaned));
        // 表已清空，重启一次让内存里的 MV 绑定也重建
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        send = conn.send;
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);
        await waitFor(evaluate, `!!globalThis.${bridge}`, 30000);

        const label = await evaluate(`${bridge}.menuLabel()`);
        assert("入口文案三语资源落地", label === "搜索 MV", label);

        // 1) 纯评分契约
        const goodScore = await evaluate(
            `${bridge}.score(${JSON.stringify(song)}, ${JSON.stringify(officialMv)})`,
        );
        assert("官方 MV 名字/歌手/时长全对 → 满分且可信",
            goodScore.score === 1 && goodScore.confident === true,
            JSON.stringify(goodScore));

        const liveScore = await evaluate(
            `${bridge}.score(${JSON.stringify(song)}, ${JSON.stringify(liveMv)})`,
        );
        assert("现场版扣分且不可信",
            liveScore.penalty > 0 && liveScore.confident === false,
            JSON.stringify(liveScore));

        const longScore = await evaluate(
            `${bridge}.score(${JSON.stringify(song)}, ${JSON.stringify({
                ...officialMv,
                duration: 300,
            })})`,
        );
        assert("MV 比歌曲长 90s → 时长分 0、不可信",
            longScore.durationScore === 0 && longScore.confident === false,
            JSON.stringify(longScore));

        const ranked = await evaluate(
            `${bridge}.rank(${JSON.stringify(song)}, ${JSON.stringify([
                wrongMv, officialMv, liveMv,
            ])})`,
        );
        assert("候选按匹配度降序（官方 > 现场 > 别的歌）",
            ranked[0]?.item?.id === "mv1" &&
                ranked[1]?.item?.id === "mv3" &&
                ranked[2]?.item?.id === "mv2",
            JSON.stringify(ranked.map((r) => [r.item.id, Math.round(r.score.score * 100)])));

        // 1b) 候选的 artist 是 UP 主名时，靠「标题里出现歌曲歌手名」拿歌手分
        //     （B 站 MV 插件的 artist 填的是 UP 主，与歌曲歌手不同源）
        const upOwnerMv = {
            platform: "verify", id: "mv4",
            title: "Because I Love You - Shakin' Stevens (Official Music Video)",
            artist: "音乐FM",
            duration: 225,
            isOfficialMv: true,
        };
        const upOwnerScore = await evaluate(
            `${bridge}.score(${JSON.stringify(song)}, ${JSON.stringify(upOwnerMv)})`,
        );
        assert("候选 artist 是 UP 主名 → 认标题里的歌手名，歌手维度满分",
            upOwnerScore.artistFromTitle === true &&
                upOwnerScore.artistScore === 1 &&
                upOwnerScore.confident === true,
            JSON.stringify(upOwnerScore));

        // 1c) 短歌名被标题前后缀稀释 → 按词段精确匹配拿回名字分
        const shortTitle = await evaluate(
            `${bridge}.score(${JSON.stringify({
                title: "孤勇者", artist: "陈奕迅", duration: 284,
            })}, ${JSON.stringify({
                platform: "verify", id: "mv5",
                title: "「陈奕迅」新歌《孤勇者》Mv",
                artist: "",
                duration: 274,
                isOfficialMv: true,
            })})`,
        );
        assert("歌名作为完整词出现在标题里 → 名字维度给足分并可信",
            shortTitle.titleScore >= 0.9 && shortTitle.confident === true,
            JSON.stringify(shortTitle));

        // 1d) 候选自称是别的歌手 → 一票否决
        const sameNameOtherSinger = await evaluate(
            `${bridge}.score(${JSON.stringify({
                title: "爱你", artist: "Beyond", duration: 215,
            })}, ${JSON.stringify({
                platform: "verify", id: "mv6",
                title: "【4K修复】王心凌 - 《爱你》MV 超清修补",
                artist: "狸子酒_perry",
                duration: 217,
                isOfficialMv: true,
            })})`,
        );
        assert("同名歌但候选是别的歌手 → 判为歌手不符，不自动播",
            sameNameOtherSinger.artistMismatch === true &&
                sameNameOtherSinger.confident === false,
            JSON.stringify(sameNameOtherSinger));

        // 2) 高置信度：自动匹配一个
        const seeded = await evaluate(
            `${bridge}.seedCandidates(${JSON.stringify([
                wrongMv, officialMv, liveMv,
            ])})`,
        );
        assert("注入可控候选（3 个）", seeded === 3, String(seeded));

        const preview = await evaluate(
            `${bridge}.autoMatch(${JSON.stringify(song)})`,
        );
        assert("只读预演命中最佳候选",
            preview.status === "matched" &&
                preview.best?.item?.id === "mv1" &&
                preview.best?.score?.confident === true,
            JSON.stringify({ status: preview.status, best: preview.best?.item?.id }));

        const applyResult = await evaluate(
            `${bridge}.apply(${JSON.stringify(song)})`,
        );
        assert("完整动作命中并写绑定",
            applyResult?.status === "matched" &&
                (await evaluate(`${bridge}.boundMv(${JSON.stringify(song)})`))?.id === "mv1",
            JSON.stringify({ status: applyResult?.status }));

        const playerVisible = await waitFor(
            evaluate,
            `!!document.querySelector('${MV_PLAYER}')`,
            10000,
        );
        assert("自动匹配后弹出 MV 播放器", playerVisible);

        const toastText = await evaluate(
            `Array.from(document.querySelectorAll('.Toastify__toast'))
                .map(e => (e.textContent || '').trim()).join(' | ')`,
        );
        assert("提示条显示已自动匹配并提示可改选",
            toastText.includes("已自动匹配 MV") && toastText.includes("点击改选"),
            toastText);

        // 3) 低置信度：不自动播，弹候选列表让人挑
        await evaluate(
            `document.querySelector('${MV_PLAYER} .components--modal-base-header-close')?.click(); true`,
        );
        const badSeeded = await evaluate(
            `${bridge}.seedCandidates(${JSON.stringify([liveMv, wrongMv])})`,
        );
        assert("只留低置信度候选", badSeeded === 2, String(badSeeded));
        const low = await evaluate(
            `${bridge}.autoMatch(${JSON.stringify(song)})`,
        );
        assert("没有可信候选 → low-confidence",
            low.status === "low-confidence" && low.best === null,
            JSON.stringify({ status: low.status, best: low.best }));

        const lowApply = await evaluate(
            `${bridge}.apply(${JSON.stringify(song)})`,
        );
        assert("低置信度不自动播放", lowApply?.status === "low-confidence",
            JSON.stringify({ status: lowApply?.status }));

        const modalShown = await waitFor(
            evaluate,
            `!!document.querySelector('${MODAL}')`,
            10000,
        );
        assert("弹出候选列表供人工选择", modalShown);

        const modalInfo = await evaluate(`(() => {
            const root = document.querySelector('${MODAL}');
            return {
                items: root.querySelectorAll('.video-item').length,
                scores: Array.from(root.querySelectorAll('.match-score-tag'))
                    .map(e => parseInt((e.textContent || '').replace(/\\D/g, ''), 10)),
                hint: (root.querySelector('.video-search-hint')?.textContent || '').trim(),
                firstTitle: (root.querySelector('.video-item .title')?.textContent || '').trim(),
            };
        })()`);
        assert("候选列表带匹配度分数且降序",
            modalInfo.items === 2 &&
                modalInfo.scores.length === 2 &&
                modalInfo.scores[0] >= modalInfo.scores[1],
            JSON.stringify(modalInfo));
        assert("提示「请手动选择」并说明按匹配度排序",
            modalInfo.hint.includes("请手动选择") &&
                modalInfo.hint.includes("按匹配度排序"),
            modalInfo.hint);
        assert("最佳猜测排在第一位",
            modalInfo.firstTitle.includes("Live"),
            modalInfo.firstTitle);

        // 人工改选第二个候选 → 覆盖绑定
        const second = await box(
            evaluate,
            `document.querySelectorAll('${MODAL} .video-item')[1]`,
            false,
        );
        if (second) await mouse(send, second.x, second.y);
        const corrected = await waitFor(
            evaluate,
            `${bridge}.boundMv(${JSON.stringify(song)})?.id === 'mv2'`,
            10000,
        );
        assert("人工改选覆盖自动匹配的绑定", corrected,
            JSON.stringify(await evaluate(`${bridge}.boundMv(${JSON.stringify(song)})`)));

        // 3b) 弹窗内的搜索按钮必须真的重新检索
        //     此前关键词与默认关键词相同时 submittedKeyword 不变、状态不变，
        //     检索不会重跑 —— 按钮点了没反应，只能靠再点一次「搜索 MV」绕开。
        await evaluate(`${bridge}.apply(${JSON.stringify(song)})`);
        const reopened = await waitFor(
            evaluate,
            `!!document.querySelector('${MODAL}')`,
            10000,
        );
        assert("低置信度后仍会当场打开候选列表", reopened);

        const defaultKeyword = await evaluate(
            `(document.querySelector('${MODAL} .video-search-input')?.value || '').trim()`,
        );
        assert("默认检索词已填进输入框", defaultKeyword.length > 0, defaultKeyword);

        // 换一组候选再点搜索：列表条数变了就说明检索确实重跑了
        await evaluate(`${bridge}.seedCandidates(${JSON.stringify([liveMv])})`);
        const beforeCount = await evaluate(
            `document.querySelectorAll('${MODAL} .video-item').length`,
        );
        const searchBtn = await box(
            evaluate,
            `document.querySelector('${MODAL} .video-search-btn')`,
            false,
        );
        if (searchBtn) await mouse(send, searchBtn.x, searchBtn.y);
        const searchReran = await waitFor(
            evaluate,
            `document.querySelectorAll('${MODAL} .video-item').length === 1`,
            10000,
        );
        const afterCount = await evaluate(
            `document.querySelectorAll('${MODAL} .video-item').length`,
        );
        assert("点搜索按钮会重新检索（候选 2 条 → 1 条）",
            searchReran && beforeCount === 2,
            JSON.stringify({ before: beforeCount, after: afterCount }));

        // 4) 无插件时退化为 unsupported，不误播
        await evaluate(`${bridge}.clearSeededCandidates(); true`);
        const noPlugin = await evaluate(
            `${bridge}.autoMatch(${JSON.stringify(song)})`,
        );
        assert("无候选插件 → unsupported，不自动播放",
            noPlugin.status === "unsupported" && noPlugin.ranked.length === 0,
            JSON.stringify({ status: noPlugin.status, ranked: noPlugin.ranked.length }));

        // 没有插件时也要当场给候选列表，不能只留一句提示让人再点一次
        await evaluate(
            `document.querySelector('${MODAL} .components--modal-base-header-close')?.click(); true`,
        );
        await waitFor(evaluate, `!document.querySelector('${MODAL}')`, 5000);
        await evaluate(`${bridge}.apply(${JSON.stringify(song)})`);
        const unsupportedModal = await waitFor(
            evaluate,
            `!!document.querySelector('${MODAL}')`,
            10000,
        );
        const unsupportedText = await evaluate(
            `(document.querySelector('${MODAL} .video-search-empty')?.textContent || '').trim()`,
        );
        assert("没有插件时也打开候选列表并说明原因",
            unsupportedModal && unsupportedText.includes("没有插件支持搜索 MV"),
            unsupportedText);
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
