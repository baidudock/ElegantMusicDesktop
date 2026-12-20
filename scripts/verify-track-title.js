/**
 * 歌名提取 / 本地自适应语料库真机验收（隔离实例，不碰入库便携版用户数据）。
 * 用法：npm run verify:track-title（需先 npm run package && npm run deploy:portable）
 *
 * 隔离实例的 userData 是空的，因此通过只读诊断桥的 seedCorpus 注入可控语料
 * 来验证歌手投票；seed 只改内存索引、不写盘，随后用 refresh() 证明这一点。
 */

// 本文件由 Node 直接执行，是 CommonJS 脚本；require 是有意为之。
/* eslint-disable @typescript-eslint/no-require-imports */
const path = require("node:path");
const H = require("./lib/acceptance-harness.js");

const results = [];
function assert(name, ok, detail) {
    results.push({ name, ok: !!ok, detail });
    console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

async function waitFor(evaluate, expression, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (await evaluate(expression)) return true;
        } catch {
            // 页面正在导航，忽略这一次
        }
        await H.sleep(300);
    }
    return false;
}

const resolve = (evaluate, title, artist) =>
    evaluate(`(() => {
        const b = globalThis.__elegantMusicTrackTitle;
        return b ? b.resolve(${JSON.stringify(title)}, ${JSON.stringify(artist)}) : null;
    })()`);

/** 真实歌单里的典型形态：同一首歌挂着 UP 主名与真歌手 */
const corpusEntries = [
    { title: "Because I Love You", artist: "全球典藏音乐" },
    { title: "Because I Love You", artist: "Shakin' Stevens" },
    { title: "Because I Love You (Live)", artist: "Shakin' Stevens" },
    { title: "Encore une fois", artist: "Helene Segara -" },
    { title: "Encore une Fois", artist: "Hélène Ségara" },
    { title: "Wavin Flag", artist: "Wavin Flag" },
    { title: "In the end", artist: "音乐私藏馆" },
    // 用户反馈的脏歌名对应的规范写法：歌名与歌手各自独立成条
    { title: "Hung Up", artist: "Madonna" },
    { title: "Floorfiller", artist: "Technotronic" },
    { title: "All I Want", artist: "Kodaline" },
];

async function main() {
    console.log("歌名提取 / 语料库真机验收：");
    const env = H.prepareEnvironment(
        {
            port: 9239,
            sourceApp:
                process.env.MUSICFREE_APP_PATH ||
                path.join(H.repoRoot, "out/MusicFree-win32-x64/MusicFree.exe"),
        },
        "track-title",
        { skipAudio: true },
    );
    const child = await H.ensureApp(env.exe, env.port);
    let conn;
    try {
        conn = await H.connect(env.port);
        const { evaluate } = conn;

        const ready = await waitFor(
            evaluate,
            "document.readyState === 'complete' && !!globalThis.__elegantMusicTrackTitle",
            30000,
        );
        assert("只读诊断桥已挂载", ready);
        if (!ready) throw new Error("诊断桥未挂载，后续无法验证");

        const enabled = await evaluate("globalThis.__elegantMusicTrackTitle.enabled()");
        assert("智能歌名提取默认开启", enabled === true, `enabled=${enabled}`);

        const initial = await evaluate("globalThis.__elegantMusicTrackTitle.corpusSize()");
        console.log(`  · 隔离实例初始语料分组数：${initial}（userData 刻意隔离，预期 0）`);

        const size = await evaluate(
            `globalThis.__elegantMusicTrackTitle.seedCorpus(${JSON.stringify(corpusEntries)})`,
        );
        assert("注入可控语料后索引构建", size > 0, `分组=${size}`);

        // 1) 用户给的例子
        const userCase = await resolve(
            evaluate,
            "奥斯卡金曲！《Because I Love You》因为我爱你，世界顶级音乐，百听不厌",
            "全球典藏音乐",
        );
        assert("用户示例提取出 Because I Love You",
            userCase.title === "Because I Love You",
            `title=${userCase.title} source=${userCase.source}`);
        assert("歌手统一为真歌手（压过 UP 主名）",
            userCase.artist === "Shakin' Stevens", `artist=${userCase.artist}`);
        assert("解析来源为语料库", userCase.source === "corpus", userCase.source);
        assert("原始值保留供 tooltip / 回滚",
            userCase.originalTitle.includes("奥斯卡金曲") && userCase.originalArtist === "全球典藏音乐",
            `original=${userCase.originalTitle}/${userCase.originalArtist}`);

        // 2) 保守回退：不误伤
        for (const title of [
            "RUDE!",
            "Yeah!",
            "欧美经典",
        ]) {
            const r = await resolve(evaluate, title, "");
            assert(`保守回退：${title}`, r.title === title,
                `title=${r.title} source=${r.source}`);
        }

        // 2.2) 尾部影视 / 版本标注被剥离（2026-12-19 P0-2：
        //      括号内含已知信号时整段标注不再当歌名主体）
        for (const [title, expected] of [
            ["事情是这样的 (《大话西游》片段)", "事情是这样的"],
            ["虫儿飞 (DJ小白版)", "虫儿飞"],
        ]) {
            const r = await resolve(evaluate, title, "");
            assert(`尾部标注剥离：${title}`, r.title === expected,
                `title=${r.title} source=${r.source}`);
        }

        // 2.5) 「歌名 - 歌手」现在会拆开（2026-12-18 用户要求：两段式也放宽语料库）
        const happySplit = await resolve(evaluate, "Happy - Oh Wonder", "");
        assert("「歌名 - 歌手」拆出歌名",
            happySplit.title === "Happy",
            `title=${happySplit.title} artist=${happySplit.artist} source=${happySplit.source}`);

        // 3) 标签前缀提取保留歌名 - 歌手里的连字符
        const labeled = await resolve(
            evaluate,
            "【贾斯汀汀布莱克】Justin Timberlake - Cry Me A River 中英字幕",
            "",
        );
        assert("标签前缀提取保留连字符",
            labeled.title === "Justin Timberlake - Cry Me A River", labeled.title);

        // 3.5) 用户反馈的脏歌名：歌名-歌手 / 尾部版本标注 / feat 后缀
        const trailingArtist = await resolve(evaluate, "Hung Up- Madonna", "");
        assert("「歌名- 歌手」拆出歌名并统一歌手",
            trailingArtist.title === "Hung Up" && trailingArtist.artist === "Madonna",
            `title=${trailingArtist.title} artist=${trailingArtist.artist} source=${trailingArtist.source}`);
        const reversedArtist = await resolve(evaluate, "Madonna - Hung Up", "nakata-880939");
        assert("「歌手 - 歌名」方向同样命中",
            reversedArtist.title === "Hung Up" && reversedArtist.artist === "Madonna",
            `title=${reversedArtist.title} artist=${reversedArtist.artist} source=${reversedArtist.source}`);
        const netizen = await resolve(evaluate, "Floorfiller (网友改编)", "");
        assert("尾部版本标注被剥离",
            netizen.title === "Floorfiller" && netizen.artist === "Technotronic",
            `title=${netizen.title} artist=${netizen.artist} source=${netizen.source}`);
        const featSuffix = await resolve(
            evaluate,
            "All I Want (feat. Bo Bruce) (Extended Mix)",
            "",
        );
        assert("feat 与 Extended Mix 后缀被剥离",
            featSuffix.title === "All I Want" && featSuffix.artist === "Kodaline",
            `title=${featSuffix.title} artist=${featSuffix.artist} source=${featSuffix.source}`);

        // 4) 新歌兜底：启发式提取，不编造歌手
        const fresh = await resolve(
            evaluate,
            "奥斯卡金曲！《Yesterday Once More》百听不厌",
            "某UP主",
        );
        assert("语料查不到的新歌走启发式提取",
            fresh.title === "Yesterday Once More" && fresh.source === "extract",
            `title=${fresh.title} source=${fresh.source}`);
        assert("新歌不编造歌手", fresh.artist === "某UP主", fresh.artist);

        // 5) 只有 UP 主名时宁可留空，不确认成规范歌手
        const onlyUploader = await resolve(evaluate, "In the end", "音乐私藏馆");
        assert("无可信歌手时不确认 UP 主名",
            onlyUploader.artist === "音乐私藏馆" && onlyUploader.source === "corpus",
            `artist=${onlyUploader.artist} source=${onlyUploader.source}`);

        // 6) seed 只改内存，不写盘
        await evaluate("globalThis.__elegantMusicTrackTitle.refresh()");
        await H.sleep(800);
        const afterRefresh = await evaluate("globalThis.__elegantMusicTrackTitle.corpusSize()");
        assert("refresh 后 seed 未持久化（不污染歌单）",
            afterRefresh === initial, `before=${initial} after=${afterRefresh}`);

        // 7) 附加：设置页开关文案（i18n 三语 key 落地）
        await evaluate("location.hash = '#/setting'; location.reload(); true");
        const settingReady = await waitFor(
            evaluate,
            `Array.from(document.querySelectorAll('.option-item-container'))
                .some(e => (e.textContent || '').includes('智能歌名提取'))`,
            15000,
        );
        const settingDiag = await evaluate(`(() => ({
            hash: location.hash,
            options: document.querySelectorAll('.option-item-container').length,
            hasSetting: !!document.querySelector('.setting-view--container'),
        }))()`);
        assert("设置页开关文案已精确渲染", settingReady,
            JSON.stringify(settingDiag));
    } finally {
        if (conn) conn.ws.close();
        if (child) H.killTree(child);
    }

    const failed = results.filter((r) => !r.ok);
    console.log(`\n${failed.length === 0 ? "✓" : "✗"} ${results.length - failed.length}/${results.length} 项通过`);
    if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
    console.error("\n✗ 验收异常：", e.message);
    process.exitCode = 1;
});
