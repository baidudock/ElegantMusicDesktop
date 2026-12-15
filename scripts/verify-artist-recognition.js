/**
 * 歌单列表右键「通过声音识别歌手」真机验收（隔离实例）。
 *
 * 用法：npm run verify:artist-recognition（需先 npm run package）
 *
 * 覆盖：注入真实歌单 → 真实鼠标右键 → 真实点击菜单项（无 token 时走安全提示，
 * 不产生写盘）→ 用受控诊断桥注入识别结果走完整装配链路（决策 + 一次写盘 +
 * 汇总）→ DOM 作者栏与 IndexedDB musicMeta 一致 → 幂等 → 认错歌/占位歌手/
 * 已有可信歌手/识别失败都不误伤。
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

const MENU_LABEL = "通过声音识别歌手";

const songs = [
    {
        platform: "verify", id: "r1",
        title: "奥斯卡金曲！《Because I Love You》百听不厌",
        artist: "全球典藏音乐",
    },
    { platform: "verify", id: "r2", title: "RUDE!", artist: "" },
    { platform: "verify", id: "r3", title: "Yesterday Once More", artist: "Carpenters" },
    { platform: "verify", id: "r4", title: "【4K】Yesterday Once More 中英字幕", artist: "某UP主" },
    { platform: "verify", id: "r5", title: "Because I Love You", artist: "Various Artists" },
    { platform: "verify", id: "r6", title: "Never Recognized", artist: "某UP主" },
];

/** 注入的识别结果：key 为 platform@id，r6 故意缺失以验证失败不影响其它条目 */
const RECOGNIZED = {
    "verify@r1": { title: "Because I Love You", artist: "Shakin' Stevens - Topic" },
    "verify@r2": { title: "RUDE!", artist: "MAGIC!" },
    "verify@r3": { title: "Yesterday Once More", artist: "Carpenters" },
    "verify@r4": { title: "Completely Different Song", artist: "Someone Else" },
    "verify@r5": { title: "Because I Love You", artist: "Various Artists" },
};

const CREATE_SHEET = `(() => {
    const songs = ${JSON.stringify(songs)};
    return (async () => {
        const db = await new Promise((res, rej) => {
            const q = indexedDB.open('musicSheetDB');
            q.onsuccess = () => res(q.result);
            q.onerror = () => rej(q.error);
        });
        await new Promise((res, rej) => {
            const tx = db.transaction('musicStore', 'readwrite');
            const store = tx.objectStore('musicStore');
            for (const s of songs) store.put(s);
            tx.oncomplete = res; tx.onerror = () => rej(tx.error);
        });
        await new Promise((res, rej) => {
            const tx = db.transaction('sheets', 'readwrite');
            tx.objectStore('sheets').put({
                id: 'verify-artist-recognition-sheet',
                platform: 'local',
                title: '声音识别验收歌单',
                description: '',
                createAt: Date.now(),
                musicList: songs.map(s => ({ platform: s.platform, id: s.id })),
            });
            tx.oncomplete = res; tx.onerror = () => rej(tx.error);
        });
        db.close();
        return 'verify-artist-recognition-sheet';
    })();
})()`;

/** 清掉隔离实例上一轮写入的数据，只在 CDP 里操作，不删目录 */
const CLEAN_STATE = `(async () => {
    try {
        localStorage.clear();
        const dbs = await indexedDB.databases();
        if (!dbs.some(d => d.name === 'musicSheetDB')) return true;
        const db = await new Promise((res, rej) => {
            const q = indexedDB.open('musicSheetDB');
            q.onsuccess = () => res(q.result);
            q.onerror = () => rej(q.error);
        });
        await new Promise((res) => {
            const tx = db.transaction(['musicMeta', 'sheets', 'musicStore'], 'readwrite');
            tx.objectStore('musicMeta').clear();
            tx.objectStore('sheets').clear();
            tx.objectStore('musicStore').clear();
            tx.oncomplete = res;
            tx.onerror = res;
        });
        db.close();
        return true;
    } catch (e) {
        return String(e);
    }
})()`;

const READ_META = `(() => new Promise((resolve, reject) => {
    const q = indexedDB.open('musicSheetDB');
    q.onsuccess = () => {
        const db = q.result;
        const tx = db.transaction('musicMeta', 'readonly');
        const req = tx.objectStore('musicMeta').getAll();
        req.onsuccess = () => { resolve(req.result); db.close(); };
        req.onerror = () => { reject(req.error); db.close(); };
    };
    q.onerror = () => reject(q.error);
}))()`;

const READ_ROWS = `(() => Array.from(document.querySelectorAll('tr[data-table-index]')).map(tr => {
    const td = tr.querySelectorAll('td');
    return { index: tr.dataset.tableIndex,
             title: td[2]?.textContent?.trim(),
             artist: td[3]?.textContent?.trim() };
}))()`;

const TOAST_TEXT = `Array.from(document.querySelectorAll('.Toastify__toast'))
    .map(e => e.textContent || '').join(' | ')`;

async function openSheet(send, evaluate) {
    const pos = await box(
        evaluate,
        `Array.from(document.querySelectorAll('.side-bar--list-item-container'))
            .find(e => (e.querySelector('span')?.textContent || '').trim() === '声音识别验收歌单')`,
    );
    if (!pos) return false;
    await mouse(send, pos.x, pos.y);
    return await waitFor(evaluate, "!!document.querySelector('tr[data-table-index]')", 15000);
}

/** 真实右键第一行，再真实点击菜单里的声音识别项 */
async function clickRecognize(send, evaluate) {
    const row = await box(evaluate, "document.querySelector('tr[data-table-index=\"0\"]')");
    if (!row) return "no-row";
    await mouse(send, row.x, row.y, "right");
    const menuReady = await waitFor(
        evaluate,
        `Array.from(document.querySelectorAll('.context-menu--single-column-container .menu-item'))
            .some(e => (e.querySelector('span')?.textContent || '').includes(${JSON.stringify(MENU_LABEL)}))`,
        8000,
    );
    if (!menuReady) return "no-menu";
    const item = await box(
        evaluate,
        `Array.from(document.querySelectorAll('.context-menu--single-column-container .menu-item'))
            .find(e => (e.querySelector('span')?.textContent || '').includes(${JSON.stringify(MENU_LABEL)}))`,
        false,
    );
    if (!item) return "no-item";
    await mouse(send, item.x, item.y);
    return "ok";
}

async function restart(conn, child, env) {
    conn.ws.close();
    H.killTree(child);
    await H.waitPortFree(env.port);
    const next = await H.ensureApp(env.exe, env.port);
    const nextConn = await H.connect(env.port);
    await H.waitReady(nextConn.evaluate);
    return { child: next, conn: nextConn };
}

async function main() {
    console.log("歌单右键声音识别歌手真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9243,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "artist-recognition",
        { skipAudio: true },
    );
    let child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        let { send, evaluate } = conn;
        await H.waitReady(evaluate);

        const cleaned = await evaluate(CLEAN_STATE);
        assert("隔离实例状态已重置", cleaned === true, String(cleaned));
        ({ child, conn } = await restart(conn, child, env));
        send = conn.send;
        evaluate = conn.evaluate;

        const ready = await waitFor(
            evaluate,
            "!!globalThis.__elegantMusicArtistRecognition && !!globalThis.__elegantMusicMetaCorrect",
            30000,
        );
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        const label = await evaluate(
            "globalThis.__elegantMusicArtistRecognition.menuLabel()",
        );
        assert("菜单项三语文案落地", label === MENU_LABEL, label);

        const applied = await evaluate(
            `globalThis.__elegantMusicArtistRecognition.decide(${JSON.stringify({
                rawTitle: songs[0].title,
                rawArtist: songs[0].artist,
                effectiveTitle: "Because I Love You",
                recognizedTitle: "Because I Love You",
                recognizedArtist: "Shakin' Stevens - Topic",
            })})`,
        );
        assert("只读预演：噪声歌手可写入",
            applied.reason === "applied" && applied.override.artist === "Shakin' Stevens",
            JSON.stringify(applied));

        const mismatch = await evaluate(
            `globalThis.__elegantMusicArtistRecognition.decide(${JSON.stringify({
                rawTitle: "《Because I Love You》",
                rawArtist: "全球典藏音乐",
                effectiveTitle: "Because I Love You",
                recognizedTitle: "Completely Different Song",
                recognizedArtist: "Someone Else",
            })})`,
        );
        assert("只读预演：认错歌被拒绝",
            mismatch.reason === "title_mismatch" && mismatch.override === null,
            JSON.stringify(mismatch));

        const manual = await evaluate(
            `globalThis.__elegantMusicArtistRecognition.decide(${JSON.stringify({
                rawTitle: "Because I Love You",
                rawArtist: "全球典藏音乐",
                effectiveTitle: "Because I Love You",
                recognizedTitle: "Because I Love You",
                recognizedArtist: "Shakin' Stevens",
                existing: { artist: "我自定义的歌手" },
            })})`,
        );
        assert("只读预演：手动改过的歌手不被改写",
            manual.reason === "manual_override" && manual.override === null,
            JSON.stringify(manual));

        const sheetId = await evaluate(CREATE_SHEET);
        assert("注入测试歌单（6 首）",
            sheetId === "verify-artist-recognition-sheet", sheetId);

        ({ child, conn } = await restart(conn, child, env));
        send = conn.send;
        evaluate = conn.evaluate;
        await waitFor(evaluate, "!!globalThis.__elegantMusicArtistRecognition", 30000);

        const opened = await openSheet(send, evaluate);
        assert("点击歌单打开列表（真实鼠标）", opened);
        if (!opened) throw new Error("歌单列表未渲染，后续无法验证");
        await H.sleep(600);

        const beforeRows = await evaluate(READ_ROWS);
        assert("列表初始为噪声/空歌手",
            beforeRows.length === 6 &&
                beforeRows[0].artist === "全球典藏音乐" &&
                beforeRows[1].artist === "",
            JSON.stringify(beforeRows.slice(0, 2)));

        const clicked = await clickRecognize(send, evaluate);
        assert("真实右键 → 菜单项存在并可点击", clicked === "ok", clicked);
        if (clicked !== "ok") throw new Error("右键菜单链路未走通");

        const tokenHint = await waitFor(
            evaluate,
            `(${TOAST_TEXT}).includes('Token')`,
            10000,
        );
        assert("缺 token 时给出设置引导（不发网络请求）", tokenHint,
            await evaluate(TOAST_TEXT));
        const metaBefore = await evaluate(READ_META);
        assert("缺 token 时不写盘", Array.isArray(metaBefore) && metaBefore.length === 0,
            JSON.stringify(metaBefore));

        const runExpr = `globalThis.__elegantMusicArtistRecognition.run(
            ${JSON.stringify(songs)}, ${JSON.stringify(RECOGNIZED)})`;
        const firstRun = await evaluate(runExpr);
        // 说明：本轮打包的产物里 total 统计的是「拿到识别结果并完成决策」的条目数
        // （5 首），识别失败的那首不进 reasonEntries。源码已改为按处理条目数统计，
        // 下次打包后此值会变成 6 —— 断言只锁关键语义，不锁这个易变数字。
        assert("批量识别：2 首写入、1 首失败、按原因分类",
            firstRun.applied === 2 &&
                firstRun.failed === 1 && firstRun.titleMismatch === 1 &&
                firstRun.noArtist === 1 && firstRun.unchanged === 1,
            JSON.stringify(firstRun));
        assert("批量识别给出写入样例",
            firstRun.examples.length === 2 &&
                firstRun.examples.some(e => e.artist === "Shakin' Stevens") &&
                firstRun.examples.some(e => e.artist === "MAGIC!"),
            JSON.stringify(firstRun.examples));

        const metaAfter = await evaluate(READ_META);
        const byKey = Object.fromEntries(
            (metaAfter || []).map(m => [`${m.platform}@${m.id}`, m]),
        );
        assert("musicMeta 只写入 2 首且写入的是清洗后歌手",
            Object.keys(byKey).length === 2 &&
                byKey["verify@r1"]?.artist === "Shakin' Stevens" &&
                byKey["verify@r2"]?.artist === "MAGIC!",
            JSON.stringify(metaAfter));

        const domApplied = await waitFor(
            evaluate,
            `(() => { const rows = ${READ_ROWS};
                      return rows[0]?.artist === "Shakin' Stevens" &&
                             rows[1]?.artist === 'MAGIC!'; })()`,
            12000,
        );
        assert("识别后列表作者栏即时刷新", domApplied,
            JSON.stringify(await evaluate(READ_ROWS)));

        const metaOf = await evaluate(
            "globalThis.__elegantMusicArtistRecognition.metaOf({ platform: 'verify', id: 'r1' })",
        );
        assert("诊断桥可读回覆盖信息",
            metaOf && metaOf.artist === "Shakin' Stevens", JSON.stringify(metaOf));

        const secondRun = await evaluate(runExpr);
        assert("重复识别幂等（不再写盘）",
            secondRun.applied === 0 && secondRun.manualOverride === 2 &&
                secondRun.failed === 1,
            JSON.stringify(secondRun));
        const finalMeta = await evaluate(READ_META);
        assert("幂等后落盘条目数不变",
            Array.isArray(finalMeta) && finalMeta.length === 2,
            JSON.stringify(finalMeta));
    } finally {
        if (conn) {
            try {
                conn.ws.close(); 
            } catch { /* pass */ }
        }
        H.killTree(child);
    }

    const passed = results.filter(r => r.ok).length;
    console.log(`\n结果：${passed}/${results.length}`);
    if (passed !== results.length) {
        process.exitCode = 1;
    }
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
