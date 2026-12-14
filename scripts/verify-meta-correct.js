/**
 * 歌单列表右键「自动矫正歌曲名和歌手名」真机验收（隔离实例）。
 *
 * 用法：npm run verify:meta-correct（需先 npm run package）
 *
 * 覆盖：注入真实歌单 → 真实鼠标右键 → 真实点击菜单项 → DOM 展示与
 * IndexedDB musicMeta 落盘一致 → 幂等 → 批量装配链路 → 不误伤。
 * 语料通过只读诊断桥注入可控条目（只改内存，不写盘）。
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

/** 用户给的例子 + 同一首歌的干净写法（形成歌手投票） */
const corpusEntries = [
    { title: "Because I Love You", artist: "全球典藏音乐" },
    { title: "Because I Love You", artist: "Shakin' Stevens" },
    { title: "Because I Love You (Live)", artist: "Shakin' Stevens" },
    { title: "Yesterday Once More", artist: "Carpenters" },
];

const songs = [
    {
        platform: "verify", id: "v1",
        title: "奥斯卡金曲！《Because I Love You》因为我爱你，百听不厌",
        artist: "全球典藏音乐",
    },
    { platform: "verify", id: "v2", title: "Because I Love You", artist: "Shakin' Stevens" },
    { platform: "verify", id: "v3", title: "【4K】Yesterday Once More 中英字幕", artist: "某UP主" },
    { platform: "verify", id: "v4", title: "RUDE!", artist: "MAGIC!" },
];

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
                id: 'verify-meta-correct-sheet',
                platform: 'local',
                title: '矫正验收歌单',
                description: '',
                createAt: Date.now(),
                musicList: songs.map(s => ({ platform: s.platform, id: s.id })),
            });
            tx.oncomplete = res; tx.onerror = () => rej(tx.error);
        });
        db.close();
        return 'verify-meta-correct-sheet';
    })();
})()`;

const READ_ROWS = `(() => Array.from(document.querySelectorAll('tr[data-table-index]')).map(tr => {
    const td = tr.querySelectorAll('td');
    return { index: tr.dataset.tableIndex,
             title: td[2]?.textContent?.trim(),
             artist: td[3]?.textContent?.trim() };
}))()`;

const READ_META = `(async () => {
    const db = await new Promise((res, rej) => {
        const q = indexedDB.open('musicSheetDB');
        q.onsuccess = () => res(q.result);
        q.onerror = () => rej(q.error);
    });
    const all = await new Promise((res, rej) => {
        const q = db.transaction('musicMeta', 'readonly').objectStore('musicMeta').getAll();
        q.onsuccess = () => res(q.result);
        q.onerror = () => rej(q.error);
    });
    db.close();
    return all;
})()`;

const MENU_LABEL = "自动矫正歌曲名和歌手名";

/** 清掉隔离实例上一轮写入的歌词/歌单数据，只在 CDP 里操作，不删目录 */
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

async function openSheet(send, evaluate) {
    const pos = await box(
        evaluate,
        `Array.from(document.querySelectorAll('.side-bar--list-item-container'))
            .find(e => (e.querySelector('span')?.textContent || '').trim() === '矫正验收歌单')`,
    );
    if (!pos) return false;
    await mouse(send, pos.x, pos.y);
    return await waitFor(evaluate, "!!document.querySelector('tr[data-table-index]')", 15000);
}

/** 真实右键第一行，再真实点击菜单里的自动矫正项 */
async function clickAutoCorrect(send, evaluate) {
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

async function main() {
    console.log("歌单右键自动矫正真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9240,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "meta-correct",
        { skipAudio: true },
    );
    // 隔离实例会被复用，上一轮写进 userData 的 musicMeta / 歌单会污染初始状态。
    // 不删目录（目录大时安全删除工具会超时），改在 CDP 里清表后重启实例。
    let child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        let { send, evaluate } = conn;
        await H.waitReady(evaluate);

        const cleaned = await evaluate(CLEAN_STATE);
        assert("隔离实例状态已重置", cleaned === true, String(cleaned));
        // 表已清空，重启一次让应用内存里的歌单/meta 缓存也重建
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        send = conn.send;
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);

        const ready = await waitFor(
            evaluate,
            "!!globalThis.__elegantMusicMetaCorrect && !!globalThis.__elegantMusicTrackTitle",
            30000,
        );
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        const label = await evaluate("globalThis.__elegantMusicMetaCorrect.menuLabel()");
        assert("菜单项三语文案落地", label === MENU_LABEL, label);

        const size = await evaluate(
            `globalThis.__elegantMusicTrackTitle.seedCorpus(${JSON.stringify(corpusEntries)})`,
        );
        assert("注入可控语料", size > 0, `分组=${size}`);

        const decision = await evaluate(
            `globalThis.__elegantMusicMetaCorrect.decide(${JSON.stringify(songs[0])})`,
        );
        assert(
            "只读预演：歌名与作者都需矫正",
            decision.reason === "corrected" &&
                decision.override.title === "Because I Love You" &&
                decision.override.artist === "Shakin' Stevens",
            JSON.stringify(decision),
        );

        const sheetId = await evaluate(CREATE_SHEET);
        assert("注入测试歌单（4 首）", sheetId === "verify-meta-correct-sheet", sheetId);

        // 歌单列表在启动时读进内存 store，需要重启一次
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        send = conn.send;
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);
        await waitFor(
            evaluate,
            "!!globalThis.__elegantMusicMetaCorrect && !!globalThis.__elegantMusicTrackTitle",
            30000,
        );
        // 重启后重新注入可控语料（只改内存索引）
        await evaluate(
            `(async () => {
                await globalThis.__elegantMusicTrackTitle.refresh();
                return globalThis.__elegantMusicTrackTitle.seedCorpus(${JSON.stringify(corpusEntries)});
            })()`,
        );

        const opened = await openSheet(send, evaluate);
        assert("点击歌单打开列表（真实鼠标）", opened);
        if (!opened) throw new Error("歌单列表未渲染，后续无法验证");
        await H.sleep(600);

        const beforeRows = await evaluate(READ_ROWS);
        assert("列表初始为原始脏标题",
            beforeRows.length === 4 &&
                beforeRows[0].title.includes("奥斯卡金曲") &&
                beforeRows[0].artist === "全球典藏音乐",
            JSON.stringify(beforeRows));

        const clicked = await clickAutoCorrect(send, evaluate);
        assert("真实右键 → 菜单项存在并可点击", clicked === "ok", clicked);
        if (clicked !== "ok") throw new Error("右键菜单链路未走通");

        const applied = await waitFor(
            evaluate,
            `(() => { const td = document.querySelector('tr[data-table-index="0"]')?.querySelectorAll('td');
                      return td && td[2]?.textContent?.trim() === 'Because I Love You'; })()`,
            12000,
        );
        assert("矫正后列表歌名即时刷新", applied);
        await H.sleep(400);
        const afterRows = await evaluate(READ_ROWS);
        assert("矫正后作者统一为真歌手",
            afterRows[0]?.artist === "Shakin' Stevens",
            JSON.stringify(afterRows[0]));
        assert("其他行未被误伤（RUDE! 原样）",
            afterRows.find((r) => r.index === "3")?.title === "RUDE!",
            JSON.stringify(afterRows));

        const meta = await evaluate(READ_META);
        const v1 = meta.find((m) => m.platform === "verify" && m.id === "v1");
        assert("覆盖信息已落盘（musicMeta）",
            v1?.title === "Because I Love You" && v1?.artist === "Shakin' Stevens",
            JSON.stringify(meta));

        // 幂等：再点一次右键，不应产生新写入 / 值不变
        const again = await clickAutoCorrect(send, evaluate);
        assert("重复点右键走同一链路", again === "ok", again);
        await H.sleep(600);
        const metaAgain = await evaluate(READ_META);
        assert("重复矫正幂等（无新写入）",
            metaAgain.length === meta.length,
            `before=${meta.length} after=${metaAgain.length}`);

        // 批量装配链路：4 首一起跑，只有仍需矫正的会写盘。
        // 注意：bootstrap 的 setupTitleCorpus() 是异步 refresh，重启后可能在
        // 上面的 seedCorpus 之后完成，把可控语料覆盖成「测试歌单」语料
        // （其中 v3 的歌手就是「某UP主」，导致提议值=原值、不被矫正）。
        // 批量断言依赖注入语料，故此处重新注入一次，消除竞态。
        await evaluate(
            `(async () => {
                await globalThis.__elegantMusicTrackTitle.refresh();
                return globalThis.__elegantMusicTrackTitle.seedCorpus(${JSON.stringify(corpusEntries)});
            })()`,
        );

        const batch = await evaluate(
            `globalThis.__elegantMusicMetaCorrect.run(${JSON.stringify(songs)})`,
        );
        assert("批量矫正汇总正确",
            batch.total === 4 && batch.corrected >= 1 &&
                batch.corrected + batch.unchanged === 4 &&
                Array.isArray(batch.examples),
            JSON.stringify(batch));
        const v3 = (await evaluate(READ_META)).find(
            (m) => m.platform === "verify" && m.id === "v3",
        );
        assert("标签前缀歌名被矫正且歌手由语料库统一",
            v3?.title === "Yesterday Once More" && v3?.artist === "Carpenters",
            JSON.stringify(v3));

        const idempotent = await evaluate(
            `globalThis.__elegantMusicMetaCorrect.run(${JSON.stringify(songs)})`,
        );
        assert("第二次批量全为无需矫正", idempotent.corrected === 0,
            JSON.stringify(idempotent));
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
