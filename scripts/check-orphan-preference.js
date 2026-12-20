/**
 * 检查「孤儿文件」`src/renderer/utils/user-preference.ts` 是否被任何地方依赖。
 *
 * 用法：npm run check:orphan-preference
 *
 * ## 背景
 *
 * 磁盘上存在两个近乎同名的文件：
 *
 * | 文件名 | git 状态 | 被 import |
 * | --- | --- | --- |
 * | `user-perference.ts`（**per**ference） | 已跟踪，有完整历史 | ✅ 19 处 |
 * | `user-preference.ts`（**pre**ference） | 从未提交（已加 .gitignore） | ❓ 本脚本要查的 |
 *
 * 两个文件内容逐行相同（170 行 / 0 差异）。`pre` 版是早年 clone 的残留
 * （LF 行尾），在 2026-10-27 一次批量解压时被 CRLF 的 `per` 版「错位覆盖」而幸存下来。
 *
 * ## 为什么需要这个脚本
 *
 * 2026-12-18 排查时，因为 `pre` 是 `per` 的**字符串前缀**，
 * `grep "user-preference"` 会同时命中两者 —— 曾因此把两者看混，
 * 误判成「代码 import 的是 pre、git 里存的是 per、clone 会编译失败」。
 *
 * 本脚本用**逐字节精确匹配**（排除另一个名字的命中），
 * 并区分「代码内引用」与「代码外引用」，避免同类误判。
 *
 * ## 检查范围
 *
 * 1. **代码内引用**：import / require / 动态 import / 路径拼接 / mock 桩
 * 2. **代码外引用**：webpack 配置、tsconfig、CI、脚本、文档、IDE 配置
 * 3. **动态构造**：字符串拼接出来的路径（`'user-' + 'preference'` 这类）——
 *    用「两段都出现」的宽松模式兜底，并单独标注为「疑似」以便人工复核
 */

const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");

/** 要检查的目标文件（相对仓库根） */
const TARGET = "src/renderer/utils/user-preference.ts";

/** 真正在用的那个（perference）—— 19 处 import，git 已跟踪 */
const SIBLING_NAME = "user-perference.ts";

/** 目标文件的名（preference，不含扩展名）—— 本脚本要查的就是它 */
const TARGET_NAME = "user-preference";

/** 目标文件完整相对路径 */
const TARGET_PATH = "src/renderer/utils/user-preference.ts";

/** 本脚本自身（它必然提到这两个名字，排除掉） */
const SCRIPT_SELF = "scripts/check-orphan-preference.js";

/** 不扫描的目录 */
const SKIP_DIRS = new Set([
    "node_modules",
    ".git",
    "out", // 构建产物
    "tmp", // 临时目录
    "release", // 入库的发布产物（自带一份拷贝，不是依赖源）
    ".workbuddy", // 本地记忆
    "coverage",
]);

/** 扫描的扩展名 */
const SCAN_EXT = new Set([
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    ".cjs",
    ".jsx",
    ".json",
    ".md",
    ".py",
    ".sh",
    ".yml",
    ".yaml",
    ".html",
]);

/** 收集所有待扫描文件 */
function collectFiles(dir, out = []) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".gitignore") {
            continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) {
                continue;
            }
            collectFiles(full, out);
        } else if (SCAN_EXT.has(path.extname(entry.name))) {
            out.push(full);
        }
    }
    return out;
}

/**
 * 判断一行是否引用了目标文件（`user-preference`）。
 *
 * 关键：`user-preference` 是 `user-perference` 的**字符串前缀**，
 * 所以不能简单用 `includes` —— `from "@/renderer/utils/user-perference"`
 * 同样包含 `user-preference`。
 *
 * 做法：**按更长的名字优先消解**。用正则把两个名字都标出来，
 * 若该行存在 `user-perference`（per，19 字符）这个更长的匹配，则该行算引用 per；
 * 只有出现 `user-preference`（pre，18 字符）而没有更长的 per 匹配时，才算引用 pre。
 *
 * @returns {boolean}
 */
/** 目标：preference */
const RE_PRE = /user-preference/g;
/** 兄弟：perference（真正在用的） */
const RE_PER = /user-perference/g;

function referencesTarget(line) {
    const perMatches = line.match(RE_PER);
    if (perMatches && perMatches.length) {
        // 存在更长的 `user-perference` 匹配 —— 该行引用的是 per（真正在用的）
        // 但若 pre 的匹配位置在 per 之前且更长，仍需逐段判断：
        // 例：`user-preference` 里也含 `user-preference`？不会 —— pre 比 per 短，
        //     per = "user-" + "per" + "ference"，pre = "user-" + "pre" + "ference"，
        //     两者互不为子串（"pre" vs "per" 在第 6 位分叉）。
        return false;
    }
    const preMatches = line.match(RE_PRE);
    return !!preMatches && preMatches.length > 0;
}

/** 宽松检测：用于捕捉动态拼接出来的路径 */
function looksLikeDynamicReference(line) {
    if (referencesTarget(line)) {
        return false;
    }
    // 形如 'user-' + 'preference' 或 "user-pre" + "ference"
    return (
        /user-?['"`]\s*\+/.test(line) ||
        /preference['"`]\s*\+/.test(line) ||
        (line.includes("user-") &&
            line.includes("preference") &&
            !line.includes("user-perference"))
    );
}

/**
 * 判断这一行是「真引用」还是「仅文字提及」。
 *
 * 真引用 = 出现在 import / require / 动态 import / 路径拼接 / mock 注册里。
 * 文字提及 = 注释、文档、字符串字面量（如注释里写「不碰 xxx 模块」）。
 *
 * 判定思路：先剥掉行内注释，再看剩余部分是否还含目标名；
 * 若是字符串字面量（引号包裹）且不在 import/require 语法位上 → 判为文字提及。
 */
function isRealReference(line, stripped) {
    // import / require / import() 语法
    if (
        /^\s*(import|export)\b.*\bfrom\b/.test(stripped) ||
        /^\s*import\s*\(/.test(stripped) ||
        /\brequire\s*\(/.test(stripped) ||
        /\bimport\s*\(/.test(stripped)
    ) {
        return true;
    }
    // mock 注册表条目：["<路径>", stub]
    if (/^\s*\[/.test(stripped) && /,\s*\w+\s*\],?\s*$/.test(stripped)) {
        return true;
    }
    // path.join / 字符串拼接等路径构造
    if (/\bpath\.(join|resolve)\s*\(/.test(stripped)) {
        return true;
    }
    return false;
}

/**
 * 判断这一行是不是「mock 注册表里写了目标名，但实际被 mock 的是另一个文件」。
 *
 * 典型场景：`assembly.test.ts` 的 mock 表里写
 *   ["@renderer/utils/user-preference", stub]
 * 而被测模块真正 import 的是
 *   "@renderer/utils/user-perference"
 * 由于该测试的匹配逻辑只取路径前两段（`@renderer/utils`）做前缀匹配，
 * 键名拼写与实际目标无关 —— 所以**它不是对目标文件的依赖**。
 *
 * 但这种「拼错但恰好能用」是个隐患：一旦有人把匹配逻辑改严，
 * 这个 mock 就会失效并报 Cannot find package。
 *
 * @returns {boolean} 是「名义上引用、实际不指向目标」时返回 true
 */
function isMismatchedMockKey(stripped) {
    const m = stripped.match(/\[\s*["']([^"']+)["']\s*,\s*\w+\s*\]/);
    if (!m) {
        return false;
    }
    const specifier = m[1];
    if (!specifier.includes(TARGET_NAME)) {
        return false;
    }
    // 该 specifier 指向的是 pre；但本仓库真正被 import 的是 per
    // → 说明这是「拼错但靠前缀匹配恰好生效」的键
    return true;
}

/** 去掉行内注释（粗略：// 之后、以及块注释内的内容） */
function stripComments(line, inBlockComment) {
    let out = "";
    let i = 0;
    let inStr = null;
    while (i < line.length) {
        const ch = line[i];
        const next = line[i + 1];
        if (inBlockComment) {
            if (ch === "*" && next === "/") {
                inBlockComment = false;
                i += 2;
                continue;
            }
            i++;
            continue;
        }
        if (inStr) {
            if (ch === "\\") {
                out += ch + (next ?? "");
                i += 2;
                continue;
            }
            if (ch === inStr) {
                inStr = null;
            }
            out += ch;
            i++;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            inStr = ch;
            out += ch;
            i++;
            continue;
        }
        if (ch === "/" && next === "/") {
            break; // 行注释结束
        }
        if (ch === "/" && next === "*") {
            inBlockComment = true;
            i += 2;
            continue;
        }
        out += ch;
        i++;
    }
    return { text: out, inBlockComment };
}

function main() {
    const results = {
        codeRefs: [],
        configRefs: [],
        docRefs: [],
        mentions: [],
        mismatched: [],
        dynamicHits: [],
    };

    const files = collectFiles(repoRoot);
    for (const file of files) {
        const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
        // 目标文件自身不算引用；本脚本自身也算（它必然提到这两个名字）
        if (rel === TARGET || rel === SCRIPT_SELF) {
            continue;
        }
        let content;
        try {
            content = fs.readFileSync(file, "utf8");
        } catch {
            continue;
        }
        const lines = content.split(/\r?\n/);
        let inBlockComment = false;
        lines.forEach((line, index) => {
            const loc = `${rel}:${index + 1}`;
            const trimmed = line.trim();
            const { text: code, inBlockComment: stillInBlock } =
                stripComments(line, inBlockComment);
            inBlockComment = stillInBlock;

            // 先看剥离注释后的「代码部分」是否引用了目标
            const inCode = referencesTarget(code);
            const inRaw = referencesTarget(line);
            const dynamic = looksLikeDynamicReference(line);

            if (inCode) {
                // 名义上引用目标、实际却指向另一个文件（拼错但靠前缀匹配生效）
                if (isMismatchedMockKey(code)) {
                    results.mismatched.push({ loc, line: trimmed });
                } else if (/\.(md)$/i.test(file)) {
                    // 真引用：按文件性质归类
                    results.docRefs.push({ loc, line: trimmed });
                } else if (/\.(json|yml|yaml)$/i.test(file)) {
                    results.configRefs.push({ loc, line: trimmed });
                } else if (
                    /(^|\/)(config|scripts|deploy|\.github)\//.test(rel) ||
                    /webpack|tsconfig|forge\.config/i.test(rel)
                ) {
                    results.configRefs.push({ loc, line: trimmed });
                } else {
                    results.codeRefs.push({ loc, line: trimmed });
                }
            } else if (inRaw) {
                // 只在注释/字符串里出现 → 只是文字提及
                results.mentions.push({ loc, line: trimmed });
            } else if (dynamic) {
                results.dynamicHits.push({ loc, line: trimmed });
            }
        });
    }

    // ── 输出 ──
    console.log(`检查目标：${TARGET}`);
    console.log(`扫描文件数：${files.length}\n`);

    const print = (title, list, note) => {
        console.log(`【${title}】${list.length} 处${note ? " " + note : ""}`);
        if (!list.length) {
            console.log("  （无）");
        } else {
            for (const item of list) {
                console.log(`  ${item.loc}`);
                console.log(`      ${item.line.slice(0, 110)}`);
            }
        }
        console.log("");
    };

    print("代码内引用（真依赖）", results.codeRefs);
    print("配置 / 脚本 / CI 引用（真依赖）", results.configRefs);
    print("文档提及（不算依赖）", results.docRefs);
    print("注释 / 字符串中的文字提及（不算依赖）", results.mentions);
    print(
        "名义引用但实际指向另一文件（拼错却生效，建议修正）",
        results.mismatched,
    );
    print("疑似动态拼接（需人工复核）", results.dynamicHits);

    // ── 判定 ──
    // 只有「代码内引用」与「配置/脚本引用」算真正的依赖。
    // 文档提及、注释、拼错却生效的 mock 键都不构成依赖。
    const blocking = results.codeRefs.length + results.configRefs.length;
    console.log("=".repeat(60));
    if (blocking === 0) {
        console.log("✓ 无代码或配置依赖该文件 —— 可安全删除");
        if (results.mismatched.length) {
            console.log(
                `  💡 有 ${results.mismatched.length} 处 mock 键拼写与实际被 mock 者不符` +
                    "（当前靠路径前缀匹配碰巧生效，建议顺手改成正确名字）",
            );
        }
        if (results.dynamicHits.length) {
            console.log(
                `  ⚠️ 有 ${results.dynamicHits.length} 处动态拼接命中，请人工复核上面列表`,
            );
        }
        process.exitCode = results.dynamicHits.length ? 2 : 0;
    } else {
        console.log(
            `✗ 有 ${blocking} 处代码/配置依赖 —— 删除前必须先处理`,
        );
        process.exitCode = 1;
    }
}

main();
