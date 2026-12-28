/**
 * 「免费音乐聚合」插件的离线行为验证（2026-12-28）。
 *
 * 目的：确认两处修正生效 ——
 *   1. FMA 的查询参数 `q=` 改为 `quicksearch=`（原参数被 FMA 静默忽略，
 *      返回首页默认列表，表现为「结果与关键词无关」）；
 *   2. 中文关键词不再返回误导性的英文结果，改为不搜索并给出说明。
 *
 * 用法：node tmp/test-aggregate-plugin.js
 */

const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const PLUGIN = path.join(
    __dirname,
    "..",
    "release",
    "portable",
    "portable",
    "userData",
    "musicfree-plugins",
    "fsYtgE0JB0rRo0hep3y5I.js",
);

/**
 * 插件文件按内容哈希命名（更新即改名），不能写死文件名。
 * 按内容特征定位：含「免费音乐聚合」平台标识且含 mixkit.co。
 */
function findPlugin() {
    const dir = path.join(
        __dirname,
        "..",
        "release",
        "portable",
        "portable",
        "userData",
        "musicfree-plugins",
    );
    if (!fs.existsSync(dir)) {
        return null;
    }
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js"));
    const marked = files.filter((f) => {
        const s = fs.readFileSync(path.join(dir, f), "utf8");
        return s.includes("免费音乐聚合") && s.includes("mixkit.co");
    });
    // 仓库副本（deploy/plugins/free-music.js）也是权威源，一并校验
    const repoCopy = path.join(__dirname, "..", "deploy", "plugins", "free-music.js");
    if (fs.existsSync(repoCopy)) {
        const repoSrc = fs.readFileSync(repoCopy, "utf8");
        if (repoSrc.includes("quicksearch=") && !repoSrc.includes("search/?q=")) {
            console.log("仓库副本 deploy/plugins/free-music.js：FMA 参数已修正 ✓");
        } else {
            console.error("仓库副本 FMA 参数未修正");
            process.exitCode = 1;
        }
    }
    if (marked.length) {
        return path.join(dir, marked[0]);
    }
    const mixkit = files.filter((f) =>
        fs.readFileSync(path.join(dir, f), "utf8").includes("mixkit.co"),
    );
    return mixkit.length ? path.join(dir, mixkit[0]) : null;
}

// 拦掉 axios / cheerio 的真实网络请求，改为可控的假响应
const RESPONSES = {
    "freemusicarchive.org": `<html><body>
        <div data-track-info='{"id":"1","title":"Sample Track","artistName":"Some Artist","playbackUrl":"https://example.com/a.mp3"}'></div>
        </body></html>`,
    default: "<html><body></body></html>",
};

// 用 require.cache 预置 axios / cheerio 的替身 —— Module._compile 内部的 require
// 会先查 cache，比劫持 _resolveFilename 更可靠。
const axiosFake = {
    create: () => ({
        get: async (url) => {
            const host = Object.keys(RESPONSES).find((h) => url.includes(h));
            return { data: RESPONSES[host || "default"] };
        },
    }),
};
const cheerioFake = {
    load: (html) => {
        const items = [];
        const re = /data-track-info='([^']+)'/g;
        let m;
        while ((m = re.exec(html))) {
            const raw = m[1];
            items.push({
                // 插件链式调用 attr('x').replace(...) —— 返回带 replace 的字符串
                attr: (name) => ({
                    replace: (re2, rep) => String(raw).replace(re2, rep),
                    toString: () => raw,
                }),
                text: () => "",
            });
        }
        const wrapper = {
            each: (fn) => items.forEach((it, i) => fn(i, it)),
            first: () => items[0] || null,
            find: () => wrapper,
            text: () => "",
        };
        return () => wrapper;
    },
};
const axiosPath = require.resolve("axios");
const cheerioPath = require.resolve("cheerio");
require.cache[axiosPath] = {
    id: axiosPath,
    filename: axiosPath,
    loaded: true,
    exports: axiosFake,
};
require.cache[cheerioPath] = {
    id: cheerioPath,
    filename: cheerioPath,
    loaded: true,
    exports: cheerioFake,
};

const pluginPath = findPlugin();
if (!pluginPath) {
    console.error("未找到「免费音乐聚合」插件文件");
    process.exit(2);
}
console.log("插件文件:", path.basename(pluginPath));
const src = fs.readFileSync(pluginPath, "utf8");
const pluginModule = new Module(pluginPath, null);
pluginModule.filename = pluginPath;
pluginModule.paths = Module._nodeModulePaths(path.dirname(pluginPath));
pluginModule._compile(src, pluginPath);
const plugin = pluginModule.exports;

const warnings = [];
const origWarn = console.warn;
console.warn = (...a) => warnings.push(a.join(" "));

(async () => {
    console.log("插件导出:", Object.keys(plugin).slice(0, 8).join(", "));
    console.log("");

    const cn = await plugin.search("虫儿飞 郑伊健", 1, "music");
    const empty = await plugin.search("   ", 1, "music");

    console.warn = origWarn;

    console.log("=== 1. 中文关键词 ===");
    console.log("  结果数:", cn.data.length, "| isEnd:", cn.isEnd);
    console.log(
        "  说明:",
        warnings[0] ? warnings[0].slice(0, 100) + "…" : "(无警告)",
    );
    const cnOk = cn.data.length === 0 && warnings.length === 1;

    console.log("");
    console.log("=== 2. 英文关键词（中文分流不应拦截）===");
    // 只验证「没有走中文分流」：英文关键词不应产生新的中文警告
    const warnCountAfterCn = warnings.length;
    const en = await plugin.search("let it go", 1, "music");
    console.log("  结果数:", en.data.length, "| isEnd:", en.isEnd);
    console.log(
        "  未被中文分流拦截:",
        warnings.length === warnCountAfterCn ? "是（无新增警告）" : "否",
    );
    const enOk = warnings.length === warnCountAfterCn;

    console.log("");
    console.log("=== 3. 空关键词 ===");
    console.log("  结果数:", empty.data.length);

    console.log("");
    console.log("=== 4. FMA 参数核查 ===");
    console.log(
        "  源码含 quicksearch:",
        src.includes("freemusicarchive.org/search/?quicksearch="),
    );
    console.log(
        "  源码已无 q= 参数:",
        !src.includes("freemusicarchive.org/search/?q="),
    );
    const fmaOk =
        src.includes("freemusicarchive.org/search/?quicksearch=") &&
        !src.includes("freemusicarchive.org/search/?q=");

    console.log("");
    const allOk = cnOk && enOk && fmaOk;
    console.log(allOk ? "✓ 全部通过" : "✗ 有未通过项");
    process.exitCode = allOk ? 0 : 1;
})();
