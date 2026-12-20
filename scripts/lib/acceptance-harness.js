/**
 * audio-dsp 真机验收的共享夹具（由 node 直接执行，CommonJS）。
 *
 * 把 tmp/ 里那几套一次性脚本的公共部分固化下来，做到「换台机器也能跑」：
 *   - 自动从 release/portable 硬链接镜像出隔离实例（不污染入库产物）
 *   - 自生成两首内容不同、时长 14s（> CROSSFADE_MIN_DURATION=8）的 PCM WAV，
 *     不再依赖本机绝对路径的音乐素材
 *   - CDP 连接 / 应用启停 / 配置读写 / 页面表达式 / 播放流程 helpers
 *
 * 约定对齐 scripts/verify-stage0-probe.js：
 *   MUSICFREE_APP_PATH   源应用路径（默认 release/portable/MusicFree.exe）
 *   MUSICFREE_DEBUG_PORT 调试端口（默认 9230）
 *   --app <path>         直接用一个已存在的隔离实例（跳过自动镜像）
 *   --audio-dir <path>   用调用方自备的两首测试音频（跳过自动生成）
 *   --out <path>         报告输出路径
 *
 * 注意：两个验收脚本都会改隔离实例的 config.json 与 IDB，
 * 因此绝不能把 --app 指向真实便携版 release/portable/MusicFree.exe。
 */
/* eslint-disable @typescript-eslint/no-require-imports */

const { spawn, execSync } = require("node:child_process");
const http = require("node:http");
const path = require("node:path");
const fs = require("node:fs");

const repoRoot = path.resolve(__dirname, "..", "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv = process.argv.slice(2)) {
    const get = (flag) => {
        const i = argv.indexOf(flag);
        return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
    };
    return {
        app: get("--app"),
        audioDir: get("--audio-dir"),
        out: get("--out"),
        sourceApp: get("--source-app"),
        port: Number(process.env.MUSICFREE_DEBUG_PORT || 9230),
    };
}

/* ---------------- 自生成测试音源 ---------------- */

/** 标准 PCM WAV（单声道 / 16bit / 8kHz），无需任何外部素材 */
function writeWav(file, freq, seconds, sampleRate = 8000) {
    const n = Math.floor(seconds * sampleRate);
    const dataSize = n * 2;
    const buf = Buffer.alloc(44 + dataSize);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write("WAVE", 8, "ascii");
    buf.write("fmt ", 12, "ascii");
    buf.writeUInt32LE(16, 16); // fmt chunk 长度
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
    buf.writeUInt16LE(2, 32); // block align
    buf.writeUInt16LE(16, 34); // bits per sample
    buf.write("data", 36, "ascii");
    buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < n; i++) {
        const v = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.25;
        buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
    }
    fs.writeFileSync(file, buf);
}

/** 两首频率不同（440 / 660 Hz）、时长 14s 的音频，构成可辨别的一对 */
function generateTestAudio(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const a = path.join(dir, "track-a.wav");
    const b = path.join(dir, "track-b.wav");
    writeWav(a, 440, 14);
    writeWav(b, 660, 14);
    return { a, b, seconds: 14 };
}

/* ---------------- 隔离实例 ---------------- */

function mirrorDir(src, dst, rootToSkipPortable) {
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        for (const name of fs.readdirSync(src)) {
            if (rootToSkipPortable && src === rootToSkipPortable && name === "portable") {
                continue; // 源里的 portable/userData 不能带进隔离实例
            }
            mirrorDir(path.join(src, name), path.join(dst, name), rootToSkipPortable);
        }
        return;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (!fs.existsSync(dst)) {
        fs.linkSync(src, dst); // 同盘硬链接：1588 个文件几乎零成本
    }
}

function createIsolatedApp(sourceDir, targetDir) {
    // 已存在也要重新同步：隔离目录里留着上一轮的旧 bundle，
    // 不刷新就会「验收跑的是旧代码」——症状是新增的诊断桥接口缺失，
    // 看起来像功能没实现，其实是脚手架的陈旧副本。
    const fresh = !fs.existsSync(path.join(targetDir, "MusicFree.exe"));
    if (!fresh) {
        // 先删掉再重建，保证与源目录完全一致
        fs.rmSync(targetDir, { recursive: true, force: true });
    }
    fs.mkdirSync(targetDir, { recursive: true });
    mirrorDir(sourceDir, targetDir, sourceDir);
    // 空 portable 目录让副本进入便携模式，userData 落在副本内部，完全隔离
    fs.mkdirSync(path.join(targetDir, "portable"), { recursive: true });
    return true;
}

/**
 * 准备一套可运行环境。返回的路径全部为绝对路径。
 * 自动生成音频时每次覆盖写（内容恒定），不入库（tmp/ 已 gitignore）。
 */
function prepareEnvironment(args, workName, options = {}) {
    const workDir = path.join(repoRoot, "tmp", `verify-${workName}`);
    let appDir;
    let exe;

    if (args.app) {
        exe = path.resolve(repoRoot, args.app);
        appDir = path.dirname(exe);
    } else {
        const sourceExe = path.resolve(
            repoRoot,
            args.sourceApp ||
                process.env.MUSICFREE_APP_PATH ||
                "release/portable/MusicFree.exe",
        );
        if (!fs.existsSync(sourceExe)) {
            throw new Error(
                `找不到源应用：${sourceExe}（先跑 npm run package && npm run deploy:portable）`,
            );
        }
        appDir = path.join(workDir, "app");
        createIsolatedApp(path.dirname(sourceExe), appDir);
        exe = path.join(appDir, path.basename(sourceExe));
    }
    if (!fs.existsSync(exe)) throw new Error(`找不到应用 exe：${exe}`);

    const userDataDir = path.join(appDir, "portable", "userData");
    fs.mkdirSync(userDataDir, { recursive: true });
    const configPath = path.join(userDataDir, "config.json");
    if (!fs.existsSync(configPath)) {
        // 必须带 $schema-version：主进程 migrateOldVersionConfig() 把
        // 没有该字段的配置判定为「旧格式」并整份重建（按旧嵌套结构取值），
        // 我们写入的扁平键（audioDsp.enabled / network.proxy.* 等）会被丢弃，
        // 表现为「第一轮验收开关根本没打开」。详见 PITFALLS B20。
        fs.writeFileSync(configPath, '{\n    "$schema-version": 1\n}\n', "utf8");
    }

    let audioDir = null;
    let generated = false;
    if (!options.skipAudio) {
        if (args.audioDir) {
            audioDir = path.resolve(repoRoot, args.audioDir);
            if (!fs.existsSync(audioDir)) {
                throw new Error(`找不到测试音频目录：${audioDir}`);
            }
        } else {
            audioDir = path.join(workDir, "audio");
            generateTestAudio(audioDir);
            generated = true;
        }
    }

    return {
        repoRoot,
        workDir,
        appDir,
        exe,
        userDataDir,
        configPath,
        audioDir,
        generated,
        port: args.port,
    };
}

/* ---------------- CDP / 进程 ---------------- */

function targets(port) {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/json/list`, (res) => {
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

function killTree(child) {
    if (!child) return;
    try {
        execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: "ignore" });
    } catch {}
}

async function waitPortFree(port) {
    for (let i = 0; i < 40; i++) {
        try {
            const list = await targets(port);
            if (list.length === 0) return;
        } catch {
            return; 
        }
        await sleep(500);
    }
    throw new Error("调试端口仍被占用，上一实例未完全退出");
}

async function ensureApp(exe, port) {
    try {
        const list = await targets(port);
        if (list.some((t) => t.type === "page" && t.url.includes("main_window"))) {
            return null;
        }
    } catch {}
    const env = { ...process.env, MUSICFREE_DEBUG_PORT: String(port) };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.NODE_OPTIONS;
    delete env.HTTPS_PROXY;
    delete env.HTTP_PROXY;
    delete env.https_proxy;
    delete env.http_proxy;
    const child = spawn(exe, [], {
        cwd: path.dirname(exe),
        env,
        stdio: "ignore",
    });
    for (let i = 0; i < 50; i++) {
        await sleep(1000);
        try {
            const list = await targets(port);
            if (list.some((t) => t.type === "page" && t.url.includes("main_window"))) {
                // 看到之后等 1.5s 复查仍在：启动期窗口会重建，
                // 否则 connect() 紧接着就会扑空。
                await sleep(1500);
                const again = await targets(port);
                if (again.some((t) => t.type === "page" && t.url.includes("main_window"))) {
                    return child;
                }
            }
        } catch {}
    }
    killTree(child);
    throw new Error("应用启动超时");
}

async function connect(port) {
    // 启动期主窗口 page target 会短暂消失/重建，立即查一次会偶发
    // 「没找到主窗口」（与 PITFALLS B9 同类）。持续等到它稳定出现。
    let page = null;
    for (let i = 0; i < 40; i++) {
        try {
            const list = await targets(port);
            page = list.find(
                (t) =>
                    t.type === "page" &&
                    t.url.includes("main_window") &&
                    // 可视化窗口的 entry 名是 visualization_window；
                    // 不能用泛化的 "visualization" 排除 —— 隔离实例目录名若含这个词
                    // 会把主窗口一起误杀（PITFALLS B16）。
                    !t.url.includes("visualization_window"),
            );
            if (page) break;
        } catch {}
        await sleep(500);
    }
    if (!page) {
        throw new Error("没找到主窗口（等待 20s 后仍无主窗口 page target）");
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    let id = 0;
    const pending = new Map();
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const msgId = ++id;
            const timer = setTimeout(() => {
                if (pending.has(msgId)) {
                    pending.delete(msgId);
                    reject(new Error(`CDP 命令超时: ${method}`));
                }
            }, 40000);
            pending.set(msgId, {
                resolve: (v) => {
                    clearTimeout(timer); resolve(v); 
                },
                reject: (e) => {
                    clearTimeout(timer); reject(e); 
                },
            });
            ws.send(JSON.stringify({ id: msgId, method, params }));
        });
    ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
            else p.resolve(msg.result);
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
        if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
        return r.result.value;
    };
    return { ws, send, evaluate };
}

function writeConfig(configPath, mutator) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    mutator(raw);
    // 兜底：任何调用方从 {} 起手也要声明新格式，否则应用启动时会把
    // 这份配置当旧版迁移、丢掉扁平键（PITFALLS B20）。
    if (raw["$schema-version"] === undefined) {
        raw["$schema-version"] = 1;
    }
    fs.writeFileSync(configPath, JSON.stringify(raw, undefined, 4), "utf8");
}

/* ---------------- 页面内表达式 ---------------- */

function makeSeed(audioDir) {
    return `(async () => {
    const dir = ${JSON.stringify(audioDir)};
    const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('userPerferenceDB');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
        const tx = db.transaction('perference', 'readwrite');
        const store = tx.objectStore('perference');
        store.put({ key: 'localWatchDir', value: [dir] });
        store.put({ key: 'localWatchDirChecked', value: [dir] });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
    });
    db.close();
    return true;
})()`;
}

const EXP = {
    COUNT_LOCAL: `(async () => {
    const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open('musicSheetDB');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
    });
    const count = await new Promise((resolve, reject) => {
        const c = db.transaction('localMusicStore', 'readonly').objectStore('localMusicStore').count();
        c.onsuccess = () => resolve(c.result);
        c.onerror = () => reject(c.error);
    });
    db.close();
    return count;
})()`,

    SAMPLE: `(() => {
    const audios = Array.from(document.querySelectorAll('audio'));
    const primary = window.ad || null;
    const secondary = audios.find(a => a !== primary && !!a.currentSrc) || null;
    const toInfo = (a) => a ? ({
        volume: a.volume, paused: a.paused, ended: a.ended, currentTime: a.currentTime,
        duration: Number.isFinite(a.duration) ? a.duration : null,
        hasSrc: !!a.currentSrc, currentSrc: a.currentSrc,
    }) : null;
    return {
        audioCount: audios.length,
        audioWithSrc: audios.filter(a => !!a.currentSrc).length,
        primary: toInfo(primary),
        secondary: secondary ? {
            volume: secondary.volume,
            currentSrc: secondary.currentSrc,
            paused: secondary.paused,
            readyState: secondary.readyState,
        } : null,
    };
})()`,

    ENTER_AND_PLAY: `(() => {
    const link = Array.from(document.querySelectorAll('*')).find(
        e => e.children.length === 0 && e.textContent.trim() === '本地音乐'
    );
    if (link) link.click();
    return !!link;
})()`,

    DOUBLE_CLICK_FIRST: `(() => {
    const rows = Array.from(document.querySelectorAll('tbody tr, [role="row"]'));
    const row = rows.find(r => r.innerText.includes('本地')) || rows[0];
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
    return true;
})()`,

    READ_CFG: `(async () => {
    const c = await window['@shared/app-config'].syncConfig();
    const vol = {};
    for (const k of Object.keys(c)) if (/volume/i.test(k)) vol[k] = c[k];
    return {
        viz: c['visualization.enabled'],
        audioDsp: c['audioDsp.enabled'],
        vol,
        // 音量偏好实际存 localStorage（PITFALLS B14），不在 AppConfig
        prefVolume: localStorage.getItem('volume'),
    };
})()`,

    /** reload 前注入：捕获 MediaSession 注册的 action handler（PITFALLS B15） */
    MEDIA_HOOK: `(() => {
    window.__mediaHandlers = {};
    window.__mediaHookError = null;
    try {
        const proto = (typeof MediaSession !== 'undefined' && MediaSession.prototype)
            ? MediaSession.prototype
            : (navigator.mediaSession ? Object.getPrototypeOf(navigator.mediaSession) : null);
        if (!proto) { window.__mediaHookError = 'no MediaSession prototype'; return; }
        const orig = proto.setActionHandler;
        proto.setActionHandler = function (action, handler) {
            try {
                if (typeof handler === 'function') window.__mediaHandlers[action] = handler;
            } catch (e) {}
            return orig.call(this, action, handler);
        };
    } catch (e) { window.__mediaHookError = String(e); }
})()`,

    MEDIA_KEYS: `(() => ({
    keys: Object.keys(window.__mediaHandlers || {}),
    err: window.__mediaHookError || null,
}))()`,

    PLAYER_STATE: `(() => window.ad ? ({
    paused: window.ad.paused,
    currentTime: window.ad.currentTime,
    currentSrc: window.ad.currentSrc,
}) : null)()`,
};

/* ---------------- 流程 helpers ---------------- */

async function waitReady(evaluate) {
    for (let i = 0; i < 60; i++) {
        try {
            if (await evaluate("document.readyState === 'complete'")) return true;
        } catch {}
        await sleep(300);
    }
    return false;
}

async function waitPlaying(evaluate, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const s = await evaluate(EXP.SAMPLE);
            if (s.primary && s.primary.hasSrc && !s.primary.paused && s.primary.currentTime > 0) {
                return true;
            }
        } catch {}
        await sleep(400);
    }
    return false;
}

/**
 * 播种本地音乐目录 →（可选）注入 media hook → reload → 等扫描完成。
 * 这一次 reload 同时让扫描器读到新目录、让 hook 在应用脚本之前生效。
 */
async function seedAndReload({ send, evaluate, audioDir, injectMediaHook = false }) {
    await evaluate(makeSeed(audioDir));
    if (injectMediaHook) {
        await send("Page.enable");
        await send("Page.addScriptToEvaluateOnNewDocument", { source: EXP.MEDIA_HOOK });
    }
    try {
        await evaluate("location.reload()"); 
    } catch {}
    await sleep(3500);
    await waitReady(evaluate);
    let scanned = 0;
    for (let i = 0; i < 60; i++) {
        try {
            scanned = await evaluate(EXP.COUNT_LOCAL);
            if (scanned >= 2) break;
        } catch {}
        await sleep(500);
    }
    return scanned;
}

/**
 * 进本地音乐页双击第一首。
 *
 * 保留原有的 1500ms 稳定期（它让列表数据与播放器音量都初始化完，
 * 提前双击会读到不稳定的 volume 基准）。但高负载下 1500ms 可能不够、
 * 表格行还没挂载，DOUBLE_CLICK_FIRST 会静默返回 false；旧代码丢弃该返回值，
 * 随后 waitPlaying 必然 20s 超时 —— 表现为「本地音乐能正常播放」假阴性，
 * 并连带整段采样落在切歌前、观测不到预加载/交叉（三个共用脚本都会中招）。
 * 因此在稳定期后补一个「点到行为止」的轮询兜底：正常路径第一次即成功、
 * 时序不变；仅打空时才继续等，不产生副作用。
 */
async function playFirst(evaluate) {
    await evaluate(EXP.ENTER_AND_PLAY);
    await sleep(1500);
    let clicked = await evaluate(EXP.DOUBLE_CLICK_FIRST);
    if (!clicked) {
        const deadline = Date.now() + 15000;
        while (!clicked && Date.now() < deadline) {
            await sleep(300);
            try {
                clicked = await evaluate(EXP.DOUBLE_CLICK_FIRST);
            } catch {}
        }
    }
    if (!clicked) return false;
    return waitPlaying(evaluate);
}

/* ---------------- 报告 ---------------- */

/**
 * 改隔离实例 resources/app/package.json 的 version（Electron app.getVersion() 读它）。
 * 隔离实例是硬链接镜像（PITFALLS B12）：必须**先删再写**，否则写穿 inode，
 * 把入库的 release/portable/resources/app/package.json 一起改坏。
 */
function setInstanceVersion(pkgPath, version) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const before = pkg.version;
    const nlink = fs.statSync(pkgPath).nlink;
    pkg.version = version;
    // 与入库文件一致的格式：2 空格缩进 + 末尾换行
    const content = JSON.stringify(pkg, undefined, 2) + "\n";
    fs.rmSync(pkgPath); // 断开硬链接
    fs.writeFileSync(pkgPath, content, "utf8");
    return { before, wasHardlink: nlink > 1 };
}

/** 报告里的路径统一写成相对仓库根、正斜杠，避免把本机绝对路径写进产物 */
function pathRelative(p) {
    return path.relative(repoRoot, p).replace(/\\/g, "/");
}

function makeReporter(defaultOut) {
    const results = [];
    const assert = (name, ok, detail) => {
        results.push({ name, ok: !!ok, detail });
        console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
    };
    const finalize = (outFile, extra = {}) => {
        const out = path.resolve(repoRoot, outFile || defaultOut);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(
            out,
            JSON.stringify({ checks: results, ...extra }, null, 2),
            "utf8",
        );
        const passed = results.filter((r) => r.ok).length;
        console.log(
            `\n=== ${passed}/${results.length} 项通过，结果写入 ${path.relative(repoRoot, out)} ===`,
        );
        if (passed !== results.length) process.exitCode = 1;
        return passed === results.length;
    };
    return { results, assert, finalize };
}

module.exports = {
    repoRoot,
    sleep,
    parseArgs,
    prepareEnvironment,
    generateTestAudio,
    targets,
    killTree,
    waitPortFree,
    ensureApp,
    connect,
    writeConfig,
    makeSeed,
    EXP,
    waitReady,
    waitPlaying,
    seedAndReload,
    playFirst,
    setInstanceVersion,
    pathRelative,
    makeReporter,
};
