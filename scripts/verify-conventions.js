/**
 * 仓库约定校验。
 *
 * CLAUDE.md 里有些规矩是靠自觉守的（新增文案要补三个语种、
 * 纯逻辑模块要零依赖、要配单测）。这些一旦漏掉，
 * 表现是「界面上冒出原始 key」或者「单测跑不起来」，
 * 等发现时往往已经上线了。
 *
 * 这个脚本把能机械检查的部分变成硬检查：
 *
 *   1. 三个语言文件的 key 集合必须完全一致
 *   2. 代码里静态引用的 i18n key 必须三个语种都有
 *   3. pure.ts 必须零依赖（不能 import 别名 / electron / DOM 全局）
 *   4. 每个 pure.ts 必须有同名 pure.test.ts
 *   5. 每个 pure.ts 的具名值导出都要在同名单测里被直接断言
 *      （只被模块内部间接用到的常量 / 函数也要有一份显式契约）
 *
 * 用法：node scripts/verify-conventions.js
 */

// 本文件由 Node 直接执行（`npm run verify:conventions`），是 CommonJS 脚本；
// require 是有意为之，不是 TypeScript 模块里的误用。
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");
const langDir = path.join(repoRoot, "res", "lang");
const langFiles = ["zh-CN.json", "en-US.json", "zh-TW.json"];
const srcDir = path.join(repoRoot, "src");

/** 收集问题，最后一次性报出来 */
const problems = [];
const addProblem = (kind, detail) => problems.push({ kind, detail });

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

/** 递归遍历目录，返回所有文件的绝对路径 */
function walk(dir, filter, out = []) {
    if (!fs.existsSync(dir)) {
        return out;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walk(full, filter, out);
        } else if (filter(full)) {
            out.push(full);
        }
    }
    return out;
}

/** 把嵌套的 i18n JSON 拍平成 "a.b.c" 的 key 集合 */
function flattenI18n(obj, prefix = "") {
    const keys = new Set();
    for (const [name, value] of Object.entries(obj ?? {})) {
        const key = prefix ? `${prefix}.${name}` : name;
        if (value && typeof value === "object" && !Array.isArray(value)) {
            for (const sub of flattenI18n(value, key)) {
                keys.add(sub);
            }
        } else {
            keys.add(key);
        }
    }
    return keys;
}

const relative = (p) => path.relative(repoRoot, p).replace(/\\/g, "/");

/* ------------------------------------------------------------------ *
 * 1 & 2. i18n
 * ------------------------------------------------------------------ */

/** 代码里静态引用的 i18n key */
function collectUsedKeys() {
    const used = new Map(); // key -> [文件]
    const files = walk(srcDir, (f) => /\.tsx?$/.test(f));
    /**
     * 代码里静态引用的 i18n key。
     *
     * 只认「整个参数就是一个字符串字面量」的情况：
     * - `t("a.b")` ✅
     * - `i18nKey={"a.b"}` ✅
     * - `t("a.b" + x)` ❌ 拼接出来的，静态查不出来，跳过
     * - `t(`a.${x}`)` ❌ 模板字符串，跳过
     */
    const callPattern = /\bt\(\s*["']([^"']+)["'](\s*\+)?/g;
    // i18nKey="key" / i18nKey={"key"}
    const attrPattern = /i18nKey=\s*\{?\s*["']([^"']+)["'](\s*\+)?/g;

    for (const file of files) {
        const text = fs.readFileSync(file, "utf8");
        for (const pattern of [callPattern, attrPattern]) {
            pattern.lastIndex = 0;
            let match;
            while ((match = pattern.exec(text)) !== null) {
                const key = match[1];
                // 动态 key（模板字符串 / 字符串拼接）没法静态校验，跳过
                if (key.includes("${") || match[2]) {
                    continue;
                }
                if (!used.has(key)) {
                    used.set(key, []);
                }
                used.get(key).push(relative(file));
            }
        }
    }
    return used;
}

function verifyI18n() {
    const keySets = new Map();
    for (const name of langFiles) {
        const file = path.join(langDir, name);
        if (!fs.existsSync(file)) {
            addProblem("i18n", `缺少语言文件 res/lang/${name}`);
            continue;
        }
        let json;
        try {
            json = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (e) {
            addProblem("i18n", `res/lang/${name} 不是合法 JSON：${e.message}`);
            continue;
        }
        keySets.set(name, flattenI18n(json));
    }

    if (keySets.size < 2) {
        return;
    }

    // 1) 三个语种的 key 集合必须一致
    const [firstName, ...rest] = [...keySets.keys()];
    const union = new Set();
    for (const set of keySets.values()) {
        for (const key of set) {
            union.add(key);
        }
    }
    for (const [name, set] of keySets) {
        if (name === firstName) {
            continue;
        }
        const missing = [...union].filter((key) => !set.has(key));
        if (missing.length) {
            addProblem(
                "i18n",
                `res/lang/${name} 少了 ${missing.length} 个 key（其它语种有）：\n    ` +
                    missing.slice(0, 20).join("\n    ") +
                    (missing.length > 20 ? `\n    ...还有 ${missing.length - 20} 个` : ""),
            );
        }
        const extra = [...set].filter((key) => !keySets.get(firstName).has(key));
        if (extra.length) {
            addProblem(
                "i18n",
                `res/lang/${name} 多了 ${extra.length} 个其它语种没有的 key：\n    ` +
                    extra.slice(0, 20).join("\n    ") +
                    (extra.length > 20 ? `\n    ...还有 ${extra.length - 20} 个` : ""),
            );
        }
    }

    // 2) 代码里用到的静态 key 必须三个语种都有
    const used = collectUsedKeys();
    for (const [key, files] of used) {
        for (const [name, set] of keySets) {
            if (!set.has(key)) {
                addProblem(
                    "i18n",
                    `代码里的 "${key}"（${files[0]}）在 res/lang/${name} 里不存在`,
                );
            }
        }
    }
    console.log(
        `  i18n：${union.size} 个 key，代码里静态引用 ${used.size} 个`,
    );
}

/* ------------------------------------------------------------------ *
 * 3 & 4. pure 模块
 * ------------------------------------------------------------------ */

/** 不允许出现在 pure 模块里的依赖 */
const forbiddenImports = [
    { pattern: /from\s+["']@\/[^"']+["']/, why: "@/ 别名" },
    { pattern: /from\s+["']@shared\/[^"']+["']/, why: "@shared/ 别名" },
    { pattern: /from\s+["']@renderer\/[^"']+["']/, why: "@renderer/ 别名" },
    { pattern: /from\s+["']electron["']/, why: "electron" },
    { pattern: /from\s+["']react["']/, why: "react" },
    { pattern: /\bdocument\./, why: "浏览器全局 document" },
    { pattern: /\bwindow\./, why: "浏览器全局 window" },
];

/** 抓 pure.ts 的具名值导出；type / interface 没有运行时行为，不计入 */
function collectValueExports(text) {
    const names = new Set();
    const decl =
        /export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g;
    let m;
    while ((m = decl.exec(text))) {
        names.add(m[1]);
    }
    const reExport = /export\s*\{([^}]*)\}/g;
    while ((m = reExport.exec(text))) {
        for (const part of m[1].split(",")) {
            const t = part.trim();
            if (!t) {
                continue;
            }
            const as = t.split(/\s+as\s+/);
            names.add((as[1] || as[0]).trim());
        }
    }
    return [...names];
}

function verifyPureModules() {
    // 纯逻辑模块有两种命名：`pure.ts`（模块主判定逻辑）
    // 与 `xxx.pure.ts`（同一领域的第二份纯逻辑，如 crossfade.pure.ts）。
    // 两者都必须是零依赖 + 有配套单测 + 导出被显式断言。
    const pureFiles = walk(
        srcDir,
        (f) =>
            path.basename(f) === "pure.ts" ||
            path.basename(f).endsWith(".pure.ts"),
    );
    if (!pureFiles.length) {
        console.log("  pure 模块：没有找到 pure.ts");
        return;
    }
    for (const file of pureFiles) {
        const text = fs.readFileSync(file, "utf8");

        for (const { pattern, why } of forbiddenImports) {
            if (pattern.test(text)) {
                addProblem(
                    "pure",
                    `${relative(file)} 引入了${why}，` +
                        `纯逻辑模块要零依赖才能被 node:test 直接加载`,
                );
            }
        }

        const testFile = file.replace(/\.ts$/, ".test.ts");
        if (!fs.existsSync(testFile)) {
            addProblem("pure", `${relative(file)} 没有配套的 ${relative(testFile)}`);
            continue;
        }

        // 每个具名值导出都要在单测里被直接断言：只被模块内部函数间接用到的
        // 常量 / 函数，行为改了不会有人发现，必须补一份显式契约。
        const testText = fs.readFileSync(testFile, "utf8");
        const uncovered = collectValueExports(text).filter(
            (name) => !new RegExp(`\\b${name}\\b`).test(testText),
        );
        if (uncovered.length) {
            addProblem(
                "pure",
                `${relative(file)} 的这些导出没有在单测里被直接断言：` +
                    uncovered.join(", "),
            );
        }
    }
    console.log(
        `  pure 模块：${pureFiles.length} 个，检查了零依赖、单测配套与导出覆盖`,
    );
}

/* ------------------------------------------------------------------ *
 * 跑起来
 * ------------------------------------------------------------------ */

console.log("检查仓库约定：");
verifyI18n();
verifyPureModules();

if (problems.length) {
    console.error(`\n✗ 发现 ${problems.length} 个问题：\n`);
    for (const { kind, detail } of problems) {
        console.error(`  [${kind}] ${detail}\n`);
    }
    process.exit(1);
}
console.log("\n✓ 仓库约定检查通过");
