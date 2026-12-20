/**
 * CSP 一致性校验
 *
 * 四个窗口的 HTML 模板各自写了一份 CSP meta 标签。本脚本比对
 * 它们与「唯一来源」src/main/security/csp.pure.ts 的 buildCspMetaTag()
 * 是否一致，防止改策略时漏改某个窗口。
 *
 * 用法：npm run verify:csp
 */

const fs = require("node:fs");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..");

const HTML_FILES = [
    "src/renderer/document/index.html",
    "src/renderer-lrc/document/index.html",
    "src/renderer-minimode/document/index.html",
    "src/renderer-visualization/document/index.html",
];

function fail(message) {
    console.error(`✗ ${message}`);
    process.exitCode = 1;
}

async function main() {
    // 直接 import 纯模块（node --experimental-strip-types 由 npm script 传入）
    // Windows 上 import() 绝对路径必须是 file:// URL，否则报
    // ERR_UNSUPPORTED_ESM_URL_SCHEME
    const moduleUrl = new URL(
        "file:///" +
            path.join(repoRoot, "src/main/security/csp.pure.ts").replace(/\\/g, "/"),
    ).href;
    const { buildCspMetaTag } = await import(moduleUrl);
    const expected = buildCspMetaTag();

    console.log("CSP 一致性检查：");
    console.log(`  期望策略：${expected}`);

    let ok = true;
    for (const rel of HTML_FILES) {
        const abs = path.join(repoRoot, rel);
        if (!fs.existsSync(abs)) {
            fail(`${rel} 不存在`);
            ok = false;
            continue;
        }
        const html = fs.readFileSync(abs, "utf8");
        const matches = html.match(
            /<meta http-equiv="Content-Security-Policy"[^>]*>/g,
        );
        if (!matches || matches.length === 0) {
            fail(`${rel} 没有 CSP meta 标签`);
            ok = false;
            continue;
        }
        if (matches.length > 1) {
            fail(`${rel} 有 ${matches.length} 个 CSP meta 标签（应只有 1 个）`);
            ok = false;
            continue;
        }
        if (matches[0] !== expected) {
            fail(`${rel} 的 CSP 与 csp.pure.ts 不一致`);
            console.error(`    实际：${matches[0]}`);
            ok = false;
            continue;
        }
        console.log(`  ✓ ${rel}`);
    }

    if (ok) {
        console.log("\n✓ 四个窗口的 CSP 与唯一来源一致");
    }
}

main().catch((e) => {
    console.error("校验异常：", e);
    process.exit(1);
});
