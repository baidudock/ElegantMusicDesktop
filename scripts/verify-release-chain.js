/**
 * 发布链路真机验收：模拟老版本用户，走真实 IPC「检查更新」。
 *
 * 用法：
 *   npm run verify:release-chain
 *   npm run verify:release-chain -- --target 1.0.0-beta.9 --from 1.0.0-beta.8
 *   npm run verify:release-chain -- --out tmp/release-chain-results.json
 *
 * 参数（均有默认值，通常不用填）：
 *   --target <version>   目标版本，默认读 release/version.json（CI 回写的权威值）
 *   --from <version>     模拟的旧版本，默认 target 的前一个 beta
 *   --tag <tag>          Release tag，默认 mf-v<target>
 *   --heading <text>     变更日志首行，默认「## 本期更新」
 *   --app / --source-app / --audio-dir / --out   同其它 verify 脚本
 *   MUSICFREE_APP_PATH / MUSICFREE_DEBUG_PORT（默认 9230）
 *
 * 前置：目标版本必须**已经发布到 GitHub Release**（脚本访问真实线上数据），
 * 且先跑过 npm run package && npm run deploy:portable。
 * 与其它 verify 脚本共用端口 9230，不要并行。
 *
 * 注意：本脚本会改隔离实例 resources/app/package.json 的版本号来模拟老用户。
 * 共享夹具的 setInstanceVersion 会先断开硬链接再写（PITFALLS B12），
 * 并在结束时恢复 + 断言入库便携版未被污染。
 * 启动应用前必须清掉代理环境变量（PITFALLS B11：本机代理不支持 CONNECT）；
 * 且隔离实例配置必须关掉「智能分流」（PITFALLS B18：WinINET 自动发现的系统代理
 * 不受环境变量控制，会让主进程 axios 的 HTTPS 请求全部 503 / timeout）。
 *
 * 两轮对照也用来排除网络假象：第一轮（旧版）必须真的发现更新，
 * 若三个更新源全不可达，这一轮就会失败，不会把「网络失败」误判成「已最新」。
 */
/* eslint-disable @typescript-eslint/no-require-imports */

const fs = require("node:fs");
const path = require("node:path");
const H = require("./lib/acceptance-harness");

const argv = process.argv.slice(2);
const getArg = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
};

function previousBeta(v) {
    const m = /^(.*-beta\.)(\d+)$/.exec(v);
    return m ? m[1] + (Number(m[2]) - 1) : null;
}

function readCurrentVersion() {
    const p = path.join(H.repoRoot, "release", "version.json");
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!data.version) throw new Error(`release/version.json 里没有 version：${p}`);
    return data.version;
}

const args = H.parseArgs(argv);
const target = getArg("--target") || readCurrentVersion();
const from = getArg("--from") || previousBeta(target);
const tag = getArg("--tag") || `mf-v${target}`;
const heading = getArg("--heading") || "## 本期更新";
const assetName = `MusicFree-${target}-win32-x64-portable.zip`;
const CHECK_UPDATE =
    "window['@shared/utils'].app.checkUpdate().then(v => JSON.parse(JSON.stringify(v)))";

const reporter = H.makeReporter("tmp/verify-release-chain-results.json");
const { assert, finalize } = reporter;
const report = { target, from, tag, heading, assetName };

async function runRound(version, env, label) {
    console.log(`\n===== ${label}：实例版本 ${version} =====`);
    const pkgPath = path.join(env.appDir, "resources", "app", "package.json");
    const changed = H.setInstanceVersion(pkgPath, version);
    (report.versionChanges ||= []).push({
        label,
        to: version,
        ...changed,
        pkgPath: H.pathRelative(pkgPath),
    });

    await H.waitPortFree(env.port);
    let child = null;
    let conn = null;
    try {
        child = await H.ensureApp(env.exe, env.port);
        conn = await H.connect(env.port);
        const { ws, evaluate } = conn;
        for (let i = 0; i < 40; i++) {
            try {
                if (
                    await evaluate(
                        "document.readyState === 'complete' && !!window['@shared/utils'].app",
                    )
                ) {
                    break;
                }
            } catch {}
            await H.sleep(300);
        }
        const info = await evaluate(CHECK_UPDATE);
        ws.close();
        return info;
    } finally {
        if (conn?.ws) {
            try {
                conn.ws.close();
            } catch {}
        }
        H.killTree(child);
        await H.sleep(2000);
    }
}

(async () => {
    let env;
    try {
        if (!from) {
            throw new Error(`无法从 ${target} 推导 --from，请显式指定`);
        }
        // 发布链路不播放音频，跳过测试音源生成
        env = H.prepareEnvironment(args, "release-chain", { skipAudio: true });
        // 应用「智能分流」会通过 WinINET 自动发现系统代理（不受环境变量控制），
        // 拦截器把 HTTPS 请求交给 http 代理 -> 主进程 axios 对 HTTPS 目标全部
        // 503 / timeout，三个更新源都拿不到候选，checkUpdate() 表现为「无更新」。
        // 关掉手动代理与智能分流，让更新器直连 api.github.com（本机直连 200）。
        // 这是验收环境的网络设置，不改产品代码，结束时复位（PITFALLS B18）。
        H.writeConfig(env.configPath, (c) => {
            c["network.proxy.enabled"] = false;
            c["network.proxy.smartEnabled"] = false;
        });
        report.environment = {
            app: H.pathRelative(env.exe),
            port: env.port,
        };
        console.log(
            `隔离实例：${report.environment.app}\n目标 ${target}（tag ${tag}）← 模拟旧版 ${from}`,
        );

        const oldInfo = await runRound(from, env, "第一轮");
        report.oldInstanceCheck = oldInfo;
        const upd = oldInfo?.update;
        console.log("  检查更新返回：", JSON.stringify(oldInfo).slice(0, 300));

        assert(
            `${from} 实例能发现 ${target} 更新`,
            !!upd,
            `update=${JSON.stringify(upd)?.slice(0, 100)}` +
                "（若为空且 version 等于当前版本，多为三个更新源全不可达 —— 见 PITFALLS B11 / B18）",
        );
        assert("报出的目标版本正确", upd?.version === target,
            `version=${upd?.version}`);
        assert("变更日志有内容（更新弹窗正文非空）",
            Array.isArray(upd?.changeLog) && upd.changeLog.length > 0,
            `changeLog ${upd?.changeLog?.length ?? 0} 行`);
        assert("变更日志首行符合约定", upd?.changeLog?.[0] === heading,
            upd?.changeLog?.[0]);
        assert("下载地址指向目标 Release",
            String(upd?.download?.[0] ?? "").includes(tag),
            upd?.download?.[0]);
        assert("资产带 SHA256 裸哈希摘要",
            /^[0-9a-f]{64}$/.test(upd?.assetDigest ?? ""),
            upd?.assetDigest);
        assert("资产名是更新器硬契约命名",
            upd?.assetName === assetName,
            upd?.assetName);
        assert("校验闸门为 enforce（有摘要允许自动安装）",
            upd?.verifiable === true,
            `verifiable=${upd?.verifiable}`);
        assert("便携版形态可自动安装",
            upd?.installable === true,
            `installable=${upd?.installable}`);

        const newInfo = await runRound(target, env, "第二轮");
        report.currentInstanceCheck = newInfo;
        assert(`${target} 实例不再提示更新（不反复弹）`,
            !newInfo?.update,
            `update=${JSON.stringify(newInfo?.update)?.slice(0, 100)}`);
        assert("当前版本识别正确", newInfo?.version === target,
            `version=${newInfo?.version}`);

        // 硬链接污染防线（PITFALLS B12）：入库便携版的版本号不应被改
        const repoPkgPath = path.join(
            H.repoRoot,
            "release",
            "portable",
            "resources",
            "app",
            "package.json",
        );
        const repoVersion = JSON.parse(
            fs.readFileSync(repoPkgPath, "utf8"),
        ).version;
        assert("入库便携版 package.json 未被污染", repoVersion === target,
            `入库 version=${repoVersion}，期望 ${target}`);
    } catch (e) {
        assert("验收脚本执行无异常", false, e?.stack || String(e));
    } finally {
        if (env) {
            try {
                H.writeConfig(env.configPath, (c) => {
                    delete c["network.proxy.enabled"];
                    delete c["network.proxy.smartEnabled"];
                });
            } catch {}
            // 恢复隔离实例版本号（setInstanceVersion 会保持硬链接已断开状态）
            try {
                const pkgPath = path.join(
                    env.appDir,
                    "resources",
                    "app",
                    "package.json",
                );
                H.setInstanceVersion(pkgPath, target);
            } catch {}
        }
        finalize(getArg("--out"), report);
    }
})();
