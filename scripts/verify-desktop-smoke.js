/**
 * 桌面版冒烟测试。
 *
 * 单元测试管不到 UI / IPC / 播放链路 —— 那些只能靠真机点一遍。
 * 这个脚本用 CDP 连上跑起来的桌面版，按真实鼠标事件走一遍关键交互，
 * 把「加新功能有没有把老功能弄坏」变成能自动跑出来的检查。
 *
 * 用法：
 *   npm run verify:desktop
 *
 * 环境变量：
 *   MUSICFREE_DEBUG_PORT  调试端口（默认 9225）
 *   MUSICFREE_APP_PATH    要测的应用路径（默认 release/portable/MusicFree.exe）
 */

// 本文件由 Node 直接执行（`npm run verify:desktop`），是 CommonJS 脚本；
// require 是有意为之，不是 TypeScript 模块里的误用。
/* eslint-disable @typescript-eslint/no-require-imports */

const { spawn, execSync } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");

const repoRoot = path.resolve(__dirname, "..");
const debugPort = process.env.MUSICFREE_DEBUG_PORT || "9225";
const appPath = path.resolve(
    repoRoot,
    process.env.MUSICFREE_APP_PATH || "release/portable/MusicFree.exe",
);

/** 断言结果 */
const results = [];
function assert(name, ok, detail) {
    results.push({ name, ok: !!ok, detail });
    console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 收掉整个 Electron 进程树（只 kill 主进程会留下持锁的渲染 / GPU 孤儿） */
function killProcessTree(child) {
    if (!child) {
        return;
    }
    if (process.platform === "win32") {
        try {
            execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: "ignore" });
        } catch {
            // 进程可能已自行退出，忽略即可
        }
    } else {
        child.kill();
    }
}

function getTargets() {
    return new Promise((resolve, reject) => {
        http
            .get(`http://127.0.0.1:${debugPort}/json/list`, (res) => {
                let body = "";
                res.on("data", (c) => (body += c));
                res.on("end", () => {
                    try {
                        resolve(JSON.parse(body));
                    } catch (e) {
                        reject(e);
                    }
                });
            })
            .on("error", reject);
    });
}

/** 连上主窗口 */
async function connect() {
    const targets = await getTargets();
    const page = targets.find(
        (t) => t.type === "page" && t.url.includes("main_window"),
    );
    if (!page) {
        throw new Error(`没找到主窗口（调试端口 ${debugPort}）`);
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const msgId = ++id;
            pending.set(msgId, { resolve, reject });
            ws.send(JSON.stringify({ id: msgId, method, params }));
        });
    ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
        }
    });
    await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve);
        ws.addEventListener("error", reject);
    });
    const evaluate = async (expression) => {
        const r = await send("Runtime.evaluate", {
            expression,
            returnByValue: true,
            awaitPromise: true,
        });
        if (r.exceptionDetails) {
            throw new Error(JSON.stringify(r.exceptionDetails));
        }
        return r.result.value;
    };
    return { ws, send, evaluate };
}

/**
 * 等页面上某个条件成立。
 *
 * 调试端口一开就能连上，但那会儿页面往往还没渲染完 ——
 * 直接断言会得到「元素不存在」的假失败。
 */
async function waitFor(evaluate, expression, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await evaluate(expression)) {
                return true;
            }
        } catch {
            // 页面正在导航，忽略这一次
        }
        await sleep(300);
    }
    return false;
}

/** 真实鼠标单击 */
async function clickOnce(send, x, y) {
    await send("Input.dispatchMouseEvent", {
        type: "mousePressed", x, y, button: "left", clickCount: 1, buttons: 1,
    });
    await send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x, y, button: "left", clickCount: 1, buttons: 0,
    });
}

/** 真实鼠标双击（两次按下抬起，间隔在双击判定窗口内） */
async function doubleClick(send, x, y) {
    await clickOnce(send, x, y);
    await sleep(80);
    await clickOnce(send, x, y);
}

/** 读列表当前的滚动状态 */
const readList = (evaluate) =>
    evaluate(`(() => {
        const pc = document.querySelector('#page-container');
        const rows = document.querySelectorAll('.music-list-container tbody tr');
        const idxs = Array.from(rows).map(r => Number(r.dataset.tableIndex));
        return {
            hasList: rows.length > 0,
            scrollTop: pc ? Math.round(pc.scrollTop) : null,
            maxScroll: pc ? Math.round(pc.scrollHeight - pc.clientHeight) : null,
            firstIndex: idxs.length ? Math.min(...idxs) : null,
            lastIndex: idxs.length ? Math.max(...idxs) : null,
        };
    })()`);

async function main() {
    console.log("桌面版冒烟测试：");

    if (!fs.existsSync(appPath)) {
        console.error(`\n✗ 找不到应用：${appPath}`);
        console.error("  先跑 npm run package && npm run deploy:portable");
        process.exit(1);
    }

    // 应用没起来就把它拉起来
    let child = null;
    try {
        await getTargets();
        console.log("  应用已在运行，直接接入");
    } catch {
        console.log("  应用未运行，正在启动…");
        // Electron 系 IDE 会把 ELECTRON_RUN_AS_NODE=1 注入所有子进程环境。
        // 便携版 MusicFree.exe 一旦继承它就会退化成纯 Node 运行：不创建窗口、
        // 不开 CDP，且没有脚本参数时直接 exit(0)、零输出 —— 表现和「无 GUI
        // 会话 / 启动即崩」几乎一样，曾据此误判为本机环境限制。
        // 启动前显式剔除，保证走真正的 Electron GUI 入口。
        const appEnv = { ...process.env, MUSICFREE_DEBUG_PORT: debugPort };
        delete appEnv.ELECTRON_RUN_AS_NODE;
        child = spawn(appPath, [], {
            cwd: path.dirname(appPath),
            env: appEnv,
            detached: false,
            stdio: "ignore",
        });
        // 等「主窗口 target」真正注册出来。
        // 只看端口能否连上是不够的：CDP /json/list 在窗口创建前就会返回成功，
        // 那时 connect() 找不到 main_window 会直接报「没找到主窗口」。
        for (let i = 0; i < 40; i++) {
            await sleep(1000);
            try {
                const targets = await getTargets();
                if (
                    targets.some(
                        (t) =>
                            t.type === "page" &&
                            t.url.includes("main_window"),
                    )
                ) {
                    break;
                }
            } catch {
                // 端口还没开，继续等
            }
        }
    }

    let conn;
    try {
        conn = await connect();
    } catch (e) {
        console.error(`\n✗ 连不上主窗口：${e.message}`);
        killProcessTree(child);
        process.exit(1);
    }

    const { ws, send, evaluate } = conn;

    try {
        // 0) 等主窗口真的渲染出来（调试端口一开就能连上，但那会儿还没渲染完）
        const ready = await waitFor(
            evaluate,
            `document.readyState === 'complete' && !!document.querySelector('.header-blank')`,
        );

        // 1) 顶栏空白区在，且不是拖动区（不然收不到鼠标事件）
        const blank = await evaluate(`(() => {
            const el = document.querySelector('.header-blank');
            if (!el) return { found: false };
            const r = el.getBoundingClientRect();
            return {
                found: true,
                x: Math.round(r.x), y: Math.round(r.y),
                w: Math.round(r.width), h: Math.round(r.height),
                appRegion: getComputedStyle(el).getPropertyValue('-webkit-app-region'),
                title: el.getAttribute('title'),
            };
        })()`);
        assert(
            "主窗口已渲染",
            ready,
            ready ? "" : "等不到 .header-blank 出现",
        );
        assert("顶栏空白区存在", blank.found, blank.found ? "" : "找不到 .header-blank");
        if (!blank.found) {
            throw new Error("空白区不存在，后面的检查没法做");
        }
        assert(
            "空白区不是拖动区（否则收不到鼠标事件）",
            blank.appRegion === "no-drag",
            `app-region=${blank.appRegion}`,
        );
        assert("空白区有 tooltip", !!blank.title, blank.title ?? "");

        // 2) 列表状态
        //    等一会儿看有没有歌单列表；没有就跳过滚动相关检查
        //    （应用启动后会回到上次浏览的页面，不一定停在有列表的页面）
        await waitFor(
            evaluate,
            `document.querySelectorAll('.music-list-container tbody tr').length > 0`,
            8000,
        );
        let list = await readList(evaluate);
        if (!list.hasList) {
            console.log("  … 当前页面没有歌曲列表，跳过滚动相关检查");
        } else {
            const cx = blank.x + Math.round(blank.w / 2);
            const cy = blank.y + Math.round(blank.h / 2);

            // 单击不该有任何反应
            const before = list;
            await clickOnce(send, cx, cy);
            await sleep(800);
            list = await readList(evaluate);
            assert(
                "单击空白处不触发跳转",
                list.scrollTop === before.scrollTop,
                `scrollTop ${before.scrollTop} → ${list.scrollTop}`,
            );

            // 第一次双击 → 队首
            // 条件轮询代替固定 sleep：渲染慢时固定等待会读到中间态
            await doubleClick(send, cx, cy);
            await waitFor(
                evaluate,
                `(() => {
                    const rows = document.querySelectorAll('.music-list-container tbody tr');
                    return rows.length > 0 &&
                        Math.min(...Array.from(rows).map(r => Number(r.dataset.tableIndex))) === 0;
                })()`,
                5000,
            );
            list = await readList(evaluate);
            assert(
                "双击跳到队首",
                list.firstIndex === 0,
                `首个渲染行=${list.firstIndex}`,
            );

            // 第二次双击 → 队尾
            // 虚拟列表分页是异步补齐的，双击后 scrollTop 分几次才到位；
            // 原来固定 sleep(1500) 偶发不够（出现过末行 39 / scrollTop 246）。
            // 改成条件轮询 + 二次确认，避免「短暂到位」的假阳性。
            await doubleClick(send, cx, cy);
            const tailExpression = `(() => {
                const pc = document.querySelector('#page-container');
                if (!pc) return false;
                const max = Math.round(pc.scrollHeight - pc.clientHeight);
                return max > 0 && Math.round(pc.scrollTop) >= max - 8;
            })()`;
            let tailReached = await waitFor(evaluate, tailExpression, 10000);
            if (tailReached) {
                await sleep(400);
                tailReached = await evaluate(tailExpression);
            }
            list = await readList(evaluate);
            const atTail =
                tailReached &&
                list.maxScroll !== null &&
                list.scrollTop >= list.maxScroll - 8 &&
                list.lastIndex !== null;
            assert(
                "再双击跳到队尾",
                atTail,
                `scrollTop=${list.scrollTop} / max=${list.maxScroll}，末行=${list.lastIndex}` +
                    (tailReached ? "" : "（等待滚动到位超时）"),
            );
        }
    } finally {
        ws.close();
        killProcessTree(child);
    }

    const failed = results.filter((r) => !r.ok);
    if (failed.length) {
        console.error(`\n✗ ${failed.length}/${results.length} 项检查未通过`);
        process.exit(1);
    }
    console.log(`\n✓ ${results.length} 项检查全部通过`);
}

main().catch((e) => {
    console.error(`\n✗ 冒烟测试失败：${e.message}`);
    process.exit(1);
});
