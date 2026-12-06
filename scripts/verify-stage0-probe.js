/**
 * 阶段 0 只读探针（真机 CDP）。
 *
 * 目的：把「播放统计真能读」从设计文档里的「需人工真机确认」变成可自动取证，
 * 同时采集隔离方案 §六 阶段 0 要求的音频环境基线（音源 origin / 可视化开关 /
 * captureStream 能力 / AudioContext 数量 / 媒体资源加载时序）。
 *
 * 严格只读，本脚本与 renderer 侧的诊断桥都不做任何写操作：
 * - 不订阅播放器事件、不调用播放器命令、不建 / 不接管音频节点；
 * - 不写 IndexedDB；相反，会在采样前后各读一次 playStats 并比对，
 *   用「值未变」反证探针零写入。
 *
 * 用法：
 *   npm run verify:stage0
 *   npm run verify:stage0 -- --out docs/stage0-baseline.json
 *
 * 环境变量：
 *   MUSICFREE_DEBUG_PORT  调试端口（默认 9225）
 *   MUSICFREE_APP_PATH    应用路径（默认 release/portable/MusicFree.exe）
 *
 * 判据见 docs/superpowers/specs/2026-12-06-stage0-readonly-probe-design.md。
 */

// 本文件由 Node 直接执行，是 CommonJS 脚本；require 是有意为之。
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

const outArgIndex = process.argv.indexOf("--out");
const outFile =
    outArgIndex >= 0 && process.argv[outArgIndex + 1]
        ? path.resolve(repoRoot, process.argv[outArgIndex + 1])
        : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getTargets() {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${debugPort}/json/list`, (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => {
                try {
                    resolve(JSON.parse(body));
                } catch (e) {
                    reject(e);
                }
            });
        }).on("error", reject);
    });
}

function killProcessTree(child) {
    if (!child) return;
    if (process.platform === "win32") {
        try {
            execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: "ignore" });
        } catch {
            // 进程可能已自行退出
        }
    } else {
        child.kill();
    }
}

/** 连上主窗口；额外收集 CDP 事件（WebAudio contextCreated 等） */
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
    const events = [];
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
        } else if (msg.method) {
            events.push(msg);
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
    return { ws, send, evaluate, events };
}

async function waitFor(evaluate, expression, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await evaluate(expression)) return true;
        } catch {
            // 页面正在导航
        }
        await sleep(300);
    }
    return false;
}

/** 启动应用（应用已在跑就直接接入） */
async function ensureApp() {
    try {
        await getTargets();
        console.log("  应用已在运行，直接接入");
        return null;
    } catch {
        console.log("  应用未运行，正在启动…");
    }
    if (!fs.existsSync(appPath)) {
        throw new Error(`找不到应用：${appPath}（先跑 npm run package && npm run deploy:portable）`);
    }
    // Electron 系 IDE 会注入 ELECTRON_RUN_AS_NODE=1，会让便携版退化成纯 Node 静默退出
    const appEnv = { ...process.env, MUSICFREE_DEBUG_PORT: debugPort };
    delete appEnv.ELECTRON_RUN_AS_NODE;
    const child = spawn(appPath, [], {
        cwd: path.dirname(appPath),
        env: appEnv,
        detached: false,
        stdio: "ignore",
    });
    for (let i = 0; i < 40; i++) {
        await sleep(1000);
        try {
            const targets = await getTargets();
            if (
                targets.some(
                    (t) => t.type === "page" && t.url.includes("main_window"),
                )
            ) {
                return child;
            }
        } catch {
            // 端口还没开
        }
    }
    killProcessTree(child);
    throw new Error("等待主窗口 target 超时");
}

/** CDP 侧只读采集环境基线（不修改 DOM / 不调用 captureStream / 不建 AudioContext） */
const COLLECT_ENV = `(() => {
    // 应用把真实音频元素暴露为 window.ad（audio-controller.ts），
    // DOM 里的 <audio> 可能是卡拉OK等功能的其它元素，不能只靠 querySelector。
    const audio = window.ad instanceof HTMLMediaElement
        ? window.ad
        : document.querySelector("audio");
    let sourceOrigin = "";
    if (audio && audio.currentSrc) {
        try {
            const u = new URL(audio.currentSrc, location.href);
            sourceOrigin = u.protocol === "blob:" ? "blob:"
                : u.protocol === "file:" ? "file:"
                : u.origin;
        } catch { sourceOrigin = "(unparsable)"; }
    }
    let timeline = [];
    try {
        timeline = performance.getEntriesByType("resource")
            .filter((e) => e.initiatorType === "media" ||
                /\\.(mp3|m4a|flac|wav|ogg|aac|wma)(\\?|$)/i.test(e.name) ||
                e.name.startsWith("blob:"))
            .map((e) => Math.round(e.startTime))
            .sort((a, b) => a - b)
            .slice(0, 30);
    } catch {}
    return {
        sourceOrigin,
        hasAudioElement: !!audio,
        crossOrigin: audio ? audio.crossOrigin : null,
        captureStreamSupported:
            typeof HTMLMediaElement !== "undefined" &&
            typeof HTMLMediaElement.prototype.captureStream === "function",
        audioContextCount: null,
        mediaResourceTimeline: timeline,
    };
})()`;

/** 读 IndexedDB 里的 playStats（原生只读；库不存在时不 open，避免创建空库） */
const READ_IDB = `(async () => {
    try {
        if (typeof indexedDB.databases !== "function") return { ok: false, reason: "databases() unavailable" };
        const dbs = await indexedDB.databases();
        if (!dbs.some((d) => d.name === "userPerferenceDB")) {
            return { ok: true, value: null };
        }
        const value = await new Promise((resolve, reject) => {
            const req = indexedDB.open("userPerferenceDB");
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains("perference")) {
                    db.close();
                    resolve(null);
                    return;
                }
                const g = db.transaction("perference", "readonly")
                    .objectStore("perference").get("playStats");
                g.onsuccess = () => { db.close(); resolve(g.result ? g.result.value : null); };
                g.onerror = () => { db.close(); reject(g.error); };
            };
        });
        return { ok: true, value };
    } catch (e) { return { ok: false, reason: String(e) }; }
})()`;

/** 源码侧静态复核：装配层去注释后不得出现任何音频链路关键词 */
function checkSourceClean() {
    const file = path.join(repoRoot, "src/renderer/core/stage0-probe/index.ts");
    if (!fs.existsSync(file)) {
        return { ok: false, missing: [file] };
    }
    const code = fs
        .readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
    const forbidden = [
        "AudioContext",
        "captureStream",
        "crossOrigin",
        "createGain",
        "setLocalGain",
        "audioController",
        "createMediaElementSource",
        "BiquadFilter",
        "seekTo(",
        "pause(",
        "setVolume(",
        "setUserPreferenceIDB",
        "trackPlayer.on",
        "trackPlayer.off",
    ];
    const missing = forbidden.filter((kw) => code.includes(kw));
    return { ok: missing.length === 0, missing };
}

const SAFE_SURFACE = ["version", "sample", "surface"];

function countAudioContexts(events) {
    const created = new Set();
    const destroyed = new Set();
    for (const e of events) {
        if (e.method === "WebAudio.contextCreated" && e.params?.context?.contextId) {
            created.add(e.params.context.contextId);
        }
        if (e.method === "WebAudio.contextWillBeDestroyed" && e.params?.contextId) {
            destroyed.add(e.params.contextId);
        }
    }
    return { created: created.size, alive: created.size - destroyed.size };
}

async function main() {
    console.log("阶段 0 只读探针（真机 CDP）：\n");

    let child = null;
    let conn = null;
    try {
        child = await ensureApp();
        conn = await connect();
        const { ws, send, evaluate, events } = conn;

        const ready = await waitFor(
            evaluate,
            "document.readyState === 'complete' && !!window.__musicfreeStage0Probe",
        );
        if (!ready) {
            throw new Error(
                "主窗口已渲染但只读诊断桥未挂载 —— 便携版 bundle 可能不是本轮产物，需重新 package + deploy:portable",
            );
        }

        // WebAudio domain 只做事件订阅，不创建 / 不修改任何 AudioContext
        let webAudioAvailable = true;
        try {
            await send("WebAudio.enable");
            await sleep(600);
        } catch {
            webAudioAvailable = false;
        }

        const surface = await evaluate(
            "window.__musicfreeStage0Probe.surface()",
        );
        const surfaceReadonly =
            Array.isArray(surface) &&
            surface.length === SAFE_SURFACE.length &&
            surface.every((k, i) => k === SAFE_SURFACE[i]);

        const envBefore = await evaluate(COLLECT_ENV);
        const idbBefore = await evaluate(READ_IDB);

        const env = {
            ...envBefore,
            audioContextCount: webAudioAvailable
                ? countAudioContexts(events).alive
                : null,
        };

        const sourceClean = checkSourceClean();
        // zeroAudioTouch 只承载「静态证据」：源码无音频关键词 + 桥表面只读。
        // IDB 是否可读写 / 采样前后是否变化属于运行时复核，放在下面单独判定，
        // 不混进这一项（否则 CDP 侧原生读失败会误伤源码结论）。
        const zeroAudioTouch = sourceClean.ok && surfaceReadonly;

        const result = await evaluate(
            `window.__musicfreeStage0Probe.sample(${JSON.stringify(env)}, ${zeroAudioTouch})`,
        );
        if (!result || !result.text) {
            throw new Error("桥采样未返回有效结果");
        }

        const idbAfter = await evaluate(READ_IDB);
        const audioCtxAfter = webAudioAvailable
            ? countAudioContexts(events).alive
            : null;

        // 四项零音频触碰证据（运行时复核）
        const idbReadable = idbBefore.ok === true && idbAfter.ok === true;
        const idbUnchanged =
            idbReadable &&
            JSON.stringify(idbBefore.value ?? null) ===
                JSON.stringify(idbAfter.value ?? null);
        const ctxStable =
            env.audioContextCount === null ||
            audioCtxAfter === null ||
            env.audioContextCount === audioCtxAfter;

        console.log(result.text);
        console.log("\n  零音频触碰复核：");
        console.log(
            `    ${sourceClean.ok ? "✓" : "✗"} 装配层源码无音频链路关键词` +
                (sourceClean.ok ? "" : `（命中：${sourceClean.missing.join(", ")}）`),
        );
        console.log(
            `    ${surfaceReadonly ? "✓" : "✗"} 桥只暴露只读入口 [${(surface || []).join(", ")}]`,
        );
        console.log(
            `    ${idbUnchanged ? "✓" : "✗"} 采样前后 IndexedDB playStats 未变化` +
                `（before=${idbBefore.ok ? "可读" : "不可读"} / after=${idbAfter.ok ? "可读" : "不可读"}）` +
                (idbReadable ? "" : " — CDP 原生只读通道不可用，见下方 caveats"),
        );
        console.log(
            `    ${ctxStable ? "✓" : "✗"} 采样前后 AudioContext 数量稳定` +
                `（${env.audioContextCount ?? "n/a"} → ${audioCtxAfter ?? "n/a"}）`,
        );

        const runtimeClean = idbUnchanged && ctxStable;
        const finalReadable =
            result.verdict.readable && zeroAudioTouch && runtimeClean;

        console.log(
            `\n  最终结论：${finalReadable ? "播放统计真能读 ✓" : "读数链路未完全打通 ✗"}`,
        );
        if (!runtimeClean) {
            console.log("    · 运行时零触碰复核未通过，请检查上述 ✗ 项");
        }

        if (outFile) {
            // JSON.stringify 会把 Infinity 写成 null，在这里显式标注为「时长未知」，
            // 避免基线文件里的 duration:null 被误读成「getter 没读到」。
            const rawDuration = result.report.player.duration;
            const mediaEvidence = await evaluate(`(() => {
                const a = window.ad;
                if (!(a instanceof HTMLMediaElement)) return null;
                // 隐私：只记 origin / 协议，绝不把完整音源 URL 写进基线文件。
                // 与 COLLECT_ENV 同源提取逻辑保持一致（设计文档 §五 / PITFALLS A6）。
                let mediaOrigin = "";
                if (a.currentSrc) {
                    try {
                        const u = new URL(a.currentSrc, location.href);
                        mediaOrigin = u.protocol === "blob:" ? "blob:"
                            : u.protocol === "file:" ? "file:"
                            : u.origin;
                    } catch { mediaOrigin = "(unparsable)"; }
                }
                return {
                    mediaOrigin,
                    readyState: a.readyState,
                    paused: a.paused,
                    currentTime: a.currentTime,
                    duration: Number.isFinite(a.duration) ? a.duration : "Infinity",
                };
            })()`);
            const baseline = {
                capturedAt: new Date().toISOString(),
                appPath: path.relative(repoRoot, appPath).replace(/\\/g, "/"),
                debugPort,
                report: {
                    ...result.report,
                    player: {
                        ...result.report.player,
                        duration: Number.isFinite(rawDuration)
                            ? rawDuration
                            : "Infinity（音源元数据未加载，时长未知）",
                    },
                },
                verdict: result.verdict,
                runtimeMediaEvidence: mediaEvidence,
                zeroAudioTouchEvidence: {
                    sourceClean: sourceClean.ok,
                    surfaceReadonly,
                    idbUnchanged,
                    audioContextStable: ctxStable,
                    webAudioAvailable,
                },
                finalReadable,
            };
            fs.mkdirSync(path.dirname(outFile), { recursive: true });
            fs.writeFileSync(outFile, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
            console.log(`\n  基线已写入：${path.relative(repoRoot, outFile).replace(/\\/g, "/")}`);
        }

        ws.close();
        killProcessTree(child);
        if (!finalReadable) process.exitCode = 1;
    } catch (e) {
        console.error(`\n✗ 阶段 0 探针失败：${e.message}`);
        if (conn) {
            try {
                conn.ws.close();
            } catch {
                // 连接可能已断开，忽略
            }
        }
        killProcessTree(child);
        process.exitCode = 1;
    }
}

main();
