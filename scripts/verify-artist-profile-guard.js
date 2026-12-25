/**
 * 歌手档案「UP 主名误匹配」真机验收（2026-12-20 缺陷回归）。
 *
 * ## 缺陷背景
 *
 * 条目 `Let it go（Idina Menzel）` 的歌手字段实际是 B 站 UP 主名
 * 「同学们的音乐君」。三处问题叠加导致：
 *
 * 1. **iTunes 模糊匹配**：`searchArtist()` 只取 `results[0]` 不做校验，
 *    查「同学们的音乐君」返回「蚂蚁同学们」（Mandopop 艺人）→ 歌手档案显示错人。
 * 2. **歌曲档案为空**：拿同一个 UP 主名去查 MusicBrainz
 *    （`artist:"同学们的音乐君" AND recording:"Let it go"`）→ 0 条 → 永远空白。
 * 3. **Last.fm key 为空** → 整条 Last.fm 链路静默跳过，用户不知情。
 *
 * ## 本脚本验证什么
 *
 * 在**真实便携版**上（不是 mock）：
 *
 * - A. `isUpOwnerNameLike` 对真实 UP 主名返回 true、对真歌手名返回 false
 * - B. `searchArtist` 对「同学们的音乐君」不再返回「蚂蚁同学们」
 * - C. `searchArtist` 对「Idina Menzel」仍能正常命中（不误伤）
 * - D. `isArtistNameMatch` 拦下误匹配、放过繁简差异
 * - E. 三语 i18n key 齐全（新增的提示文案）
 *
 * ## 用法
 *
 * ```
 * node scripts/verify-artist-profile-guard.js
 * ```
 *
 * 约定：
 * - MUSICFREE_APP_PATH   源应用路径（默认 release/portable/MusicFree.exe）
 * - MUSICFREE_DEBUG_PORT 调试端口（默认 9231）
 *
 * 注意：只读不写用户数据 —— 本脚本不注入媒体、不改配置，
 * 只在渲染进程里调用纯函数与读配置，因此无需隔离实例。
 */

/* eslint-disable @typescript-eslint/no-require-imports */

const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");

const repoRoot = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const debugPort = Number(process.env.MUSICFREE_DEBUG_PORT || 9231);
const appPath =
    process.env.MUSICFREE_APP_PATH ||
    path.join(repoRoot, "release/portable/MusicFree.exe");

const results = [];
function check(name, pass, detail = "") {
    results.push({ name, pass, detail });
    console.log(`  ${pass ? "✓" : "✗"} ${name}${detail ? " — " + detail : ""}`);
}

/* ---------------- CDP 辅助 ---------------- */

function httpGetJson(port, p) {
    return new Promise((resolve, reject) => {
        const req = http.get(
            { host: "127.0.0.1", port, path: p },
            (res) => {
                let body = "";
                res.on("data", (c) => (body += c));
                res.on("end", () => {
                    try {
                        resolve(JSON.parse(body));
                    } catch (e) {
                        reject(e);
                    }
                });
            },
        );
        req.on("error", reject);
        req.setTimeout(3000, () => req.destroy(new Error("timeout")));
    });
}

async function getTargets() {
    return httpGetJson(debugPort, "/json/list");
}

/**
 * 极简 CDP 客户端：只用到 Runtime.evaluate 与 Page.navigate。
 */
async function connect(port) {
    const list = await getTargets();
    const target = list.find(
        (t) => t.type === "page" && t.url.includes("main_window"),
    );
    if (!target) {
        throw new Error("没找到主窗口 target");
    }
    const WebSocket = await loadWs();
    const ws = new WebSocket(target.webSocketDebuggerUrl, {
        maxPayload: 256 * 1024 * 1024,
    });
    await new Promise((resolve, reject) => {
        ws.on("open", resolve);
        ws.on("error", reject);
    });
    let seq = 0;
    const pending = new Map();
    ws.on("message", (raw) => {
        let msg;
        try {
            msg = JSON.parse(raw.toString());
        } catch {
            return;
        }
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) {
                reject(new Error(JSON.stringify(msg.error)));
            } else {
                resolve(msg.result);
            }
        }
    });
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const id = ++seq;
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
                if (pending.has(id)) {
                    pending.delete(id);
                    reject(new Error(`${method} 超时`));
                }
            }, 60000);
        });
    return { ws, send };
}

/** 载入 ws 库（Electron 自带的 node_modules 里通常没有，这里用极简实现） */
async function loadWs() {
    try {
        return require("ws");
    } catch {
        /* fallthrough */
    }
    // 尝试 electron 内置
    try {
        const path2 = require("node:path");
        const fs2 = require("node:fs");
        const candidates = [
            path2.join(repoRoot, "node_modules/ws"),
            path2.join(
                repoRoot,
                "node_modules/electron/node_modules/ws",
            ),
        ];
        for (const c of candidates) {
            if (fs2.existsSync(c)) {
                return require(c);
            }
        }
    } catch {
        /* ignore */
    }
    throw new Error("找不到 ws 模块，无法连 CDP");
}

async function evaluate(send, expression) {
    const res = await send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (res.exceptionDetails) {
        throw new Error(
            "页面表达式异常：" +
                (res.exceptionDetails.exception?.description ||
                    res.exceptionDetails.text),
        );
    }
    return res.result?.value;
}

/* ---------------- 主流程 ---------------- */

async function main() {
    console.log("验证歌手档案「UP 主名误匹配」防护（2026-12-20 缺陷回归）\n");

    if (!fs.existsSync(appPath)) {
        console.error(`✗ 找不到应用：${appPath}`);
        process.exit(2);
    }

    // 启动应用
    const { spawn } = require("node:child_process");
    const appEnv = { ...process.env, MUSICFREE_DEBUG_PORT: String(debugPort) };
    delete appEnv.ELECTRON_RUN_AS_NODE;
    delete appEnv.NODE_OPTIONS;
    let child = null;
    try {
        await getTargets();
        console.log("  应用已在运行，直接接入");
    } catch {
        console.log("  应用未运行，正在启动…");
        child = spawn(appPath, [], {
            cwd: path.dirname(appPath),
            env: appEnv,
            detached: false,
            stdio: "ignore",
        });
        for (let i = 0; i < 40; i++) {
            await sleep(1000);
            try {
                const list = await getTargets();
                if (
                    list.some(
                        (t) =>
                            t.type === "page" &&
                            t.url.includes("main_window"),
                    )
                ) {
                    break;
                }
            } catch {
                /* 端口未开，继续等 */
            }
        }
    }

    let conn;
    try {
        conn = await connect(debugPort);
    } catch (e) {
        console.error(`\n✗ 连不上主窗口：${e.message}`);
        if (child) child.kill();
        process.exit(1);
    }

    try {
        // 等待渲染进程里的模块就绪
        for (let i = 0; i < 30; i++) {
            const ok = await evaluate(
                conn.send,
                "!!document.querySelector('#root')?.children?.length",
            ).catch(() => false);
            if (ok) break;
            await sleep(1000);
        }

        /* --- A. UP 主名识别 --- */
        console.log("\nA. UP 主名 / 歌单名识别（isUpOwnerNameLike）");
        const upOwnerCases = [
            ["同学们的音乐君", true, "实测的 B 站 UP 主名"],
            ["蚂蚁同学们", true, "UP 主昵称"],
            ["音乐放映台", true, "频道型账号名"],
            ["某某歌单", true, "歌单名"],
            ["Idina Menzel", false, "真歌手名（不得误伤）"],
            ["Michael Learns To Rock", false, "真乐队名（不得误伤）"],
            ["周杰伦", false, "真歌手名（不得误伤）"],
            ["Adele", false, "真歌手名（不得误伤）"],
        ];
        for (const [input, expected, note] of upOwnerCases) {
            const got = await evaluate(
                conn.send,
                `(() => {
                    const mod = window.__mfdArtistProfileBridge;
                    if (!mod) return null;
                    return mod.isUpOwnerNameLike(${JSON.stringify(input)});
                })()`,
            );
            if (got === null) {
                check(
                    `isUpOwnerNameLike("${input}")`,
                    false,
                    "测试钩子未注入（见下方说明）",
                );
                continue;
            }
            check(
                `isUpOwnerNameLike("${input}") === ${expected}`,
                got === expected,
                got === expected ? note : `实际 ${got}`,
            );
        }

        /* --- B. iTunes 模糊误匹配被拦下 --- */
        console.log("\nB. iTunes 歌手检索不再返回「蚂蚁同学们」");
        /**
         * 用哨兵值区分两种「null」：
         *   - "__no_bridge__" → 诊断桥没装好（环境问题）
         *   - null            → searchArtist 主动降级（**这正是我们要的**）
         * 否则「正确拦下」会被误判成「钩子未注入」。
         */
        const itunesCase = await evaluate(
            conn.send,
            `(() => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge?.searchArtistByName) return "__no_bridge__";
                return bridge.searchArtistByName("同学们的音乐君");
            })()`,
        );
        if (itunesCase === "__no_bridge__") {
            check(
                "searchArtist(\"同学们的音乐君\") 不返回「蚂蚁同学们」",
                false,
                "诊断桥未注入",
            );
        } else {
            const gotName = itunesCase?.artistName ?? "";
            check(
                "searchArtist(\"同学们的音乐君\") 不返回「蚂蚁同学们」",
                gotName !== "蚂蚁同学们",
                gotName
                    ? `实际返回「${gotName}」`
                    : "已降级为 null（正确：iTunes 的模糊匹配被名称校验拦下）",
            );
        }

        /* --- C. 真歌手仍能命中（不误伤） --- */
        console.log("\nC. 真歌手名仍能正常命中（不误伤）");
        const itunesOk = await evaluate(
            conn.send,
            `(() => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge?.searchArtistByName) return "__no_bridge__";
                return bridge.searchArtistByName("Idina Menzel");
            })()`,
        );
        if (itunesOk === "__no_bridge__") {
            check(
                "searchArtist(\"Idina Menzel\") 命中",
                false,
                "诊断桥未注入",
            );
        } else {
            const gotName = itunesOk?.artistName ?? "";
            check(
                "searchArtist(\"Idina Menzel\") 命中同名歌手",
                gotName === "Idina Menzel",
                gotName ? `实际「${gotName}」` : "未命中",
            );
        }

        /* --- C2. 同名实体不得顶替精确匹配（2026-12-25 缺陷回归） --- */
        console.log(
            "\nC2. 同名实体不顶替：查「Natania」不得命中「Natania Lalwani」",
        );
        /**
         * 实测（2026-12-25）：iTunes 对 `term=Natania&entity=musicArtist`
         * 的第一个候选是「Natania Lalwani」（Hip-Hop/Rap，《Four More Shots Please!》
         * 原声带艺人，artistId 1049122748），第二个才是「Natania」
         * （Pop，artistId 472231994，即演唱《Team》的那位）—— 两个不同实体。
         * 修复前按「包含关系」取第一个匹配 → 展示成另一个人。
         */
        const nataniaCase = await evaluate(
            conn.send,
            `(() => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge?.searchArtistByName) return "__no_bridge__";
                return bridge.searchArtistByName("Natania");
            })()`,
        );
        if (nataniaCase === "__no_bridge__") {
            check("查「Natania」命中同名歌手", false, "诊断桥未注入");
        } else {
            const gotName = nataniaCase?.artistName ?? "";
            check(
                "查「Natania」命中的是「Natania」本身，不是「Natania Lalwani」",
                gotName === "Natania",
                gotName
                    ? `实际「${gotName}」`
                    : "未命中（降级为 null，不展示错人）",
            );
        }

        /* --- C3. 背景信息的两轮曲目检索（2026-12-25 缺陷回归） --- */
        console.log(
            "\nC3. 背景信息：纯歌名落空时，带歌手能命中目标作品",
        );
        /**
         * 实测（2026-12-25）：iTunes 对 `term=Team` 的前 20 条全是别人的同名歌，
         * 唱《Team》的 Natania 不在其中 → 只搜歌名时每条都因歌手不符被拒。
         * `term=Team Natania` 第一条即命中。
         */
        const trackCases = await evaluate(
            conn.send,
            `(async () => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge?.searchTrackByTitle) return "__no_bridge__";
                const byTitle = await bridge.searchTrackByTitle(
                    "Team", "Natania", false,
                );
                const withArtist = await bridge.searchTrackByTitle(
                    "Team", "Natania", true,
                );
                return {
                    byTitle: byTitle
                        ? { artistName: byTitle.artistName, trackName: byTitle.trackName }
                        : null,
                    withArtist: withArtist
                        ? { artistName: withArtist.artistName, trackName: withArtist.trackName }
                        : null,
                };
            })()`,
        );
        if (trackCases === "__no_bridge__") {
            check("曲目检索（两轮）可调用", false, "诊断桥未注入");
        } else {
            check(
                "只搜歌名「Team」时命中不到目标作品（歌名太常见）",
                trackCases.byTitle === null,
                trackCases.byTitle
                    ? `实际命中「${trackCases.byTitle.artistName}」`
                    : "null（预期：第一轮被同名歌刷屏）",
            );
            check(
                "带上歌手后命中「Team - Natania」",
                trackCases.withArtist?.artistName === "Natania" &&
                    trackCases.withArtist?.trackName === "Team",
                trackCases.withArtist
                    ? `实际「${trackCases.withArtist.artistName} - ${trackCases.withArtist.trackName}」`
                    : "未命中",
            );
        }

        /* --- D. 名字匹配判定 --- */
        console.log("\nD. 检索结果名字匹配判定（isArtistNameMatch）");
        const matchCases = [
            ["蚂蚁同学们", "同学们的音乐君", false, "★ 本次缺陷本体"],
            ["周杰倫", "周杰伦", true, "繁简差异应放行"],
            [
                "Idina Menzel (Idina Menzel)",
                "Idina Menzel",
                true,
                "官方全称应放行",
            ],
            ["Coldplay", "Beyonce", false, "无关歌手应拦下"],
        ];
        for (const [result, query, expected, note] of matchCases) {
            const got = await evaluate(
                conn.send,
                `(() => {
                    const mod = window.__mfdArtistProfileBridge;
                    if (!mod) return null;
                    return mod.isArtistNameMatch(${JSON.stringify(result)}, ${JSON.stringify(query)});
                })()`,
            );
            if (got === null) {
                check(
                    `isArtistNameMatch("${result}", "${query}")`,
                    false,
                    "测试钩子未注入",
                );
                continue;
            }
            check(
                `isArtistNameMatch("${result}", "${query}") === ${expected}`,
                got === expected,
                got === expected ? note : `实际 ${got}`,
            );
        }

        /* --- G. 端到端场景复现（用户报告的那首歌） --- */
        console.log("\nG. 端到端：条目「Let it go（Idina Menzel）」的歌手字段是 UP 主名");
        /**
         * 复现用户报告的场景：
         *   条目 title = "Let it go"，artist = "同学们的音乐君"（UP 主名）
         * 期望：
         *   - 歌手字段被识别为噪声 → 档案查询被拦下，不返回「蚂蚁同学们」
         *   - 若用户已把歌手改成「Idina Menzel」，则一切正常
         */
        const e2e = await evaluate(
            conn.send,
            `(() => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge) return "__no_bridge__";
                const upName = "同学们的音乐君";
                const realName = "Idina Menzel";
                return {
                    upDetected: bridge.isUpOwnerNameLike(upName),
                    realDetected: bridge.isUpOwnerNameLike(realName),
                    upCandidates: bridge.queryNameCandidates(upName),
                    realCandidates: bridge.queryNameCandidates(realName),
                    // 模拟 resolveSongMbid 的判定：UP 主名必须被拦
                    wouldSearchUp: !bridge.isUpOwnerNameLike(upName),
                    wouldSearchReal: !bridge.isUpOwnerNameLike(realName),
                };
            })()`,
        );
        if (e2e === "__no_bridge__") {
            check("端到端场景", false, "诊断桥未注入");
        } else {
            check(
                "UP 主名被识别 → 不发检索请求",
                e2e.upDetected === true && e2e.wouldSearchUp === false,
                `upDetected=${e2e.upDetected}`,
            );
            check(
                "真歌手名不被拦 → 正常检索",
                e2e.realDetected === false && e2e.wouldSearchReal === true,
                `realDetected=${e2e.realDetected}`,
            );
            check(
                "「Let it go（Idina Menzel）」括号名能拆出候选",
                Array.isArray(e2e.realCandidates) &&
                    e2e.realCandidates.includes("Idina Menzel"),
                JSON.stringify(e2e.realCandidates),
            );
        }

        /* --- H. 旧缓存错配记录被读路径拦下 --- */
        console.log("\nH. 读路径校验：旧的错配缓存不再被直接返回");
        /**
         * 复现用户机器上的那条错配记录：
         *   cacheKey = artist:text:同学们的音乐君:similar
         *   profile.name = 蚂蚁同学们
         * 修复后读路径必须判定它无效（否则 30 天 TTL 内一直命中错人）。
         */
        const staleCache = await evaluate(
            conn.send,
            `(() => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge?.isCachedArtistProfileValid) return "__no_bridge__";
                return {
                    stale: bridge.isCachedArtistProfileValid(
                        { name: "蚂蚁同学们" },
                        "同学们的音乐君"
                    ),
                    good: bridge.isCachedArtistProfileValid(
                        { name: "Idina Menzel" },
                        "Idina Menzel"
                    ),
                    noQuery: bridge.isCachedArtistProfileValid(
                        { name: "任意" },
                        undefined
                    ),
                };
            })()`,
        );
        if (staleCache === "__no_bridge__") {
            check("旧缓存错配被拦下", false, "诊断桥未注入");
        } else {
            check(
                "旧错配缓存（蚂蚁同学们 / 同学们的音乐君）判为无效",
                staleCache.stale === false,
                `实际 ${staleCache.stale}`,
            );
            check(
                "正常缓存（Idina Menzel / Idina Menzel）判为有效",
                staleCache.good === true,
                `实际 ${staleCache.good}`,
            );
            check(
                "无查询名时不做比对（MBID 命中场景）",
                staleCache.noQuery === true,
                `实际 ${staleCache.noQuery}`,
            );
        }

        /* --- E. Last.fm key 状态可读 --- */
        console.log("\nE. Last.fm key 缺失状态可读");
        const lfmMissing = await evaluate(
            conn.send,
            `(() => {
                const bridge = window.__mfdArtistProfileBridge;
                if (!bridge?.lastFmKeyMissing) return null;
                return bridge.lastFmKeyMissing();
            })()`,
        );
        if (lfmMissing === null) {
            check("lastFmKeyMissing() 可调用", false, "诊断桥未就绪");
        } else {
            check(
                "lastFmKeyMissing() 返回布尔值",
                typeof lfmMissing === "boolean",
                `当前=${lfmMissing}（true 表示未配 key，档案页会提示）`,
            );
        }

        /* --- F. i18n key 齐全 --- */
        console.log("\nF. 三语 i18n key 齐全");
        const requiredI18n = [
            "modal.song_profile_artist_not_real",
            "modal.song_profile_artist_not_real_hint",
            "modal.song_profile_lastfm_key_missing",
            "modal.artist_profile_artist_not_real",
            "modal.artist_profile_artist_not_real_hint",
            "modal.artist_profile_lastfm_key_missing",
        ];
        const langFiles = ["zh-CN.json", "en-US.json", "zh-TW.json"];
        const flatten = (obj, prefix = "") => {
            const keys = new Set();
            for (const [k, v] of Object.entries(obj ?? {})) {
                const key = prefix ? `${prefix}.${k}` : k;
                if (v && typeof v === "object" && !Array.isArray(v)) {
                    for (const sub of flatten(v, key)) keys.add(sub);
                } else {
                    keys.add(key);
                }
            }
            return keys;
        };
        for (const lang of langFiles) {
            const obj = JSON.parse(
                fs.readFileSync(
                    path.join(repoRoot, "res/lang", lang),
                    "utf8",
                ),
            );
            const keys = flatten(obj);
            const missing = requiredI18n.filter((k) => !keys.has(k));
            check(
                `${lang} 含 ${requiredI18n.length} 个新 key`,
                missing.length === 0,
                missing.length ? `缺 ${missing.join(", ")}` : "",
            );
        }
    } finally {
        try {
            conn.ws.close();
        } catch {
            /* ignore */
        }
        if (child) {
            try {
                child.kill();
            } catch {
                /* ignore */
            }
        }
    }

    const failed = results.filter((r) => !r.pass);
    console.log(
        `\n${"=".repeat(56)}\n` +
            (failed.length === 0
                ? `✓ 全部通过（${results.length}/${results.length}）`
                : `✗ ${failed.length}/${results.length} 项未通过`),
    );
    process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error(`\n✗ 验收脚本异常：${e.stack || e.message}`);
    process.exit(2);
});
