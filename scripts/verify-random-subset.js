/**
 * 歌单「随机子集」按钮的真机验收。
 *
 * 回归点：本按钮是全仓唯一用 onClick（左键）打开 ContextMenu 的入口，
 * 其余菜单都是 onContextMenu（右键）。ContextMenu 在 window 上挂了
 * 全局 click 监听器，任何 click 都会关闭菜单——若按钮不 stopPropagation，
 * 打开菜单的那次 click 冒泡到 window 后会立刻把菜单关掉，表现为
 * 「点了没反应」。本脚本用真实 CDP 鼠标事件坐实菜单确实能打开。
 *
 * 用法：
 *   node scripts/verify-random-subset.js
 *   MUSICFREE_APP_PATH=out/MusicFree-win32-x64/MusicFree.exe node scripts/verify-random-subset.js
 */

/* eslint-disable @typescript-eslint/no-require-imports */

const H = require("./lib/acceptance-harness");

const workName = "random-subset";
const SHEET_TITLE = "随机子集验证歌单";

/** 建一张 5 首歌的测试歌单（sheets / musicStore 两张表） */
const CREATE_SHEET = `(() => {
    const songs = Array.from({ length: 5 }, (_, i) => ({
        platform: 'local', id: 'verify-rs-s' + (i + 1), title: '子集验证曲' + (i + 1),
    }));
    const db = new Promise((resolve, reject) => {
        const req = indexedDB.open('musicSheetDB');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
    });
    return db.then(async (db) => {
        const sheetId = 'verify-random-subset-sheet';
        await new Promise((resolve, reject) => {
            const tx = db.transaction('musicStore', 'readwrite');
            const store = tx.objectStore('musicStore');
            for (const s of songs) store.put(s);
            tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
        });
        await new Promise((resolve, reject) => {
            const tx = db.transaction('sheets', 'readwrite');
            tx.objectStore('sheets').put({
                id: sheetId, platform: 'local', title: ${JSON.stringify(SHEET_TITLE)},
                description: '', createAt: Date.now(),
                musicList: songs.map(s => ({ platform: s.platform, id: s.id })),
            });
            tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
        });
        db.close();
        return sheetId;
    });
})()`;

/** 随机子集按钮的位置 */
const FIND_BUTTON = `(() => {
    const el = document.querySelector('.random-subset');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
        x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height,
        disabled: el.hasAttribute('data-disabled') && el.getAttribute('data-disabled') !== "false",
    };
})()`;

/** ContextMenu 是否可见，以及菜单项文案 */
const READ_MENU = `(() => {
    const el = document.querySelector('.context-menu--single-column-container');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
        visible: r.width > 0 && r.height > 0,
        x: r.x + r.width / 2,
        y: r.y + 16,
        items: Array.from(el.querySelectorAll('.menu-item span')).map(s => s.textContent),
    };
})()`;

/** 读取播放队列 id 列表（userPerferenceDB 的 playList 键） */
const READ_QUEUE = `(async () => {
    const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('userPerferenceDB');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
    });
    const raw = await new Promise((resolve, reject) => {
        const tx = db.transaction('perference', 'readonly');
        const req = tx.objectStore('perference').get('playList');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    db.close();
    const list = raw?.value ?? [];
    return Array.isArray(list) ? list.map(it => it?.id).filter(Boolean) : [];
})()`;

/** 用 CDP 真实鼠标事件点击某个坐标 */
async function realClick(send, x, y) {
    await send("Input.dispatchMouseEvent", {
        type: "mouseMoved", x, y, button: "none", buttons: 0,
    });
    await send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1,
    });
}

/** 等歌单内容加载完，随机子集按钮从 disabled 变为可点 */
async function waitButtonEnabled(evaluate, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const d = await evaluate("(()=>{const e=document.querySelector('.random-subset');return e?!(e.hasAttribute('data-disabled')&&e.getAttribute('data-disabled')!=='false'):null})()");
        if (d === true) return true;
        await H.sleep(400);
    }
    return false;
}

async function main() {
    const args = H.parseArgs();
    const sourceFromEnv = process.env.MUSICFREE_APP_PATH
        ? { sourceApp: process.env.MUSICFREE_APP_PATH }
        : {};
    const mergedArgs = { ...args, ...sourceFromEnv };
    const env = H.prepareEnvironment(mergedArgs, workName, { skipAudio: true });
    const R = H.makeReporter("tmp/verify-random-subset-results.json");
    const assert = R.assert;

    console.log(`隔离实例：${env.exe}`);
    console.log(`调试端口：${env.port}\n`);

    let app = null;
    let conn = null;

    /** 杀掉当前实例并重启（建歌单 / 改配置后必须重启才进内存 store） */
    async function restartApp() {
        if (app) H.killTree(app);
        app = null;
        try { conn?.ws.close(); } catch {}
        conn = null;
        await H.waitPortFree(env.port);
        app = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        await H.waitReady(conn.evaluate);
        await H.sleep(1500);
    }

    try {
        app = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        await H.waitReady(conn.evaluate);
        await H.sleep(1500);

        // 1. 建歌单 + 设子集大小为 3
        const sheetId = await conn.evaluate(CREATE_SHEET);
        assert("创建测试歌单", sheetId === "verify-random-subset-sheet", sheetId);
        H.writeConfig(env.configPath, (cfg) => {
            cfg["playMusic.randomSubsetSize"] = 3;
        });

        // 2. 重启：歌单列表与配置都在启动时读进内存
        await restartApp();

        // 3. 侧边栏确认歌单出现，单击进入歌单页
        const itemPos = await conn.evaluate(`(() => {
            const items = Array.from(document.querySelectorAll('.side-bar--list-item-container'));
            const target = items.find(el => (el.querySelector('span')?.textContent || '').trim() === ${JSON.stringify(SHEET_TITLE)});
            if (!target) return null;
            const r = target.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })()`);
        assert("测试歌单出现在侧边栏", !!itemPos, JSON.stringify(itemPos));
        if (!itemPos) throw new Error("测试歌单没出现在侧边栏");
        await realClick(conn.send, itemPos.x, itemPos.y);
        await H.sleep(2000);

        // 4. 等按钮可点击（歌单内容加载完）
        const enabled = await waitButtonEnabled(conn.evaluate);
        const btn = await conn.evaluate(FIND_BUTTON);
        assert("歌单页渲染出随机子集按钮", !!btn && btn.w > 0, JSON.stringify(btn));
        assert("按钮处于可点击态（歌单已加载）", enabled && btn.disabled === false, JSON.stringify(btn));
        if (!btn || btn.disabled) throw new Error("随机子集按钮不可用");

        // 5. 真实鼠标点击按钮 —— 核心回归点
        await realClick(conn.send, btn.x, btn.y);
        await H.sleep(400);
        const menu = await conn.evaluate(READ_MENU);
        assert("点击后策略菜单保持显示（未被全局 click 秒关）", !!menu && menu.visible, JSON.stringify(menu));
        assert("菜单含三种抽歌策略", !!menu && menu.items.length === 3, menu ? menu.items.join(" / ") : "无菜单");
        if (!menu || !menu.visible) throw new Error("菜单未显示，回归点失败");

        // 6. 点第一个菜单项（纯随机），验证队列被替换成 3 首子集
        await realClick(conn.send, menu.x, menu.y);
        await H.sleep(800);
        const queue = await conn.evaluate(READ_QUEUE);
        const subsetIds = queue.filter((id) => id.startsWith("verify-rs-s"));
        assert("点策略后队列被替换为 3 首子集", subsetIds.length === 3, JSON.stringify(queue));
        assert("子集只含验证歌单的歌", subsetIds.length === queue.length && queue.length === 3, JSON.stringify(queue));
    } catch (e) {
        console.error("\n验收异常：", e?.stack || e);
        R.assert("验收过程无异常", false, e?.message || String(e));
    } finally {
        if (app) H.killTree(app);
        try { conn?.ws.close(); } catch {}
    }

    R.finalize("tmp/verify-random-subset-results.json");
}

void main();
