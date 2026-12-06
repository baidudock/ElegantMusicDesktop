/**
 * 阶段 1 隔离骨架装配层（真实 index.ts）的行为单测 —— 「零行为改动」的机器防线。
 *
 * 用 Node 22 module.registerHooks 把 AppConfig 换成可观测 stub，
 * 其余模块（config / capability / pure）全部是真实代码：
 * - 关闭态：立即返回，不订阅、不写盘、不调播放器命令、不建任何音频节点；
 * - 开启态：阶段 1 也只算一次纯函数决策，仍不产生任何 DSP 行为；
 * - 目录内非测试源码（去注释）不含音频链路动作关键词；
 * - 挂载点只在桌面 bootstrap，网页版不挂载（D4）。
 *
 * 见同目录 README.md §四。
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as nodeModule from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const srcRoot = path.resolve(process.cwd(), "src");
const dspDir = path.join(srcRoot, "renderer/core/audio-dsp");

interface IAssemblyState {
    appConfigReads: string[];
    forbiddenCalls: string[];
    enabled: unknown;
}

const state: IAssemblyState = {
    appConfigReads: [],
    forbiddenCalls: [],
    enabled: false,
};
(globalThis as any).__audioDspAssemblyState = state;

const mk = (code: string) =>
    "data:text/javascript," + encodeURIComponent(code);

const appConfigStub = mk(`
const s = globalThis.__audioDspAssemblyState;
export default {
  getConfig(k) {
    s.appConfigReads.push(k);
    if (s.enabled === "throw") throw new Error("config down");
    return s.enabled;
  },
  // 装配层若订阅配置更新、写配置或注册定时器，一律记为违规
  onConfigUpdate() { s.forbiddenCalls.push("onConfigUpdate"); },
  offConfigUpdate() { s.forbiddenCalls.push("offConfigUpdate"); },
  setConfig() { s.forbiddenCalls.push("setConfig"); },
  reset() { s.forbiddenCalls.push("reset"); },
};
`);

const specMocks = new Map<string, string>([
    ["@shared/app-config/renderer", appConfigStub],
]);

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

let mod: any;

before(async () => {
    const indexUrl = pathToFileURL(path.join(dspDir, "index.ts")).href;
    mod = await import(indexUrl);
});

after(() => {
    state.enabled = false;
    state.appConfigReads.length = 0;
    state.forbiddenCalls.length = 0;
});

function reset(enabled: unknown = false) {
    state.enabled = enabled;
    state.appConfigReads.length = 0;
    state.forbiddenCalls.length = 0;
}

/** 生产源码（排除单测），去掉块注释与行注释后用于关键词扫描 */
function productionSources(): Array<{ file: string; code: string }> {
    return fs
        .readdirSync(dspDir)
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
        .map((name) => {
            const raw = fs.readFileSync(path.join(dspDir, name), "utf8");
            return {
                file: name,
                code: raw
                    .replace(/\/\*[\s\S]*?\*\//g, "")
                    .replace(/\/\/.*$/gm, ""),
            };
        });
}

const FORBIDDEN_ACTIONS = [
    "createMediaElementSource",
    "new AudioContext",
    "createGain(",
    "BiquadFilter",
    "createElement(\"audio\")",
    "captureStream(",
    "crossOrigin =",
    ".volume =",
    "setUserPreferenceIDB",
    "trackPlayer.on",
    "trackPlayer.off",
    "setAutoNextInterceptor",
    "seekTo(",
    "setVolume(",
    "setLocalGain(",
];

describe("阶段 1 骨架真实装配层", () => {
    it("关闭态：立即返回，只读一次开关，零违规调用", () => {
        reset(false);
        assert.deepEqual(mod.setupAudioDsp(), {
            decision: "passthrough",
            reason: "feature-disabled",
        });
        assert.deepEqual(state.appConfigReads, ["audioDsp.enabled"]);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("开启态：阶段 1 也只算决策，仍不产生任何 DSP 行为", () => {
        reset(true);
        const result = mod.setupAudioDsp();
        assert.equal(result.decision, "passthrough");
        assert.equal(result.reason, "non-desktop", "保守占位环境恒不放行");
        assert.deepEqual(state.appConfigReads, ["audioDsp.enabled"]);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("旧配置缺 key（undefined）/ 类型异常时兜底关闭", () => {
        reset(undefined);
        assert.equal(mod.setupAudioDsp().reason, "feature-disabled");
        reset("yes");
        assert.equal(mod.setupAudioDsp().reason, "feature-disabled");
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("可重复调用且幂等，不累积订阅或状态", () => {
        reset(false);
        const a = mod.setupAudioDsp();
        const b = mod.setupAudioDsp();
        const c = mod.setupAudioDsp();
        assert.deepEqual(a, b);
        assert.deepEqual(b, c);
        assert.deepEqual(state.appConfigReads, [
            "audioDsp.enabled",
            "audioDsp.enabled",
            "audioDsp.enabled",
        ]);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("配置读取抛错时不吞掉播放链路（本阶段不读取失败路径以外的状态）", () => {
        reset("throw");
        // 阶段 1 不 catch：异常来自配置层，装配层不做任何音频兜底动作
        assert.throws(() => mod.setupAudioDsp(), /config down/);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("目录内非测试源码不含任何音频链路动作关键词", () => {
        const sources = productionSources();
        assert.ok(sources.length >= 5, "骨架文件齐全");
        for (const { file, code } of sources) {
            for (const kw of FORBIDDEN_ACTIONS) {
                assert.equal(
                    code.includes(kw),
                    false,
                    `${file} 不应出现 ${kw}`,
                );
            }
        }
    });

    it("index.ts 不 import 音频控制器 / 播放器 / 可视化模块（规则 1）", () => {
        const raw = fs.readFileSync(path.join(dspDir, "index.ts"), "utf8");
        for (const kw of [
            "audio-controller",
            "track-player",
            "visualization",
            "@renderer/core/track-player",
        ]) {
            assert.equal(raw.includes(kw), false, `index.ts 不应 import ${kw}`);
        }
    });

    it("桌面 bootstrap 挂载一次，网页版不挂载（D4 仅桌面）", () => {
        const desktop = fs.readFileSync(
            path.join(srcRoot, "renderer/document/bootstrap.ts"),
            "utf8",
        );
        const occurrences = desktop.match(/setupAudioDsp\(\)/g) ?? [];
        assert.equal(occurrences.length, 1);
        assert.match(desktop, /@renderer\/core\/audio-dsp/);

        const webBootstrap = path.join(srcRoot, "web/bootstrap.ts");
        if (fs.existsSync(webBootstrap)) {
            const web = fs.readFileSync(webBootstrap, "utf8");
            assert.equal(web.includes("setupAudioDsp"), false);
        }
    });

    it("默认配置里开关为 false，且类型声明已登记该 key", () => {
        const defaults = fs.readFileSync(
            path.join(srcRoot, "shared/app-config/default-app-config.ts"),
            "utf8",
        );
        assert.match(defaults, /"audioDsp\.enabled":\s*false/);
        const types = fs.readFileSync(
            path.join(srcRoot, "types/app-config.d.ts"),
            "utf8",
        );
        assert.match(types, /"audioDsp\.enabled":\s*boolean/);
    });
});
