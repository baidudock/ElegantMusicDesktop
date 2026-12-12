/**
 * 音质徽章 + 格式信息卡真机验收（CDP）。
 *
 * 在隔离实例里播放本地 PCM WAV，验证：
 *   1. 播放栏出现音质徽章，且 WAV PCM 判为「无损」；
 *   2. 点击徽章弹出音质信息卡；
 *   3. 信息卡显示 容器 WAV / 编码 PCM / 采样率 44100 / 位深 16 / 无损；
 *   4. 整段过程不碰音频输出（播放仍在进行、徽章只读）。
 *
 * 用法：
 *   MUSICFREE_APP_PATH=out/MusicFree-win32-x64/MusicFree.exe npm run verify:audio-quality:desktop
 */

/* eslint-disable @typescript-eslint/no-require-imports */

const H = require("./lib/acceptance-harness.js");

const workName = "verify-audio-quality-desktop";

async function main() {
    const args = H.parseArgs();
    const sourceFromEnv = process.env.MUSICFREE_APP_PATH
        ? { sourceApp: process.env.MUSICFREE_APP_PATH }
        : {};
    const env = H.prepareEnvironment({ ...args, ...sourceFromEnv }, workName);
    const R = H.makeReporter("tmp/verify-audio-quality-desktop-results.json");
    const assert = R.assert;

    console.log(`隔离实例：${env.exe}`);
    console.log(`调试端口：${env.port}\n`);

    let app = null;
    let conn = null;

    try {
        app = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        await H.waitReady(conn.evaluate);
        await H.sleep(1500);

        // 注入本地音乐目录并重载，扫描两首 WAV
        const scanned = await H.seedAndReload({
            send: conn.send,
            evaluate: conn.evaluate,
            audioDir: env.audioDir,
        });
        assert("扫描到本地测试音频", scanned >= 2, `scanned=${scanned}`);

        // 进本地音乐页播放第一首
        const playing = await H.playFirst(conn.evaluate);
        assert("本地音乐开始播放", playing === true, `playing=${playing}`);
        await H.sleep(2500); // 等音质异步分析完成

        // 1. 徽章出现且判为无损（zh-CN 文案「无损」，也可能英文看 locale）
        const badge = await conn.evaluate(`(() => {
            const el = document.querySelector('.audio-quality-badge');
            if (!el) return null;
            return { text: (el.textContent || '').trim(), cls: el.className };
        })()`);
        assert("播放栏出现音质徽章", !!badge, JSON.stringify(badge));
        assert("WAV 判为无损档", !!badge && /无损|Lossless/i.test(badge.text), JSON.stringify(badge));

        // 2. 点击徽章弹出信息卡
        const clicked = await conn.evaluate(`(() => {
            const el = document.querySelector('.audio-quality-badge');
            if (!el) return false;
            el.click();
            return true;
        })()`);
        assert("点击徽章触发操作", clicked === true, `clicked=${clicked}`);
        await H.sleep(1200);

        // 3. 信息卡内容
        const card = await conn.evaluate(`(() => {
            const el = document.querySelector('.modal--audio-quality');
            if (!el) return null;
            return {
                grade: (el.querySelector('.audio-quality-grade')?.textContent || '').trim(),
                fields: Array.from(el.querySelectorAll('.audio-quality-field')).map(f => ({
                    label: (f.querySelector('.field-label')?.textContent || '').trim(),
                    value: (f.querySelector('.field-value')?.textContent || '').trim(),
                })),
                basis: Array.from(el.querySelectorAll('.audio-quality-basis li')).map(li => (li.textContent || '').trim()),
            };
        })()`);
        assert("音质信息卡弹出", !!card, JSON.stringify(card));
        if (card) {
            const field = (labelRe) =>
                card.fields.find((f) => labelRe.test(f.label))?.value ?? "";
            assert("信息卡等级为无损", /无损|Lossless/i.test(card.grade), card.grade);
            assert("信息卡显示 WAV 容器", /WAV/i.test(field(/容器|Container/)), JSON.stringify(card.fields));
            assert("信息卡显示 PCM 编码", /PCM/i.test(field(/编码|Codec/)), JSON.stringify(card.fields));
            assert("信息卡显示采样率", /\d{4,}/.test(field(/采样|Sample/)), JSON.stringify(card.fields));
            assert("信息卡显示 16 bit 位深", /16/.test(field(/位深|Bit depth/)), JSON.stringify(card.fields));
            assert("信息卡有判定依据", card.basis.length > 0, JSON.stringify(card.basis));
        }

        // 4. 分析是只读的：仍有 audio 元素在播放（crossfade 有两个 audio，取任一在播的）
        const stillPlaying = await conn.evaluate(`(() => {
            const list = Array.from(document.querySelectorAll('audio'));
            return list.some(a => !a.paused && a.currentTime > 0 && a.src);
        })()`);
        assert("音质分析后播放未被打断", stillPlaying === true, `stillPlaying=${stillPlaying}`);

        R.finalize();
    } finally {
        try { conn?.ws?.close(); } catch {}
        if (app) H.killTree(app);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
