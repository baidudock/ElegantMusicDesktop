/**
 * 「只提取到歌曲名 → 给出候选歌手供选择」真机验收（隔离实例）。
 *
 * 用法：node scripts/verify-artist-candidates.js（需先 npm run package）
 *
 * 覆盖：
 * - 本地候选：原始标题残留（《歌名》- 歌手）→ 候选歌手；本地语料无可信歌手
 * - 右键自动矫正 → 弹出选择器 → 点选候选 → 写入 music-meta 且幂等
 * - 无候选时可手动输入歌手
 * - 暂不填写：只矫正歌名并清空噪声歌手，不写歌手
 * - 全库矫正（runAll）把未选歌手的条目汇总进待选清单
 */

// 本文件由 Node 直接执行，是 CommonJS 脚本；require 是有意为之。
/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("node:path");
const fs = require("node:fs");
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

const MENU_LABEL = "自动矫正歌曲名和歌手名";

const songs = [
    {
        platform: "verify", id: "a1",
        title: "《If I Could See You Again》- Shakin' Stevens",
        artist: "全球典藏音乐",
    },
    {
        platform: "verify", id: "a2",
        title: "《No Candidate Song》",
        artist: "全球典藏音乐",
    },
    {
        platform: "verify", id: "a3",
        title: "《Never Chosen》",
        artist: "全球典藏音乐",
    },
    {
        platform: "verify", id: "a4",
        title: "《Fresh Title》- Clean Artist",
        artist: "全球典藏音乐",
    },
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
                id: 'verify-artist-candidates-sheet',
                platform: 'local',
                title: '候选歌手验收歌单',
                description: '',
                createAt: Date.now(),
                musicList: songs.map(s => ({ platform: s.platform, id: s.id })),
            });
            tx.oncomplete = res; tx.onerror = () => rej(tx.error);
        });
        db.close();
        return 'verify-artist-candidates-sheet';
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

async function openSheet(send, evaluate) {
    const pos = await box(
        evaluate,
        `Array.from(document.querySelectorAll('.side-bar--list-item-container'))
            .find(e => (e.querySelector('span')?.textContent || '').trim() === '候选歌手验收歌单')`,
    );
    if (!pos) return false;
    await mouse(send, pos.x, pos.y);
    return await waitFor(evaluate, "!!document.querySelector('tr[data-table-index]')", 15000);
}

/** 真实右键指定行，再真实点击菜单里的自动矫正项 */
async function clickAutoCorrect(send, evaluate, rowIndex) {
    const row = await box(
        evaluate,
        `document.querySelector('tr[data-table-index="${rowIndex}"]')`,
    );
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

const MODAL = ".modal--artist-candidate-container";

async function waitModal(evaluate) {
    return await waitFor(evaluate, `!!document.querySelector('${MODAL}')`, 10000);
}

async function clickModalConfirm(send, evaluate) {
    const pos = await box(
        evaluate,
        `document.querySelector('${MODAL} [data-type="primaryButton"]')`,
        false,
    );
    if (!pos) return false;
    await mouse(send, pos.x, pos.y);
    return true;
}

async function main() {
    console.log("候选歌手选择器真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9241,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "artist-candidates",
        { skipAudio: true },
    );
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
        let { send, evaluate } = conn;
        await H.waitReady(evaluate);

        const ready = await waitFor(
            evaluate,
            "!!globalThis.__elegantMusicMetaCorrect && !!globalThis.__elegantMusicTrackTitle",
            30000,
        );
        assert("诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        // 1) 本地候选（无 meta、无可信语料）：从《歌名》- 歌手 的原始标题提取
        const candidates = await evaluate(
            `globalThis.__elegantMusicMetaCorrect.artistCandidates(${JSON.stringify(songs[0])})`,
        );
        assert(
            "桥：本地候选包含 Shakin' Stevens（原始标题残留）",
            Array.isArray(candidates.local) &&
                candidates.local.includes("Shakin' Stevens") &&
                Array.isArray(candidates.merged) &&
                candidates.merged.includes("Shakin' Stevens"),
            JSON.stringify(candidates),
        );

        const sheetId = await evaluate(CREATE_SHEET);
        assert("注入测试歌单（4 首）", sheetId === "verify-artist-candidates-sheet", sheetId);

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

        const opened = await openSheet(send, evaluate);
        assert("点击歌单打开列表（真实鼠标）", opened);
        if (!opened) throw new Error("歌单列表未渲染，后续无法验证");
        await H.sleep(500);

        // 2) a1：右键自动矫正 → 弹选择器 → 候选可用 → 点选确认
        const clicked1 = await clickAutoCorrect(send, evaluate, 0);
        assert("a1 真实右键 → 菜单项可点击", clicked1 === "ok", clicked1);
        if (clicked1 !== "ok") throw new Error("右键菜单链路未走通");

        const modal1 = await waitModal(evaluate);
        assert("只提取到歌名时弹出歌手选择器", modal1);
        if (!modal1) throw new Error("选择器未弹出，后续无法验证");

        const modalInfo = await evaluate(`(() => {
            const root = document.querySelector('${MODAL}');
            const chips = Array.from(root.querySelectorAll('.candidate-chip'))
                .map(e => (e.textContent || '').trim());
            return {
                items: root.querySelectorAll('.artist-candidate-item').length,
                chips,
                text: (root.querySelector('.header-title')?.textContent || '').trim(),
                subtitle: (root.querySelector('.header-subtitle')?.textContent || '').trim(),
            };
        })()`);
        assert(
            "选择器标题/副标题文案落地",
            modalInfo.text === "选择歌手" &&
                modalInfo.subtitle.includes("只提取到歌曲名"),
            JSON.stringify({ text: modalInfo.text, subtitle: modalInfo.subtitle }),
        );
        assert("选择器只列出 1 首待选歌曲", modalInfo.items === 1, JSON.stringify(modalInfo));
        assert("候选歌手里有 Shakin' Stevens",
            modalInfo.chips.includes("Shakin' Stevens"),
            JSON.stringify(modalInfo.chips));

        const chipPos = await box(
            evaluate,
            `Array.from(document.querySelectorAll('${MODAL} .candidate-chip'))
                .find(e => (e.textContent || '').trim() === "Shakin' Stevens")`,
            false,
        );
        if (chipPos) await mouse(send, chipPos.x, chipPos.y);
        const chipSelected = await evaluate(`(() => {
            const chip = Array.from(document.querySelectorAll('${MODAL} .candidate-chip'))
                .find(e => (e.textContent || '').trim() === "Shakin' Stevens");
            return chip?.dataset.selected === "true";
        })()`);
        assert("点击候选后高亮选中", chipSelected);
        await clickModalConfirm(send, evaluate);
        const closed1 = await waitFor(
            evaluate,
            `!document.querySelector('${MODAL}')`,
            8000,
        );
        assert("确认后选择器关闭", closed1);
        await H.sleep(500);

        const meta1 = (await evaluate(READ_META)).find(
            (m) => m.platform === "verify" && m.id === "a1",
        );
        assert("a1 写入矫正歌名与选中的歌手",
            meta1?.title === "If I Could See You Again" &&
                meta1?.artist === "Shakin' Stevens",
            JSON.stringify(meta1));

        const rowsAfter1 = await evaluate(READ_ROWS);
        assert("a1 列表显示为选中的歌手",
            rowsAfter1[0]?.artist === "Shakin' Stevens",
            JSON.stringify(rowsAfter1[0]));

        // 已选过歌手的条目再次矫正：不再弹选择器、不覆盖用户选择
        const reDecide = await evaluate(
            `globalThis.__elegantMusicMetaCorrect.run(${JSON.stringify([songs[0]])})`,
        );
        assert("已选歌手的条目不再进入待选清单",
            reDecide.pendingArtists.length === 0 && reDecide.corrected === 0,
            JSON.stringify(reDecide));

        // 3) a2：无候选 → 手动输入歌手
        const clicked2 = await clickAutoCorrect(send, evaluate, 1);
        assert("a2 右键自动矫正", clicked2 === "ok", clicked2);
        const modal2 = await waitModal(evaluate);
        assert("a2 弹出选择器", modal2);
        if (modal2) {
            const emptyHint = await waitFor(
                evaluate,
                `Array.from(document.querySelectorAll('${MODAL} .candidate-hint'))
                    .some(e => (e.textContent || '').includes('暂无候选'))`,
                8000,
            );
            assert("无候选时给出「暂无候选，可手动输入」提示", emptyHint);
            const typed = await evaluate(`(() => {
                const input = document.querySelector('${MODAL} .item-manual input');
                if (!input) return false;
                const setter = Object.getOwnPropertyDescriptor(
                    HTMLInputElement.prototype, 'value').set;
                setter.call(input, 'Real Singer');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                return input.value === 'Real Singer';
            })()`);
            assert("手动输入框可输入歌手名", typed);
            await clickModalConfirm(send, evaluate);
            const closed2 = await waitFor(
                evaluate,
                `!document.querySelector('${MODAL}')`,
                8000,
            );
            assert("a2 确认后关闭", closed2);
            await H.sleep(400);
            const meta2 = (await evaluate(READ_META)).find(
                (m) => m.platform === "verify" && m.id === "a2",
            );
            assert("a2 手写歌手写入覆盖",
                meta2?.title === "No Candidate Song" &&
                    meta2?.artist === "Real Singer",
                JSON.stringify(meta2));
        }

        // 4) a3：暂不填写 → 只矫正歌名并清空噪声歌手
        const clicked3 = await clickAutoCorrect(send, evaluate, 2);
        assert("a3 右键自动矫正", clicked3 === "ok", clicked3);
        const modal3 = await waitModal(evaluate);
        assert("a3 弹出选择器", modal3);
        if (modal3) {
            const skipDefault = await evaluate(`(() => {
                const skip = document.querySelector('${MODAL} .skip-button');
                return skip?.dataset.selected === 'true';
            })()`);
            assert("默认选中「暂不填写」", skipDefault);
            await clickModalConfirm(send, evaluate);
            const closed3 = await waitFor(
                evaluate,
                `!document.querySelector('${MODAL}')`,
                8000,
            );
            assert("a3 确认后关闭", closed3);
            await H.sleep(400);
            const meta3 = (await evaluate(READ_META)).find(
                (m) => m.platform === "verify" && m.id === "a3",
            );
            assert("a3 暂不填写：歌名已矫正、噪声歌手清空",
                meta3?.title === "Never Chosen" &&
                    meta3?.artist === "",
                JSON.stringify(meta3));
        }

        // 5) 全库矫正：未选歌手的条目进入待选清单（a4 未被手动处理过）
        const runAll = await evaluate(
            "globalThis.__elegantMusicMetaCorrect.runAll()",
        );
        const pending = runAll?.correct?.pendingArtists || [];
        const a4Pending = pending.find(
            (p) => p.musicItem?.platform === "verify" && p.musicItem?.id === "a4",
        );
        assert("全库矫正汇总待选清单含 a4",
            !!a4Pending,
            JSON.stringify(pending.map((p) => p.musicItem?.id)));
        assert("a4 待选条目带有本地候选 Clean Artist",
            a4Pending?.title === "Fresh Title" &&
                a4Pending?.localCandidates?.includes("Clean Artist"),
            JSON.stringify(a4Pending));
        const metaA4 = (await evaluate(READ_META)).find(
            (m) => m.platform === "verify" && m.id === "a4",
        );
        assert("a4 覆盖写入：歌名已矫正、歌手为空待选",
            metaA4?.title === "Fresh Title" && metaA4?.artist === "",
            JSON.stringify(metaA4));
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
