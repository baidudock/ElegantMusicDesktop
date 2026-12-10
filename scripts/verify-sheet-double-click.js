/**
 * 侧边栏「双击歌单名称」的真机验收。
 *
 * 覆盖两条路径（与设置里的「双击音乐列表时」选项一一对应）：
 *   1. replace —— 整张歌单替换播放队列
 *   2. normal  —— 整张歌单追加到队尾，不打断当前播放
 *
 * 同时验证：旧的「双击跳到列表首尾」行为已被移除（不再滚��� #page-container）。
 *
 * 用法：node tmp/verify-sheet-double-click.js
 */

/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");
const H = require("./lib/acceptance-harness");

const workName = "sheet-double-click";

/** 在页面里建一张测试歌单（直接写 musicSheetDB），返回歌单 id */
const CREATE_SHEET = `(() => {
    const songs = [
        { platform: 'local', id: 'verify-dc-s1', title: '验证曲一' },
        { platform: 'local', id: 'verify-dc-s2', title: '验证曲二' },
        { platform: 'local', id: 'verify-dc-s3', title: '验证曲三' },
    ];
    const db = new Promise((resolve, reject) => {
        const req = indexedDB.open('musicSheetDB');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
    });
    return db.then(async (db) => {
        const sheetId = 'verify-double-click-sheet';
        // 写歌曲（musicStore 存歌单内保存的所有音乐信息）
        await new Promise((resolve, reject) => {
            const tx = db.transaction('musicStore', 'readwrite');
            const store = tx.objectStore('musicStore');
            for (const s of songs) store.put(s);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
        // 写歌单（sheets 表；musicList 只存 platform + id）
        await new Promise((resolve, reject) => {
            const tx = db.transaction('sheets', 'readwrite');
            const store = tx.objectStore('sheets');
            store.put({
                id: sheetId,
                platform: 'local',
                title: '双击验证歌单',
                description: '',
                createAt: Date.now(),
                musicList: songs.map(s => ({ platform: s.platform, id: s.id })),
            });
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
        });
        db.close();
        return sheetId;
    });
})()`;

/**
 * 读取当前播放队列（只取 id 列表，便于比对）。
 *
 * 队列本身在 React store 里，没有 window 全局可读；
 * 但 setMusicQueue 会把整份队列写进 userPerPreferenceDB 的 playList 键，
 * 所以从 IndexedDB 读它最接近真实状态。
 */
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

/** 读取播放队列条数（走应用 store 更准） */
const READ_QUEUE_LEN = `(() => {
    try {
        const el = document.querySelector('[data-role="queue-count"]');
        return el ? Number(el.textContent) : null;
    } catch { return null; }
})()`;

/** 找到侧边栏里标题为指定文字的歌单项 */
const FIND_SHEET_ITEM = (title) => `(() => {
    const items = Array.from(document.querySelectorAll('.side-bar--list-item-container'));
    const target = items.find(el => (el.querySelector('span')?.textContent || '').trim() === ${JSON.stringify(title)});
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
})()`;

/** 当前页面滚动位置（判断是否发生了「跳到首尾」的滚动） */
const READ_SCROLL = `(() => {
    const c = document.querySelector('#page-container');
    return c ? { top: Math.round(c.scrollTop), height: Math.round(c.scrollHeight) } : null;
})()`;

async function main() {
    const args = H.parseArgs();
    const env = H.prepareEnvironment(args, workName, { skipAudio: true });
    const checks = [];
    const assert = (name, ok, detail = "") => {
        checks.push({ name, ok: !!ok, detail: String(detail) });
        console.log(`${ok ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
    };

    console.log(`隔离实例：${env.exe}`);
    console.log(`调试端口：${env.port}\n`);

    /** 当前连接的应用实例（重启时要换） */
    let app = null;
    let conn = null;

    /** 杀掉当前实例并重新启动（配置改动需要重启才生效） */
    async function restartApp() {
        if (app) {
            H.killTree(app);
            app = null;
        }
        try {
            conn?.ws.close();
        } catch {}
        conn = null;
        await H.waitPortFree(env.port);
        app = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        await H.waitReady(conn.evaluate);
        await H.sleep(1500);
    }

    /** 双击侧边栏的测试歌单 */
    async function doubleClickSheet() {
        return await conn.evaluate(`(() => {
            const el = Array.from(document.querySelectorAll('.side-bar--list-item-container'))
                .find(e => (e.querySelector('span')?.textContent || '').trim() === '双击验证歌单');
            if (!el) return false;
            el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            return true;
        })()`);
    }

    /** 把一份队列写进 IndexedDB（下次启动时会被读进 store） */
    async function seedQueue(queue) {
        await conn.evaluate(`(async () => {
            const q = ${JSON.stringify(queue)};
            const db = await new Promise((resolve, reject) => {
                const req = indexedDB.open('userPerferenceDB');
                req.onerror = () => reject(req.error);
                req.onsuccess = () => resolve(req.result);
            });
            await new Promise((resolve, reject) => {
                const tx = db.transaction('perference', 'readwrite');
                tx.objectStore('perference').put({ key: 'playList', value: q });
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error);
            });
            db.close();
            return true;
        })()`);
    }

    try {
        app = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        await H.waitReady(conn.evaluate);

        // 1. 建测试歌单
        const sheetId = await conn.evaluate(CREATE_SHEET);
        assert("创建测试歌单", sheetId === "verify-double-click-sheet", sheetId);

        // 歌单列表在应用启动时读进内存 store，新建的歌单要重启才出现
        await restartApp();

        // 2. 确认歌单出现在侧边栏
        const itemPos = await conn.evaluate(FIND_SHEET_ITEM("双击验证歌单"));
        assert("测试歌单出现在侧边栏", !!itemPos, JSON.stringify(itemPos));
        if (!itemPos) {
            throw new Error("测试歌单没出现在侧边栏，后续无法验证");
        }

        // 3. 记录滚动位置（用于验证旧的滚动行为已消失）
        const scrollBefore = await conn.evaluate(READ_SCROLL);

        // ---------- 路径 A：replace ----------
        H.writeConfig(env.configPath, (cfg) => {
            cfg["playMusic.clickMusicList"] = "replace";
        });
        // 配置在主进程启动时读入，改完必须重启
        await restartApp();
        // 清掉上轮遗留的队列，保证起点干净
        await seedQueue([]);
        await restartApp();

        const clickedA = await doubleClickSheet();
        assert("replace 模式：双击事件已发出", clickedA === true);
        await H.sleep(3000);

        const queueA = await conn.evaluate(READ_QUEUE);
        assert(
            "replace 模式：双击后播放队列 = 该歌单 3 首",
            Array.isArray(queueA) && queueA.length === 3,
            `队列=${JSON.stringify(queueA)}`,
        );
        assert(
            "replace 模式：队列里是这张歌单的歌",
            Array.isArray(queueA) &&
                queueA.every((id) =>
                    ["verify-dc-s1", "verify-dc-s2", "verify-dc-s3"].includes(id),
                ),
            JSON.stringify(queueA),
        );

        // 旧的滚动行为不应再发生
        const scrollAfter = await conn.evaluate(READ_SCROLL);
        const scrolled =
            scrollBefore &&
            scrollAfter &&
            Math.abs(scrollAfter.top - scrollBefore.top) > 50;
        assert(
            "双击不再触发「跳到列表首尾」的滚动",
            !scrolled,
            `前=${JSON.stringify(scrollBefore)} 后=${JSON.stringify(scrollAfter)}`,
        );

        // ---------- 路径 B：normal（追加到队尾） ----------
        H.writeConfig(env.configPath, (cfg) => {
            cfg["playMusic.clickMusicList"] = "normal";
        });
        await restartApp();
        // 先往队列里塞一首「已存在」的歌，用于验证去重
        await seedQueue([
            { platform: "local", id: "verify-dc-s1", title: "验证曲一" },
        ]);
        await restartApp();

        const preQueue = await conn.evaluate(READ_QUEUE);
        assert(
            "normal 模式：前置队列 = 1 首",
            Array.isArray(preQueue) && preQueue.length === 1,
            `队列=${JSON.stringify(preQueue)}`,
        );

        const clickedB = await doubleClickSheet();
        assert("normal 模式：双击事件已发出", clickedB === true);
        await H.sleep(3000);

        const queueB = await conn.evaluate(READ_QUEUE);
        assert(
            "normal 模式：追加后队列 = 原有 1 首 + 新增 2 首 = 3 首",
            Array.isArray(queueB) && queueB.length === 3,
            `队列=${JSON.stringify(queueB)}`,
        );
        assert(
            "normal 模式：已在队列里的歌被跳过（不重复）",
            Array.isArray(queueB) &&
                queueB.filter((id) => id === "verify-dc-s1").length === 1,
            JSON.stringify(queueB),
        );
        assert(
            "normal 模式：原有歌仍在队首、新增的歌在后面",
            Array.isArray(queueB) &&
                queueB[0] === "verify-dc-s1" &&
                queueB.includes("verify-dc-s2") &&
                queueB.includes("verify-dc-s3"),
            JSON.stringify(queueB),
        );

        // ---------- 汇总 ----------
        const pass = checks.filter((c) => c.ok).length;
        console.log(`\n${pass}/${checks.length} 项通过`);
        const outPath = path.join(
            env.workDir,
            "verify-sheet-double-click-results.json",
        );
        fs.mkdirSync(env.workDir, { recursive: true });
        fs.writeFileSync(
            outPath,
            JSON.stringify({ checks, pass, total: checks.length }, null, 2),
            "utf8",
        );
        console.log(`报告：${outPath}`);
        if (pass !== checks.length) {
            process.exitCode = 1;
        }
    } finally {
        try {
            conn?.ws.close();
        } catch {}
        H.killTree(app);
    }
}

main().catch((e) => {
    console.error("验收失败：", e);
    process.exitCode = 1;
});
