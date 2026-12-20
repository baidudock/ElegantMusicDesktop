/**
 * 换源映射清理（T2 + T3）真机验收（2026-12-20）
 *
 * 背景：换源映射表**只增不减** —— 换源时只加边，不删边。久了会攒下
 * 指向已失效目标的僵尸映射。三个清理触发点：
 * - T1 启动时全量清理（已实现）
 * - **T2 换源时清理受影响的链**（本次新增）
 * - **T3 设置页「清理失效映射」按钮**（本次新增）
 *
 * 断言：
 *   A. T2：链末端失效 → 换源后整条链被清掉
 *   B. T2：链末端仍有效 → 映射保留（不误伤）
 *   C. T3：手动触发清理 → 失效映射被删、有效映射保留
 *   D. T3：设置页按钮存在且可点
 *
 * 用法：npm run verify:source-map-prune
 */

const path = require("node:path");
const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-source-map-prune-results.json");
const { assert, finalize } = reporter;
const report = {};

const BRIDGE = "__elegantMusicSourceMap";

async function main() {
    const env = H.prepareEnvironment(args, "source-map-prune", { skipAudio: true });
    let child = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        const { send, evaluate } = await H.connect(env.port);

        // 等待渲染就绪 + 桥挂载
        await H.waitReady(evaluate);
        let ready = false;
        for (let i = 0; i < 30; i++) {
            try {
                ready = await evaluate(
                    `!!window.${BRIDGE} && typeof window.${BRIDGE}.remember === 'function'`,
                );
                if (ready) break;
            } catch {}
            await H.sleep(500);
        }
        assert("诊断桥已挂载", !!ready);
        if (!ready) {
            return;
        }

        /* ---------- A. T2：链末端失效 → 整条链被清 ---------- */
        console.log("\nA. T2 换源时清理受影响的链");

        // 造一条链：A → B → C。
        // ⚠️ 关键：rememberSourceMap 会把**目标条目顺手入库**，
        // 所以「记 B → C」之后 C 是在库里的、链末端有效。
        // 要造出「末端失效」，必须在建链后**把 C 从库里删掉**。
        const chainSetup = await evaluate(`(async () => {
            const b = window.${BRIDGE};
            await b.clear({ platform: "t2a", id: "a" });
            await b.remember(
                { platform: "t2a", id: "a", title: "A", artist: "X" },
                { platform: "t2b", id: "b", title: "B", artist: "X" },
            );
            await b.remember(
                { platform: "t2b", id: "b", title: "B", artist: "X" },
                { platform: "t2c", id: "c", title: "C", artist: "X" },
            );
            // 删掉链末端 C → 末端失效
            await b.removeMusicItem({ platform: "t2c", id: "c" });
            return { size: b.size(), all: b.all() };
        })()`);
        report.chainSetup = chainSetup;
        assert(
            "测试链已建立（A→B→C，C 已从库中移除）",
            chainSetup.size >= 2,
            `size=${chainSetup.size}`,
        );

        // 触发一次以 A 为源的换源 → T2 应清理这条失效链
        const afterT2 = await evaluate(`(async () => {
            const b = window.${BRIDGE};
            await b.remember(
                { platform: "t2a", id: "a", title: "A", artist: "X" },
                { platform: "t2d", id: "d", title: "D", artist: "X" },
            );
            return { size: b.size(), all: b.all() };
        })()`);
        report.afterT2 = afterT2;

        const remainingKeys = (afterT2.all || []).map(
            (i) => i.platform + "@" + i.id,
        );
        report.remainingKeys = remainingKeys;
        assert(
            "T2：失效链上的旧映射被清掉（t2b@ b 消失）",
            !remainingKeys.includes("t2b@b"),
            `剩余=${remainingKeys.join(",")}`,
        );
        assert(
            "T2：本次换源产生的新映射保留",
            remainingKeys.includes("t2a@a"),
            `剩余=${remainingKeys.join(",")}`,
        );

        /* ---------- B. T2：链末端仍有效 → 映射保留 ---------- */
        console.log("\nB. T2 不误伤有效映射");

        const validSetup = await evaluate(`(async () => {
            const b = window.${BRIDGE};
            await b.clear({ platform: "t2v", id: "a" });
            // 目标入库 → 链末端有效
            await b.seedMusicItem({
                platform: "t2v", id: "target", title: "T", artist: "X",
            });
            await b.remember(
                { platform: "t2v", id: "a", title: "A", artist: "X" },
                { platform: "t2v", id: "target", title: "T", artist: "X" },
            );
            // 再从 A 换一次源
            await b.remember(
                { platform: "t2v", id: "a", title: "A", artist: "X" },
                { platform: "t2v", id: "target2", title: "T2", artist: "X" },
            );
            return { all: b.all() };
        })()`);
        const validKeys = (validSetup.all || []).map(
            (i) => i.platform + "@" + i.id,
        );
        report.validKeys = validKeys;
        assert(
            "T2：链末端仍在库的映射不被删（不误伤）",
            validKeys.includes("t2v@a"),
            `剩余=${validKeys.join(",")}`,
        );

        /* ---------- C. T3：手动清理 ---------- */
        console.log("\nC. T3 手动触发清理");

        // 自造一条失效映射，避免依赖 A 项留下的状态（A 项可能已清空失效链），
        // 这样「手动清理真能删」是确定性断言而非「removed>=0」的弱断言。
        const pruneResult = await evaluate(`(async () => {
            const b = window.${BRIDGE};
            await b.clear({ platform: "t3k", id: "x" });
            await b.remember(
                { platform: "t3k", id: "x", title: "X", artist: "T3" },
                { platform: "t3k", id: "y", title: "Y", artist: "T3" },
            );
            // remember 会把目标 Y 顺手入库 → 手动删掉，制造「末端失效」
            await b.removeMusicItem({ platform: "t3k", id: "y" });
            const before = b.size();
            const r = await b.prune();
            return { before, after: b.size(), removed: r.removed };
        })()`);
        report.pruneResult = pruneResult;
        assert(
            "T3：手动清理能删除失效映射（removed≥1）",
            typeof pruneResult.removed === "number" && pruneResult.removed >= 1,
            `removed=${pruneResult.removed} ${pruneResult.before}→${pruneResult.after}`,
        );

        /* ---------- D. T3：设置页按钮存在 ---------- */
        console.log("\nD. T3 设置页入口");

        // 设置页是路由 /setting；所有分区都在同一页里（滚动切换），
        // 所以导航过去后 PlayMusic 分区的内容就在 DOM 中。
        await evaluate(`(() => { location.hash = "#/setting"; return true; })()`);
        await H.sleep(2500);

        const ui = await evaluate(`(() => {
            const text = document.body.innerText || "";
            return {
                hasLabel: text.includes("换源映射") || text.includes("Source fallback"),
                hasButton:
                    text.includes("清理失效映射") ||
                    text.includes("Clean up stale entries"),
                hasCount: /\\d+\\s*条|\\d+ entries/.test(text),
                hash: location.hash,
            };
        })()`);
        report.ui = ui;
        assert(
            "已导航到设置页",
            String(ui.hash || "").includes("setting"),
            `hash=${ui.hash}`,
        );
        assert(
            "设置页出现「换源映射」条目",
            ui.hasLabel === true,
            `hasLabel=${ui.hasLabel}`,
        );
        assert(
            "设置页出现「清理失效映射」按钮",
            ui.hasButton === true,
            `hasButton=${ui.hasButton}`,
        );
        assert(
            "设置页显示当前映射条数",
            ui.hasCount === true,
            `hasCount=${ui.hasCount}`,
        );
    } finally {
        if (child) {
            H.killTree(child);
        }
        finalize("tmp/verify-source-map-prune-results.json", { report });
    }
}

main().catch((e) => {
    console.error("验收异常：", e);
    process.exit(1);
});
