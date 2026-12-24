/**
 * Web 版服务端入口。
 *
 * 职责（阶段 1，够用即可）：
 * 1. **插件运行时**：复用桌面版那套插件管理代码，替代 Electron 主进程
 * 2. **音源代理**：解决 CORS 与带请求头的音源
 * 3. **静态托管**：前端 bundle + 语言包
 *
 * 数据（歌单、收藏、播放历史）仍在浏览器 IndexedDB 里，服务端无状态。
 */

import fs from "fs";
import fsp from "fs/promises";
import http from "http";
import os from "os";
import path from "path";
import { URL } from "url";

import AppConfig from "@shared/app-config/main";
import PluginManager from "@shared/plugin-manager/main";
import { dataDir, ipcRenderer } from "./stubs/electron.ts";
import { handleProxyRequest } from "./proxy/index.ts";
import {
    handleRelayRequest,
    hasOnlineClient,
    isEmptyResult,
    relayPluginCall,
} from "./relay.ts";
import { readBody, sendJson } from "./http-util";
import { decidePluginFileAction } from "./seed-plugins.pure.ts";
import { LibraryStore } from "./library/store";
import { handleLibraryRequest } from "./library/routes";
import {
    getCurrentTheme,
    getThemeCss,
    getThemeIframe,
    installRemoteThemePack,
    listThemePacks,
    readThemeFile,
    seedBuiltinThemes,
    selectTheme,
    uninstallThemePack,
} from "./theme";

const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "0.0.0.0";

/**
 * 把服务端自己的端口交给插件。
 *
 * 插件里的 `process.env` 是宿主给的 `env` 对象，读不到真正的环境变量，
 * 所以这里显式挂一个变量，由 plugin.ts 转发给插件（见 plugin.ts 的 env）。
 * 网页版服务端在海外，直连酷狗这类接口会被风控挡掉，
 * 但服务端自带的转发口能拿到结果，插件拿这个端口就能改走转发口。
 */
process.env.MUSICFREE_WEB_SERVER_PORT = String(port);

/** 前端构建产物目录 */
const webRoot = path.resolve(
    process.env.MUSICFREE_WEB_ROOT || path.resolve(__dirname, "../../web-dist"),
);

/** res 目录（语言包、图标等） */
const resDir = path.resolve(
    process.env.MUSICFREE_RES_PATH || path.resolve(__dirname, "../../res"),
);

const mimeTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".eot": "application/vnd.ms-fontobject",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
};

/** 阻止路径穿越：解析后必须仍在 root 之内 */
function resolveStatic(root: string, urlPath: string): string | null {
    let decoded: string;
    try {
        decoded = decodeURIComponent(urlPath);
    } catch {
        return null;
    }
    const target = path.resolve(root, "." + path.posix.normalize(decoded));
    const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
    if (target !== root && !target.startsWith(rootWithSep)) {
        return null;
    }
    return target;
}

async function serveStatic(
    res: http.ServerResponse,
    filePath: string,
    cacheable = false,
): Promise<boolean> {
    try {
        const stat = await fsp.stat(filePath);
        if (stat.isDirectory()) {
            return serveStatic(res, path.join(filePath, "index.html"), cacheable);
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            "Content-Type": mimeTypes[ext] || "application/octet-stream",
            "Content-Length": stat.size,
            "Cache-Control": cacheable ? "public, max-age=31536000, immutable" : "no-cache",
        });
        fs.createReadStream(filePath).pipe(res);
        return true;
    } catch {
        return false;
    }
}

/*#region 插件运行时 -------------------------------*/

const fakeWindowManager = {
    mainWindow: null,
    getAllWindows: (): never[] => [],
} as any;

/** 歌单库：整个库一个文件，落在数据目录里 */
const libraryStore = new LibraryStore(
    path.join(dataDir, "library.json"),
);

/**
 * 首次启动时把插件复制过来。
 *
 * 两个来源，按顺序试：
 *
 * 1. `MUSICFREE_BUILTIN_PLUGINS` —— 部署包里自带的插件目录。
 *    Docker / PaaS 部署时插件得跟着镜像走，这是唯一的路径
 *    （桌面版的插件目录在 PaaS 机器上不存在）。
 * 2. 桌面版的插件目录 —— 本地开发时省得用户手动往服务端装插件。
 *
 * 插件目录里已经有 .js 就不动了（用户后来自己装的插件优先）。
 */
async function seedPlugins() {
    const pluginDir = path.join(dataDir, "musicfree-plugins");
    try {
        await fsp.mkdir(pluginDir, { recursive: true });
    } catch {
        return;
    }

    // 1. 部署包里自带的插件
    const builtinDir = process.env.MUSICFREE_BUILTIN_PLUGINS;
    if (builtinDir) {
        try {
            const files = (await fsp.readdir(builtinDir)).filter((it) =>
                it.endsWith(".js"),
            );
            if (files.length) {
                /**
                 * 同名文件**内容不同就更新**。
                 *
                 * 原来这里是「目录里已有 .js 就不动了」，那会让
                 * 上一版镜像留下的旧插件永远留在数据目录里 ——
                 * 新版部署上去，服务端跑的还是旧插件代码，
                 * 表现为「改了插件但线上行为没变」。
                 *
                 * 现在只覆盖**同名**文件：用户后来自己装的插件
                 * （不同文件名）不受影响。
                 */
                let updated = 0;
                for (const file of files) {
                    const src = path.join(builtinDir, file);
                    const dst = path.join(pluginDir, file);
                    try {
                        const [srcBuf, dstBuf] = await Promise.all([
                            fsp.readFile(src),
                            fsp.readFile(dst).catch(() => null),
                        ]);
                        if (
                            decidePluginFileAction(file, srcBuf, dstBuf) !==
                            "update"
                        ) {
                            continue;
                        }
                        await fsp.copyFile(src, dst);
                        updated += 1;
                    } catch {
                        // 单个文件失败不影响其它
                    }
                }
                console.log(
                    `[server] 已导入 ${files.length} 个内置插件` +
                        (updated ? `（更新 ${updated} 个）` : "") +
                        `：${builtinDir}`,
                );
                return;
            }
        } catch {
            // 目录不存在就继续找下一个来源
        }
    }

    // 目录里已经有插件了（不是部署包自带的场景）：不覆盖用户的插件
    try {
        const existing = await fsp.readdir(pluginDir);
        if (existing.some((it) => it.endsWith(".js"))) {
            return;
        }
    } catch {
        return;
    }

    // 2. 桌面版的插件目录
    const candidates = [
        process.env.MUSICFREE_DESKTOP_USERDATA,
        process.platform === "win32"
            ? path.join(process.env.APPDATA || "", "MusicFree")
            : path.join(os.homedir(), ".config", "MusicFree"),
        path.join(os.homedir(), ".config", "MusicFree"),
    ].filter(Boolean) as string[];

    for (const base of candidates) {
        const src = path.join(base, "musicfree-plugins");
        try {
            const files = await fsp.readdir(src);
            const jsFiles = files.filter((it) => it.endsWith(".js"));
            if (!jsFiles.length) {
                continue;
            }
            for (const file of jsFiles) {
                await fsp.copyFile(path.join(src, file), path.join(pluginDir, file));
            }
            console.log(`[server] 已从桌面版复制 ${jsFiles.length} 个插件：${src}`);
            return;
        } catch {
            // 试下一个候选路径
        }
    }
}

async function setupRuntime() {
    await AppConfig.setup(fakeWindowManager);
    await seedPlugins();
    await seedBuiltinThemes();
    await PluginManager.setup(fakeWindowManager);
    await PluginManager.loadAllPlugins();
    console.log(
        `[server] 插件加载完成：${PluginManager.plugins.length} 个 ->`,
        PluginManager.plugins.map((it) => it.name).join(", "),
    );
    // 歌单库
    await libraryStore.load();
    const libraryData = libraryStore.snapshot();
    console.log(
        `[server] 歌单库：${libraryData.sheets.length} 个歌单 / ${libraryData.musicStore.length} 首歌 ->`,
        libraryStore.filePath,
    );
}

/*#endregion*/

/**
 * 服务器级超时与连接上限。
 *
 * 为什么要显式设：Node 的 `requestTimeout` 默认 5 分钟，
 * `headersTimeout` 默认 60 秒 —— 对于一个跑在 Render 免费层（512MB / 0.1 CPU）
 * 上的公开服务，这两个默认值都太长：
 *
 * - 一个慢请求能占住一个连接两分钟，攒够之后新连接建立不起来，
 *   网关拿到连接失败就返回 **502**；
 * - keep-alive 默认 5 秒，但半开连接会让 socket 堆积。
 *
 * 这里的数值与代理层的超时配套：代理 15s 建连超时 + 服务端 60s 请求超时，
 * 保证代理一定先收手（返回 504），不会让服务端去超时。
 */
const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    // 同源部署时前端与代理同源，这里放开 CORS 方便本地调试
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "*");

    if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
    }

    try {
        /**
         * 运行时没就绪时，依赖插件/歌单库的接口一律返回 503。
         *
         * 这些接口在初始化完成前调用会拿到「插件数为 0」或空结果，
         * 让上层误以为「搜不到歌」——比直接报 503 难查得多。
         * 静态资源与健康检查不受影响（下面各自处理）。
         */
        if (!runtimeReady && pathname.startsWith("/api/")) {
            const isProbe =
                pathname === "/api/health" || pathname === "/api/ready";
            if (!isProbe) {
                sendNotReady(res);
                return;
            }
        }

        /* 音源代理 */
        if (pathname === "/api/proxy") {
            handleProxyRequest(req, res);
            return;
        }

        /* 插件调用中继（桌面端注册 / 领任务 / 回传结果） */
        const relayHandled = await handleRelayRequest(
            {
                libraryEmpty: () => libraryStore.isEmpty(),
            },
            req,
            res,
            pathname,
            url.searchParams,
        );
        if (relayHandled) {
            return;
        }

        /* 歌单库 */
        const handled = await handleLibraryRequest(
            { store: libraryStore, relayOnline: hasOnlineClient },
            req,
            res,
            pathname,
            url.searchParams,
        );
        if (handled) {
            return;
        }

        /* 插件列表 */
        if (pathname === "/api/plugins" && req.method === "GET") {
            sendJson(res, PluginManager.delegates);
            return;
        }

        /* 插件管理 */
        if (pathname === "/api/plugin/uninstall" && req.method === "POST") {
            const { hash } = JSON.parse((await readBody(req)) || "{}");
            await PluginManager.uninstallPlugin(hash);
            sendJson(res, { ok: true, plugins: PluginManager.delegates });
            return;
        }
        if (pathname === "/api/plugin/install-remote" && req.method === "POST") {
            const { url } = JSON.parse((await readBody(req)) || "{}");
            await PluginManager.installPluginFromRemoteUrl(url);
            sendJson(res, { ok: true, plugins: PluginManager.delegates });
            return;
        }
        if (pathname === "/api/plugin/install-local" && req.method === "POST") {
            const { url } = JSON.parse((await readBody(req)) || "{}");
            await PluginManager.installPluginFromLocalFile(url);
            sendJson(res, { ok: true, plugins: PluginManager.delegates });
            return;
        }
        if (pathname === "/api/plugin/update-all" && req.method === "POST") {
            await PluginManager.updateAllPlugins();
            sendJson(res, { ok: true, plugins: PluginManager.delegates });
            return;
        }

        /* 调用插件方法 */
        if (pathname === "/api/plugin/call" && req.method === "POST") {
            const raw = await readBody(req);
            let payload: any;
            try {
                payload = JSON.parse(raw || "{}");
            } catch {
                sendJson(res, { error: "invalid json" }, 400);
                return;
            }
            const { hash, platform, method, args } = payload ?? {};
            if (!method) {
                sendJson(res, { error: "missing method" }, 400);
                return;
            }
            try {
                /**
                 * 走 ipcRenderer.invoke 而不是直接调 PluginManager：
                 * 桌面版的渲染进程也是这么调的，中间是 ipcMain 的 handler 表。
                 * 有些插件（如「把你的歌单带走」）会在加载时劫持那个 handler，
                 * 在取源失败时接管并跨平台兜底换源 —— 绕过 handler 表，
                 * 这条兜底链就断了（表现为「某些歌永远播不出来」）。
                 */
                const result = await ipcRenderer.invoke(
                    "@shared/plugin-manager/call-plugin-method",
                    {
                        hash,
                        platform,
                        method,
                        args: args ?? [],
                    },
                );
                /**
                 * 服务端在海外，网易云 / 酷狗这些平台会直接风控掉
                 * （网易云返回 code=-462，酷狗返回空）。
                 * 本地跑不出结果时，交给用户自己的桌面端再试一次 ——
                 * 桌面端在国内，插件全都正常。
                 */
                if (isEmptyResult(result) && hasOnlineClient()) {
                    console.log(
                        `[server] 本地没有结果（${platform}/${method}），走桌面端中继`,
                    );
                    const relayed = await relayPluginCall(
                        hash,
                        platform,
                        method,
                        args ?? [],
                    );
                    if (relayed !== null && !isEmptyResult(relayed)) {
                        sendJson(res, { result: relayed });
                        return;
                    }
                }
                sendJson(res, { result: result ?? null });
            } catch (e: any) {
                console.error("[server] 调用插件方法失败:", e);
                /* 本地报错（比如网易云的 -462）→ 同样交给桌面端 */
                if (hasOnlineClient()) {
                    const relayed = await relayPluginCall(
                        hash,
                        platform,
                        method,
                        args ?? [],
                    );
                    if (relayed !== null && !isEmptyResult(relayed)) {
                        sendJson(res, { result: relayed });
                        return;
                    }
                }
                sendJson(res, { error: String(e?.message || e) }, 500);
            }
            return;
        }

        /* 主题包 */
        if (pathname === "/api/theme/list" && req.method === "GET") {
            sendJson(res, await listThemePacks());
            return;
        }
        if (pathname === "/api/theme/current" && req.method === "GET") {
            sendJson(res, await getCurrentTheme());
            return;
        }
        if (pathname === "/api/theme/select" && req.method === "POST") {
            const { hash } = JSON.parse((await readBody(req)) || "{}");
            sendJson(res, await selectTheme(hash ?? null));
            return;
        }
        if (pathname === "/api/theme/css" && req.method === "GET") {
            const hash = url.searchParams.get("hash") ?? "";
            const css = await getThemeCss(hash);
            if (css === null) {
                sendJson(res, { error: "theme not found" }, 404);
                return;
            }
            res.writeHead(200, {
                "Content-Type": "text/css; charset=utf-8",
                "Cache-Control": "no-cache",
            });
            res.end(css);
            return;
        }
        if (pathname === "/api/theme/iframe" && req.method === "GET") {
            const hash = url.searchParams.get("hash") ?? "";
            const name = url.searchParams.get("name") ?? "";
            const html = await getThemeIframe(hash, name);
            if (html === null) {
                sendJson(res, { error: "theme file not found" }, 404);
                return;
            }
            res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-cache",
            });
            res.end(html);
            return;
        }
        if (pathname === "/api/theme/file" && req.method === "GET") {
            const hash = url.searchParams.get("hash") ?? "";
            const name = url.searchParams.get("name") ?? "";
            const file = await readThemeFile(hash, name);
            if (!file) {
                sendJson(res, { error: "theme file not found" }, 404);
                return;
            }
            res.writeHead(200, {
                "Content-Type":
                    mimeTypes[file.ext] || "application/octet-stream",
                "Content-Length": file.content.length,
                "Cache-Control": "no-cache",
            });
            res.end(file.content);
            return;
        }
        if (pathname === "/api/theme/install-remote" && req.method === "POST") {
            const { url: themeUrl } = JSON.parse((await readBody(req)) || "{}");
            if (!themeUrl) {
                sendJson(res, { error: "missing url" }, 400);
                return;
            }
            try {
                sendJson(res, await installRemoteThemePack(themeUrl));
            } catch (e: any) {
                sendJson(res, { error: String(e?.message || e) }, 500);
            }
            return;
        }
        if (pathname === "/api/theme/uninstall" && req.method === "POST") {
            const { hash } = JSON.parse((await readBody(req)) || "{}");
            sendJson(res, { ok: await uninstallThemePack(hash ?? "") });
            return;
        }

        /* 配置 */
        if (pathname === "/api/config" && req.method === "GET") {
            sendJson(res, AppConfig.getAllConfig());
            return;
        }
        if (pathname === "/api/config" && req.method === "POST") {
            const raw = await readBody(req);
            try {
                const patch = JSON.parse(raw || "{}");
                AppConfig.setConfig(patch);
                sendJson(res, { ok: true, config: AppConfig.getAllConfig() });
            } catch (e: any) {
                sendJson(res, { error: String(e?.message || e) }, 400);
            }
            return;
        }
        if (pathname === "/api/config/reset" && req.method === "POST") {
            AppConfig.reset();
            sendJson(res, { ok: true, config: AppConfig.getAllConfig() });
            return;
        }

        /* 语言包 */
        if (pathname === "/api/i18n/langs" && req.method === "GET") {
            const langDir = path.resolve(resDir, "lang");
            let langs: string[] = [];
            try {
                const files = await fsp.readdir(langDir);
                langs = files
                    .filter((it) => it.endsWith(".json"))
                    .map((it) => it.slice(0, -5));
            } catch {
                langs = [];
            }
            sendJson(res, { langs });
            return;
        }

        /* 全局上下文：桌面版由主进程同步给渲染进程，Web 版走 HTTP */
        if (pathname === "/api/global-context" && req.method === "GET") {
            sendJson(res, {
                appVersion: process.env.MUSICFREE_APP_VERSION || __APP_VERSION__,
                platform: "web",
                workersPath: {},
                appPath: {},
            });
            return;
        }

        if (pathname.startsWith("/lang/") && req.method === "GET") {
            const code = path.basename(pathname);
            const file = path.resolve(resDir, "lang", code);
            const langDir = path.resolve(resDir, "lang") + path.sep;
            if (!file.startsWith(langDir)) {
                res.writeHead(403);
                res.end("Forbidden");
                return;
            }
            const served = await serveStatic(res, file);
            if (!served) {
                res.writeHead(404);
                res.end("Not Found");
            }
            return;
        }

        /* 临时诊断端点（排查完即删） */
        if (pathname === "/api/diag") {
            const axios = (await import("axios")).default;
            const probe: any = {};
            try {
                const r = await axios.get("https://songsearch.kugou.com/song_search_v2", {
                    params: { keyword: "晴天", page: 1, pagesize: 5 },
                    timeout: 15000,
                });
                probe.kugouStatus = r.status;
                probe.kugouLists = r.data?.data?.lists?.length;
                probe.kugouKeys = Object.keys(r.data || {}).join(",");
            } catch (e: any) {
                probe.kugouErr = String(e?.message || e);
                probe.kugouResp = String(e?.response?.data || "").slice(0, 120);
                probe.kugouCode = e?.response?.status;
            }
            // 逐组加参数，找出触发失败的那一组
            const kugouFull = {
                keyword: "晴天", page: 1, pagesize: 30, platform: "WebFilter",
                userid: 0, clientver: 2000, iscorrection: 1, privilege_filter: 0,
                area_code: 1, filter: 10,
            };
            try {
                const rf = await axios.get("https://songsearch.kugou.com/song_search_v2", {
                    params: kugouFull, timeout: 15000,
                });
                probe.kugouFullStatus = rf.status;
                probe.kugouFullLists = rf.data?.data?.lists?.length;
                probe.kugouFullErrCode = rf.data?.error_code;
                probe.kugouFullErrMsg = rf.data?.error_msg;
                probe.kugouFullRaw = JSON.stringify(rf.data || {}).slice(0, 300);
                probe.kugouFullStatusField = rf.data?.status;
            } catch (e: any) {
                probe.kugouFullErr = String(e?.message || e);
                probe.kugouFullCode = e?.response?.status;
                probe.kugouFullResp = String(e?.response?.data || "").slice(0, 150);
            }
            try {
                const ru = await axios.get("https://songsearch.kugou.com/song_search_v2", {
                    params: kugouFull,
                    headers: {
                        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
                        "referer": "https://www.kugou.com/",
                    },
                    timeout: 15000,
                });
                probe.kugouUaStatus = ru.status;
                probe.kugouUaLists = ru.data?.data?.lists?.length;
                probe.kugouUaErrCode = ru.data?.error_code;
                probe.kugouUaErrMsg = ru.data?.error_msg;
            } catch (e: any) {
                probe.kugouUaErr = String(e?.message || e);
            }
            const variants: Record<string, Record<string, string>> = {
                curlLike: { "user-agent": "curl/8.0.1", accept: "*/*" },
                noAcceptEncoding: { "accept-encoding": "identity" },
                slashAccept: { accept: "*/*" },
                chromeNoBr: {
                    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
                    accept: "*/*",
                    "accept-encoding": "identity",
                },
            };
            probe.variants = {};
            for (const [name, headers] of Object.entries(variants)) {
                try {
                    const rv = await axios.get("https://songsearch.kugou.com/song_search_v2", {
                        params: kugouFull, headers, timeout: 15000,
                    });
                    probe.variants[name] = {
                        lists: rv.data?.data?.lists?.length,
                        errCode: rv.data?.error_code,
                        size: JSON.stringify(rv.data || {}).length,
                    };
                } catch (e: any) {
                    probe.variants[name] = { err: String(e?.message || e) };
                }
            }
            probe.envProxy = {
                HTTP_PROXY: process.env.HTTP_PROXY ? "SET" : null,
                HTTPS_PROXY: process.env.HTTPS_PROXY ? "SET" : null,
                http_proxy: process.env.http_proxy ? "SET" : null,
                https_proxy: process.env.https_proxy ? "SET" : null,
                NO_PROXY: process.env.NO_PROXY ? "SET" : null,
            };
            // 用与 /api/proxy 完全相同的 https.request 方式直连
            const httpsMod = await import("node:https");
            const { URL } = await import("node:url");
            const target = new URL("https://songsearch.kugou.com/song_search_v2?" + new URLSearchParams(kugouFull as any).toString());
            probe.inboundHeaderKeys = Object.keys(req.headers);
            probe.inboundClientIpHeaders = {
                "cf-connecting-ip": req.headers["cf-connecting-ip"] || null,
                "x-forwarded-for": req.headers["x-forwarded-for"] || null,
                "x-real-ip": req.headers["x-real-ip"] || null,
            };
            try {
                const fwd: Record<string, string> = {};
                for (const k of ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "cf-ipcountry", "user-agent", "accept"]) {
                    const v = req.headers[k];
                    if (typeof v === "string") fwd[k] = v;
                }
                const loopUrl2 = `http://127.0.0.1:${port}/api/proxy?url=${encodeURIComponent(target.toString())}`;
                const rl2 = await axios.get(loopUrl2, { headers: fwd, timeout: 15000 });
                probe.loopbackWithClientHeaders = {
                    lists: rl2.data?.data?.lists?.length,
                    size: JSON.stringify(rl2.data || {}).length,
                };
            } catch (e: any) {
                probe.loopbackWithClientHeaders = { err: String(e?.message || e) };
            }
            probe.raw = await new Promise<any>((resolve) => {
                const req = httpsMod.request(target, {
                    method: "GET",
                    headers: { host: target.host, accept: "*/*", "user-agent": "curl/8.0.1" },
                    servername: target.hostname,
                    timeout: 15000,
                }, (resp) => {
                    let body = "";
                    resp.on("data", (c) => (body += c));
                    resp.on("end", () => {
                        try {
                            const j = JSON.parse(body);
                            resolve({ status: resp.statusCode, lists: j?.data?.lists?.length, size: body.length, errCode: j?.error_code });
                        } catch {
                            resolve({ status: resp.statusCode, size: body.length, head: body.slice(0, 100) }); 
                        }
                    });
                });
                req.on("error", (e) => resolve({ err: e.message }));
                req.on("timeout", () => {
                    req.destroy(); resolve({ err: "timeout" }); 
                });
                req.end();
            });
            // 走本服务自己的 /api/proxy（与插件兜底完全同一条路径）
            try {
                const loopUrl = `http://127.0.0.1:${port}/api/proxy?url=${encodeURIComponent(target.toString())}`;
                const rl = await axios.get(loopUrl, { timeout: 15000 });
                probe.loopback = {
                    status: rl.status,
                    lists: rl.data?.data?.lists?.length,
                    size: JSON.stringify(rl.data || {}).length,
                    head: typeof rl.data === "string" ? rl.data.slice(0, 100) : null,
                };
            } catch (e: any) {
                probe.loopback = { err: String(e?.message || e), code: e?.response?.status };
            }
            try {
                const r2 = await axios.get("https://c.y.qq.com/soso/fcgi-bin/client_search_cp", {
                    params: { p: 1, n: 3, w: "晴天", format: "json" },
                    timeout: 15000,
                });
                probe.qqStatus = r2.status;
                probe.qqList = r2.data?.data?.song?.list?.length;
            } catch (e: any) {
                probe.qqErr = String(e?.message || e);
                probe.qqResp = String(e?.response?.data || "").slice(0, 120);
                probe.qqCode = e?.response?.status;
            }
            sendJson(res, probe);
            return;
        }

        /* 健康检查 */
        if (pathname === "/api/health") {
            // 没就绪时返回 503，而不是伪装成健康 ——
            // 让平台的健康检查能看出「还在启动」，别把流量打进来。
            if (!runtimeReady) {
                sendJson(
                    res,
                    {
                        ok: false,
                        ready: false,
                        error: runtimeError ?? "starting",
                        version:
                            process.env.MUSICFREE_APP_VERSION || __APP_VERSION__,
                    },
                    503,
                );
                return;
            }
            sendJson(res, {
                ok: true,
                ready: true,
                plugins: PluginManager.plugins.length,
                version: process.env.MUSICFREE_APP_VERSION || __APP_VERSION__,
            });
            return;
        }

        /* 就绪探针：给外部保活与平台用 */
        if (pathname === "/api/ready") {
            if (!runtimeReady) {
                sendJson(res, { ready: false }, 503);
                return;
            }
            sendJson(res, { ready: true });
            return;
        }

        /* 静态资源 */
        if (req.method === "GET") {
            const target = resolveStatic(webRoot, pathname);
            if (target) {
                const cacheable = pathname.startsWith("/static/");
                const served = await serveStatic(res, target, cacheable);
                if (served) {
                    return;
                }
            }
            // SPA 回退：找不到的路径交给 index.html
            const index = path.resolve(webRoot, "index.html");
            const served = await serveStatic(res, index);
            if (!served) {
                res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
                res.end(
                    "Web 产物不存在，请先执行 npm run build:web\n" +
                        `期望目录：${webRoot}`,
                );
            }
            return;
        }

        res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Method Not Allowed");
    } catch (e: any) {
        console.error("[server] 处理请求出错:", e);
        if (!res.headersSent) {
            sendJson(res, { error: String(e?.message || e) }, 500);
        } else {
            res.end();
        }
    }
});

/**
 * 服务器级超时与连接上限。
 *
 * 为什么要显式设：Node 的 `requestTimeout` 默认 5 分钟，
 * `headersTimeout` 默认 60 秒 —— 对于一个跑在 Render 免费层（512MB / 0.1 CPU）
 * 上的公开服务，这两个默认值都太长：
 *
 * - 一个慢请求能占住一个连接两分钟，攒够之后新连接建立不起来，
 *   网关拿到连接失败就返回 **502**；
 * - keep-alive 默认 5 秒，但半开连接会让 socket 堆积。
 *
 * 这里的数值与代理层的超时配套：代理 15s 建连超时 + 服务端 60s 请求超时，
 * 保证代理一定先收手（返回 504），不会让服务端去超时。
 */
server.requestTimeout = 60000;
server.headersTimeout = 65000;
server.keepAliveTimeout = 10000;
server.maxConnections = 512;

/**
 * 运行时是否就绪。
 *
 * 为什么要单独一个状态：端口先监听、初始化后置位。
 * 原来是「初始化完成才 listen」—— 插件加载、歌单库读取都在 listen 之前，
 * 这段时间端口根本没开，进来的请求直接**连接被拒**，
 * 网关拿不到连接就返回 **502**。
 *
 * 现在改成：
 * - 端口立刻监听
 * - 初始化没完成时，`/api/health` 返回 503，`/api/ready` 返回 503
 * - 其余接口也返回 503（带明确说明），而不是让请求干等
 *
 * 这样冷启动期用户看到的是「服务正在启动，请稍候重试」，
 * 而不是含义不明的 502。
 */
let runtimeReady = false;

/** 初始化失败的错误信息（给 /api/health 带上，方便排查） */
let runtimeError: string | null = null;

/** 统一的服务未就绪响应 */
function sendNotReady(res: http.ServerResponse, detail?: string) {
    sendJson(
        res,
        {
            error: "service starting",
            detail:
                detail ??
                (runtimeError
                    ? `初始化失败：${runtimeError}`
                    : "服务正在启动，请稍候重试"),
            ready: false,
        },
        503,
    );
}

setupRuntime()
    .then(() => {
        runtimeReady = true;
        console.log("[server] 运行时初始化完成，服务已就绪");
    })
    .catch((e) => {
        runtimeError = e instanceof Error ? e.message : String(e);
        console.error("[server] 初始化失败:", e);
        // 初始化失败时进程必须退出，让平台重启它 ——
        // 挂着一个「半死」的实例只会一直返回 503，比直接挂掉更难排查。
        process.exit(1);
    });

// 端口先开，初始化在后台跑 —— 见上面 runtimeReady 的说明
server.listen(port, host, () => {
    console.log(`[server] ElegantMusicWeb 已启动: http://${host}:${port}`);
    console.log(`[server] 前端目录: ${webRoot}`);
    if (!process.env.MUSICFREE_PROXY_ALLOWLIST) {
        console.warn(
            "[server] 警告：未设置 MUSICFREE_PROXY_ALLOWLIST，音源代理对任意地址开放（仅建议自用）",
        );
    }
});
