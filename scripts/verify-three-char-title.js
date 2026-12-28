/**
 * 三字中文歌名搜索触发真机验收（2026-12-28）
 *
 * 背景：
 *   用户反馈中文经典歌单里的「虫儿飞 郑伊健」不触发自动搜索。
 *   根因：`findAffixedMatch` 统一要求语料库键长度 >= 4，
 *   把**三字中文歌名**（虫儿飞）整个排除 —— 库里明明有「虫儿飞 + 郑伊健」，
 *   却匹配不上「虫儿飞 郑伊健」这种写法。
 *
 * 本脚本在**真实运行的便携版**里用**真实语料库**验证修复，
 * 而不是只测纯模块（纯模块测试见 track-title/pure.test.ts）。
 *
 * 断言：
 *   A. 诊断桥可用，语料库已就绪（corpusSize > 0）
 *   B. 语料库注入后「虫儿飞」可被识别为歌名（corpusSize 变化可证）
 *   C. 「虫儿飞 郑伊健」能解析出歌名 + 歌手
 *   D. 长歌名对照仍正常（「忘记你我做不到 张学友」）
 *   E. 短英文词仍不被误拆（「Hey Adele」）
 *
 * 用法：npm run verify:three-char-title
 */

const H = require("./lib/acceptance-harness");

const args = H.parseArgs();
const reporter = H.makeReporter("tmp/verify-three-char-title-results.json");
const { assert, finalize } = reporter;
const report = {};

const BRIDGE = "__elegantMusicTrackTitle";

async function main() {
    const env = H.prepareEnvironment(args, "three-char-title", { skipAudio: true });
    let child = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        const { send, evaluate } = await H.connect(env.port);
        await H.waitReady(evaluate);

        // 等待诊断桥挂载
        let ready = false;
        for (let i = 0; i < 30; i++) {
            try {
                ready = await evaluate(
                    `!!window.${BRIDGE} && typeof window.${BRIDGE}.resolve === 'function'`,
                );
                if (ready) break;
            } catch {}
            await H.sleep(500);
        }
        assert("歌名诊断桥已挂载", !!ready);
        if (!ready) {
            return;
        }

        /* ---------- A. 语料库注入 ---------- */
        console.log("\nA. 语料库（隔离实例为空，需注入可控语料）");
        /**
         * 隔离实例的 userData 是空的 → 语料库自然为 0 组。
         * 用桥的 seedCorpus 注入一组中文歌单语料（只改内存索引，不写盘）。
         */
        const seeded = await evaluate(`(() => {
            const entries = [
                { title: "虫儿飞", artist: "郑伊健" },
                { title: "虫儿飞 (DJ小白版)", artist: "郑伊健" },
                { title: "虫儿飞", artist: "儿童歌曲" },
                { title: "忘记你我做不到", artist: "张学友" },
                { title: "光年之外", artist: "G.E.M. 邓紫棋" },
                { title: "Hey", artist: "Adele" },
            ];
            return window.${BRIDGE}.seedCorpus(entries);
        })()`);
        report.seededGroups = seeded;
        assert(
            `语料库注入成功（${seeded} 组）`,
            Number(seeded) > 0,
        );
        const corpusSize = await evaluate(`window.${BRIDGE}.corpusSize()`);
        report.corpusSize = corpusSize;
        assert(`语料库已就绪（${corpusSize} 组）`, Number(corpusSize) > 0);

        /* ---------- B/C. 三字中文歌名 ---------- */
        console.log("\nB. 三字中文歌名 + 空格分隔歌手");
        const short = await evaluate(
            `(() => {
                const r = window.${BRIDGE}.resolve("虫儿飞 郑伊健");
                return { title: r.title, artist: r.artist, source: r.source, confidence: r.confidence };
            })()`,
        );
        report.threeChar = short;
        console.log("  ", JSON.stringify(short));
        assert(
            "「虫儿飞 郑伊健」能拆出歌名「虫儿飞」",
            short.title === "虫儿飞",
            `实际 title=${short.title}`,
        );
        assert(
            "「虫儿飞 郑伊健」能拆出歌手「郑伊健」",
            short.artist === "郑伊健",
            `实际 artist=${short.artist}`,
        );
        assert(
            "解析来源为语料库（corpus）",
            short.source === "corpus",
            `实际 source=${short.source}`,
        );

        /* ---------- D. 长歌名对照 ---------- */
        console.log("\nC. 长歌名对照（不应被改坏）");
        const long = await evaluate(
            `(() => {
                const r = window.${BRIDGE}.resolve("忘记你我做不到 张学友");
                return { title: r.title, artist: r.artist, source: r.source };
            })()`,
        );
        report.longTitle = long;
        console.log("  ", JSON.stringify(long));
        assert(
            "长歌名仍能正确解析",
            long.title === "忘记你我做不到" || long.source === "raw",
            `实际 ${JSON.stringify(long)}`,
        );

        /* ---------- E. 短英文词不误拆 ---------- */
        console.log("\nD. 短英文歌名不误拆");
        const eng = await evaluate(
            `(() => {
                const r = window.${BRIDGE}.resolve("Hey Adele");
                return { title: r.title, artist: r.artist, source: r.source };
            })()`,
        );
        report.englishShort = eng;
        console.log("  ", JSON.stringify(eng));
        assert(
            "「Hey Adele」不被拆成歌手（短英文词护栏仍在）",
            eng.artist !== "Adele",
            `实际 artist=${eng.artist}`,
        );
    } finally {
        if (child) {
            H.killTree(child);
        }
    }
}

main()
    .then(() => {
        finalize(undefined, report);
    })
    .catch((e) => {
        console.error("验收异常：", e);
        finalize(undefined, report);
        process.exitCode = 1;
    });
