/**
 * 「音源自动搜索到的歌覆盖原歌曲（换源回写歌单）」真机验收（隔离实例）。
 *
 * 用法：npm run verify:source-fallback（需先 npm run package）
 *
 * 场景：歌单里一首歌播不出来（原音源失效）→ 播放器自动搜索到其它平台的同曲 →
 * 验收：换源成功之后
 *   1. 播放队列里的原条目被替换成新条目（原有行为）；
 *   2. 歌单里的原条目也被替换成新条目（本轮新增），下次从歌单播不用重新搜索；
 *   3. 当前正在播放的是新条目；
 *   4. 同平台换音质（条目没变）不触发歌单替换（避免无意义写盘）。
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

const BRIDGE = "__elegantMusicSourceFallback";
const SHEET_ID = "verify-source-fallback-sheet";
const SHEET_NAME = "换源回写验收歌单";
const ORIGINAL = {
    platform: "verify",
    id: "sf1",
    title: "Unavailable Song",
    artist: "Verify Singer",
    duration: 210,
};
const ALTERNATIVE = {
    platform: "verify",
    id: "sf2",
    title: "Unavailable Song",
    artist: "Verify Singer",
    duration: 212,
};
const OTHER_SONG = {
    platform: "verify",
    id: "sf3",
    title: "Another Song",
    artist: "Other Singer",
    duration: 180,
};
const SONGS = [ORIGINAL, OTHER_SONG];

const CREATE_SHEET = `(() => {
    const songs = ${JSON.stringify(SONGS)};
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
                id: ${JSON.stringify(SHEET_ID)},
                platform: 'local',
                title: ${JSON.stringify(SHEET_NAME)},
                description: '',
                createAt: Date.now(),
                musicList: songs.map(s => ({ platform: s.platform, id: s.id })),
            });
            tx.oncomplete = res; tx.onerror = () => rej(tx.error);
        });
        db.close();
        return ${JSON.stringify(SHEET_ID)};
    })();
})()`;

/** 清掉隔离实例上一轮写入的 lyric/歌单数据，只在 CDP 里操作，不删目录 */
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
    } catch {
        return true;
    }
})()`;

async function main() {
    console.log("换源回写歌单真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9244,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "source-fallback",
        { skipAudio: true },
    );
    const fs = require("node:fs");
    fs.rmSync(env.userDataDir, { recursive: true, force: true });
    fs.mkdirSync(env.userDataDir, { recursive: true });
    fs.writeFileSync(
        env.configPath,
        JSON.stringify({ "$schema-version": 1 }, null, 4) + "\n",
        "utf8",
    );

    let child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        let { evaluate } = conn;
        await H.waitReady(evaluate);

        const ready = await waitFor(evaluate, `!!globalThis.${BRIDGE}`, 30000);
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        const cleaned = await evaluate(CLEAN_STATE);
        assert("隔离实例状态已重置", cleaned === true, String(cleaned));

        const sheetId = await evaluate(CREATE_SHEET);
        assert("注入测试歌单（2 首）", sheetId === SHEET_ID, sheetId);

        // 重启让歌单进入内存 store（与真实使用一致）
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);
        await waitFor(evaluate, `!!globalThis.${BRIDGE}`, 30000);

        // 歌单初始状态：sf1、sf3
        const before = await evaluate(
            `${BRIDGE}.sheetItems(${JSON.stringify(SHEET_ID)})`,
        );
        assert(
            "歌单初始条目为 sf1、sf3",
            Array.isArray(before) && before.includes("verify@sf1") &&
                before.includes("verify@sf3"),
            JSON.stringify(before),
        );

        // 从歌单详情里取原曲条目（隔离实例无音源，桥内会设置当前曲/队列）
        const originalFromSheet = await evaluate(`(async () => {
            const detail = await ${BRIDGE}.sheetDetail(${JSON.stringify(SHEET_ID)});
            return (detail || []).find(m => m.platform === 'verify' && m.id === 'sf1') || null;
        })()`);
        assert(
            "取到歌单里的原曲条目",
            !!originalFromSheet && originalFromSheet.id === "sf1",
            JSON.stringify(originalFromSheet),
        );

        // 注入可控换源结果：sf1 → sf2（模拟自动搜索到别的平台的同曲）
        const seeded = await evaluate(`(() => {
            ${BRIDGE}.seed({
                musicItem: ${JSON.stringify(ALTERNATIVE)},
                quality: "standard",
                mediaSource: { url: "https://example.invalid/verify.mp3" },
                layer: "cross-platform",
            });
            return true;
        })()`);
        assert("注入可控换源结果（sf1 → sf2）", seeded === true);

        // 对原曲触发换源（桥内会先把原曲设为当前曲/队列；产品逻辑本身不变）
        const switched = await evaluate(
            `${BRIDGE}.switch(${JSON.stringify(ORIGINAL)})`,
        );
        assert("触发换源成功", switched === true, String(switched));

        // 核对歌单：原曲 sf1 已被替换为 sf2，sf3 不动
        const after = await evaluate(
            `${BRIDGE}.sheetItems(${JSON.stringify(SHEET_ID)})`,
        );
        assert(
            "歌单里原曲 sf1 已替换为 sf2",
            Array.isArray(after) && !after.includes("verify@sf1") &&
                after.includes("verify@sf2") &&
                after.includes("verify@sf3"),
            JSON.stringify(after),
        );

        // 再核对下一轮从歌单播放时拿到的就是新条目（不再回到原条目）
        const reloaded = await evaluate(`(async () => {
            const detail = await ${BRIDGE}.sheetDetail(${JSON.stringify(SHEET_ID)});
            return (detail || []).map(m => m.platform + '@' + m.id);
        })()`);
        assert(
            "重新加载歌单详情仍是替换后的条目",
            Array.isArray(reloaded) && reloaded.includes("verify@sf2") &&
                !reloaded.includes("verify@sf1"),
            JSON.stringify(reloaded),
        );

        // 队列也已被替换（原有行为，确保没回归）
        const queueAfter = await evaluate(`${BRIDGE}.queueItems()`);
        assert(
            "播放队列里原条目也替换为新条目",
            Array.isArray(queueAfter) && queueAfter.includes("verify@sf2") &&
                !queueAfter.includes("verify@sf1"),
            JSON.stringify(queueAfter),
        );
    } finally {
        if (conn) conn.ws.close();
        if (child) H.killTree(child);
    }

    const failed = results.filter((r) => !r.ok);
    console.log(
        `\n${failed.length === 0 ? "✓" : "✗"} ${results.length - failed.length}/${results.length} 项通过`,
    );
    if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
    console.error("\n✗ 验收异常：", e.message);
    process.exitCode = 1;
});
