/**
 * 播放统计「排序 + 同名合并」真机验收（隔离实例，不碰入库便携版用户数据）。
 * 用法：npm run verify:play-stats-ui（需先 npm run package）
 * 用 out/ 新打包产物，注入构造的 playStats 数据后走真实 DOM 交互。
 */

// 本文件由 Node 直接执行，是 CommonJS 脚本；require 是有意为之。
/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("node:path");
const H = require("./lib/acceptance-harness.js");

const repoRoot = H.repoRoot;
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

async function click(send, evaluate, selector) {
    const box = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2,
                 vw: window.innerWidth, vh: window.innerHeight };
    })()`);
    if (!box) throw new Error(`找不到元素 ${selector}`);
    if (box.x < 0 || box.y < 0 || box.x > box.vw || box.y > box.vh) {
        throw new Error(`元素在视口外 ${selector}: ${JSON.stringify(box)}`);
    }
    await send("Input.dispatchMouseEvent", {
        type: "mousePressed", x: box.x, y: box.y, button: "left",
        clickCount: 1, buttons: 1,
    });
    await send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x: box.x, y: box.y, button: "left",
        clickCount: 1, buttons: 0,
    });
}

const readRows = (evaluate) => evaluate(`(() => {
    const rows = Array.from(document.querySelectorAll('.play-stats-table .play-stats-row:not(.play-stats-row--head)'));
    return rows.map(r => {
        // 只取行内直接子 span，避免把歌名里的 +N 徽章算成一列
        const c = r.querySelectorAll(':scope > span');
        return { rank: c[0]?.textContent?.trim(), song: c[1]?.textContent?.trim(),
                 artist: c[2]?.textContent?.trim(), count: c[3]?.textContent?.trim() };
    });
})()`);

const readHeader = (evaluate) => evaluate(`(() => {
    return Array.from(document.querySelectorAll('.play-stats-row--head .play-stats-sort'))
        .map(b => b.textContent.trim());
})()`);

async function main() {
    console.log("播放统计排序 / 合并真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9237,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "play-stats-ui",
        { skipAudio: true },
    );
    const child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        const { send, evaluate } = conn;

        await waitFor(evaluate, "document.readyState === 'complete' && !!document.querySelector('.header-blank')");

        // 1) 注入构造的统计数据（含写法差异 / 括号版本标注 / 不同歌手同名）
        const now = Date.now();
        const t = (p, id, title, artist, playCount, totalSeconds) => [
            `${p}:${id}`,
            { platform: p, id, title, artist, playCount, totalSeconds, lastPlayedAt: now },
        ];
        const data = {
            version: 1,
            updatedAt: now,
            tracks: Object.fromEntries([
                t("local", "a1", "Ｓｏｎｇ", "Ａｒｔｉｓｔ", 3, 300),
                t("local", "a2", "  song  ", "artist", 5, 500),
                t("local", "b1", "Hotel California (2013 Remaster)", "Eagles", 2, 240),
                t("local", "b2", "Hotel California", "Eagles", 1, 220),
                t("local", "c1", "晴天", "周杰伦", 10, 2600),
                t("local", "d1", "Alpha", "Zed", 7, 1500),
                t("local", "e1", "Same Title", "Singer A", 4, 400),
                t("local", "e2", "Same Title", "Singer B", 6, 600),
            ]),
            days: { "2026-12-14": { playCount: 38, totalSeconds: 6360 } },
        };
        const injected = await evaluate(`(async () => {
            const value = ${JSON.stringify(JSON.stringify(data))};
            const db = await new Promise((res, rej) => {
                const q = indexedDB.open('userPerferenceDB');
                q.onsuccess = () => res(q.result);
                q.onerror = () => rej(q.error);
            });
            await new Promise((res, rej) => {
                const tx = db.transaction('perference', 'readwrite');
                tx.objectStore('perference').put({ key: 'playStats', value: JSON.parse(value) });
                tx.oncomplete = () => res();
                tx.onerror = () => rej(tx.error);
            });
            db.close();
            return true;
        })()`);
        assert("注入 playStats 测试数据", injected === true);

        // 2) reload 让 bootstrap 读到数据，再进设置页
        await evaluate("location.hash = '#/setting'; location.reload(); true");
        await H.sleep(2500);
        const ok = await waitFor(
            evaluate,
            "!!document.querySelector('.setting-view--play-stats-container')",
            30000,
        );
        assert("设置页播放统计分区渲染", ok);
        if (!ok) throw new Error("设置页未渲染，后续无法验证");

        const hasTable = await waitFor(
            evaluate,
            "document.querySelectorAll('.play-stats-table .play-stats-row:not(.play-stats-row--head)').length > 0",
            15000,
        );
        assert("统计表格有数据行（非空白态）", hasTable);
        if (!hasTable) throw new Error("数据未加载，后续无法验证");

        let rows = await readRows(evaluate);
        assert("默认按播放次数降序", rows[0].song === "晴天" && rows[0].count === "10",
            `首行=${rows[0].song}/${rows[0].count}`);

        const headers = await readHeader(evaluate);
        assert("4 个可排序表头 + 默认降序箭头", headers.length === 4 && headers[2].includes("↓"),
            headers.join(" | "));

        // 3) 点「歌曲」表头排序（第 2 个按钮）
        await click(send, evaluate, ".play-stats-row--head .play-stats-sort:nth-of-type(1)");
        await H.sleep(300);
        let h = await readHeader(evaluate);
        assert("点击歌曲列切到升序", h[0].includes("↑"), h.join(" | "));
        rows = await readRows(evaluate);
        const songs = rows.map((r) => r.song);
        const iAlpha = songs.findIndex((s) => s.startsWith("Alpha"));
        const iHotel = songs.findIndex((s) => s.startsWith("Hotel California"));
        const iSame = songs.findIndex((s) => s.startsWith("Same Title"));
        assert("按歌曲名升序生效（字母序单调）",
            iAlpha >= 0 && iHotel > iAlpha && iSame > iHotel,
            songs.slice(0, 6).join(" | "));

        await click(send, evaluate, ".play-stats-row--head .play-stats-sort:nth-of-type(1)");
        await H.sleep(300);
        h = await readHeader(evaluate);
        assert("再点一次切到降序", h[0].includes("↓"), h.join(" | "));

        // 4) 切到「仅写法差异」
        await evaluate(`(() => {
            const s = document.querySelector('#play-stats-merge-mode');
            s.value = 'normalize';
            s.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        })()`);
        await H.sleep(400);
        rows = await readRows(evaluate);
        const info = await evaluate("document.querySelector('.play-stats-hints')?.textContent?.trim()");
        const totalNorm = rows.reduce((s, r) => s + Number(r.count || 0), 0);
        assert("写法差异档合并生效（song 两条合成 8 次）",
            rows.some((r) => r.song.includes("song") && r.count === "8"),
            `info=${info} 行=${rows.map(r => r.song + "/" + r.count).slice(0, 6).join(" | ")}`);
        assert("显示合并组数与减少条数", /合并/.test(info || "") && /1/.test(info || ""), info);
        assert("合并后总播放次数不丢失", totalNorm === 38, `合计=${totalNorm}`);

        const badge = await evaluate("!!document.querySelector('.play-stats-merged-badge')");
        assert("合并行显示 +N 徽章", badge);

        // 5) 切到「含版本标注」
        await evaluate(`(() => {
            const s = document.querySelector('#play-stats-merge-mode');
            s.value = 'aggressive';
            s.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        })()`);
        await H.sleep(400);
        rows = await readRows(evaluate);
        const totalAgg = rows.reduce((s, r) => s + Number(r.count || 0), 0);
        assert("版本标注档进一步合并（Hotel California 合并）",
            rows.some((r) => r.song.includes("Hotel California") && r.count === "3"),
            rows.map((r) => r.song + "/" + r.count).join(" | "));
        assert("宽松档总播放次数仍守恒", totalAgg === 38, `合计=${totalAgg}`);

        // 6) 切回不合并，恢复原口径
        await evaluate(`(() => {
            const s = document.querySelector('#play-stats-merge-mode');
            s.value = 'off';
            s.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        })()`);
        await H.sleep(400);
        rows = await readRows(evaluate);
        assert("关掉合并可回到原始 8 条", rows.length === 8, `行数=${rows.length}`);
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
