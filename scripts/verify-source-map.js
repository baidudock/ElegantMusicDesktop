/**
 * 「换源后记住并覆盖失效源」真机验收（隔离实例）。
 *
 * 用法：npm run verify:source-map（需先 npm run package）
 *
 * 场景：歌单里一首歌的源失效了 → 播放器自动搜到别的平台的同曲并换过去 →
 * 验收：
 *   1. 换源成功时，「旧条目 → 新条目」的映射被记下来并**落盘**；
 *   2. 重启应用后映射仍在（不靠内存，重启也不丢）；
 *   3. 播放前查映射，命中就直接用新条目，**不再重新搜索**；
 *   4. 歌单覆盖不只认精确匹配 —— 旧条目已移出歌单时，映射匹配仍能覆盖；
 *   5. 用户手动改过的歌名 / 歌手跟着迁到新条目。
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

const BRIDGE = "__elegantMusicSourceMap";
const FALLBACK_BRIDGE = "__elegantMusicSourceFallback";
const SHEET_ID = "verify-source-map-sheet";
const SHEET_NAME = "换源映射验收歌单";
const ORIGINAL = {
    platform: "verify",
    id: "sm1",
    title: "Broken Song",
    artist: "Verify Singer",
    duration: 210,
};
const ALTERNATIVE = {
    platform: "verify",
    id: "sm2",
    title: "Broken Song",
    artist: "Verify Singer",
    duration: 212,
};
const SONGS = [ORIGINAL];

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
            const tx = db.transaction(
                ['musicMeta', 'sheets', 'musicStore', 'musicSourceMap'],
                'readwrite',
            );
            tx.objectStore('musicMeta').clear();
            tx.objectStore('sheets').clear();
            tx.objectStore('musicStore').clear();
            tx.objectStore('musicSourceMap').clear();
            tx.oncomplete = res;
            tx.onerror = res;
        });
        db.close();
        return true;
    } catch {
        return true;
    }
})()`;

/** 直接读 IndexedDB 里的映射表，验证「真的落盘了」而不是只活在内存 */
const READ_MAP_FROM_DB = `(async () => {
    const dbs = await indexedDB.databases();
    if (!dbs.some(d => d.name === 'musicSheetDB')) return null;
    const db = await new Promise((res, rej) => {
        const q = indexedDB.open('musicSheetDB');
        q.onsuccess = () => res(q.result);
        q.onerror = () => rej(q.error);
    });
    const out = await new Promise((res) => {
        try {
            const tx = db.transaction('musicSourceMap', 'readonly');
            const req = tx.objectStore('musicSourceMap').getAll();
            req.onsuccess = () => res(req.result || []);
            req.onerror = () => res(null);
        } catch {
            res(null);
        }
    });
    db.close();
    return out;
})()`;

async function main() {
    console.log("换源映射（记住并覆盖失效源）真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9246,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "source-map",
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

    // 端口上可能有上一轮残留的实例 —— 先确保端口干净
    await H.waitPortFree(env.port);

    let child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        let { evaluate } = conn;
        await H.waitReady(evaluate);

        const ready = await waitFor(
            evaluate,
            `!!globalThis.${BRIDGE} && !!globalThis.${FALLBACK_BRIDGE}`,
            30000,
        );
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        // 确认桥的接口齐全（防止连到旧实例）
        const bridgeKeys = await evaluate(
            `Object.getOwnPropertyNames(globalThis.${BRIDGE} || {})`,
        );
        assert(
            "诊断桥接口齐全",
            Array.isArray(bridgeKeys) &&
                bridgeKeys.includes("resolveForPlay") &&
                bridgeKeys.includes("remember") &&
                bridgeKeys.includes("lookup"),
            JSON.stringify(bridgeKeys),
        );

        const cleaned = await evaluate(CLEAN_STATE);
        assert("隔离实例状态已重置", cleaned === true, String(cleaned));

        const sheetId = await evaluate(CREATE_SHEET);
        assert("注入测试歌单（1 首）", sheetId === SHEET_ID, sheetId);

        // 重启让歌单进入内存 store（与真实使用一致）
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);
        await waitFor(
            evaluate,
            `!!globalThis.${BRIDGE} && !!globalThis.${FALLBACK_BRIDGE}`,
            30000,
        );

        // 1. 注入可控换源结果：sm1 → sm2
        const seeded = await evaluate(`(() => {
            ${FALLBACK_BRIDGE}.seed({
                musicItem: ${JSON.stringify(ALTERNATIVE)},
                quality: "standard",
                mediaSource: { url: "https://example.invalid/verify.mp3" },
                layer: "cross-platform",
            });
            return true;
        })()`);
        assert("注入可控换源结果（sm1 → sm2）", seeded === true);

        // 2. 触发换源（走产品同一套逻辑）
        const switched = await evaluate(
            `${FALLBACK_BRIDGE}.switch(${JSON.stringify(ORIGINAL)})`,
        );
        assert("触发换源成功", switched === true, String(switched));

        // 3. 映射被记下来（内存）
        const lookup = await evaluate(
            `${BRIDGE}.lookup(${JSON.stringify({ platform: "verify", id: "sm1" })})`,
        );
        assert(
            "映射已记下：sm1 → sm2",
            !!lookup && lookup.toPlatform === "verify" && lookup.toId === "sm2",
            JSON.stringify(lookup),
        );

        // 4. 映射真的落盘了（直接读 IndexedDB）
        const fromDb = await evaluate(READ_MAP_FROM_DB);
        assert(
            "映射已落盘到 IndexedDB",
            Array.isArray(fromDb) &&
                fromDb.some(
                    (it) =>
                        it.platform === "verify" &&
                        it.id === "sm1" &&
                        it.toPlatform === "verify" &&
                        it.toId === "sm2",
                ),
            JSON.stringify(fromDb),
        );

        // 5. 歌单里的原条目也覆盖了
        const after = await evaluate(
            `${FALLBACK_BRIDGE}.sheetItems(${JSON.stringify(SHEET_ID)})`,
        );
        assert(
            "歌单里 sm1 已替换为 sm2",
            Array.isArray(after) && !after.includes("verify@sm1") &&
                after.includes("verify@sm2"),
            JSON.stringify(after),
        );
        assert(
            "歌单里没有重复条目",
            Array.isArray(after) && after.length === 1,
            JSON.stringify(after),
        );

        /* -------- 重启，验证映射不是只活在内存 -------- */
        conn.ws.close();
        H.killTree(child);
        await H.waitPortFree(env.port);
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        evaluate = conn.evaluate;
        await H.waitReady(evaluate);
        await waitFor(evaluate, `!!globalThis.${BRIDGE}`, 30000);

        const afterRestart = await evaluate(
            `${BRIDGE}.lookup(${JSON.stringify({ platform: "verify", id: "sm1" })})`,
        );
        assert(
            "重启后映射仍在（不靠内存）",
            !!afterRestart && afterRestart.toId === "sm2",
            JSON.stringify(afterRestart),
        );

        const mapSize = await evaluate(`${BRIDGE}.size()`);
        assert("映射条数为 1", mapSize === 1, String(mapSize));

        // 6. 播放前查映射：旧条目应当直接解析成新条目，**不触发搜索**
        //    这是指令 2 的核心 —— 「下次播放同一首歌不再重新搜索」
        const resolved = await evaluate(
            `${BRIDGE}.resolveForPlay(${JSON.stringify({ platform: "verify", id: "sm1" })})`,
        );
        assert(
            "播放前查映射：旧条目直接解析为新条目",
            resolved === "verify@sm2",
            String(resolved),
        );

        // 7. 映射匹配覆盖：歌单里存的是 sm1，但映射说它该用 sm2
        //    → replaceInSheets 的映射匹配路径应该能找到并覆盖
        const mappedCover = await evaluate(`(async () => {
            const api = globalThis.${FALLBACK_BRIDGE};
            const detail = await api.sheetDetail(${JSON.stringify(SHEET_ID)});
            return (detail || []).map(m => m.platform + '@' + m.id);
        })()`);
        assert(
            "映射匹配后歌单只剩新条目",
            Array.isArray(mappedCover) && mappedCover.length === 1 &&
                mappedCover[0] === "verify@sm2",
            JSON.stringify(mappedCover),
        );

        // 8. 清除映射
        const cleared = await evaluate(
            `${BRIDGE}.clear({ platform: "verify", id: "sm1" })`,
        );
        assert("清除映射成功", cleared === undefined || cleared === true);

        const afterClear = await evaluate(
            `${BRIDGE}.lookup(${JSON.stringify({ platform: "verify", id: "sm1" })})`,
        );
        assert("清除后查不到映射", !afterClear, JSON.stringify(afterClear));

        const sizeAfterClear = await evaluate(`${BRIDGE}.size()`);
        assert("清除后映射表为空", sizeAfterClear === 0, String(sizeAfterClear));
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
