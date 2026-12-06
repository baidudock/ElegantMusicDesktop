/**
 * 阶段 0 只读探针装配层（真实 index.ts）的行为单测 —— 「零行为改动」的机器防线。
 *
 * 用 Node 22 module.registerHooks 把外设换成可观测 stub，pure.ts 仍是真实代码：
 * - installStage0Probe() 不订阅任何播放器事件、不写盘、不调任何播放器命令；
 * - 只读桥只暴露 version / sample / surface，且不可被赋值覆写；
 * - sample() 只读播放统计快照、播放器 getter、IndexedDB，不产生副作用；
 * - 装配层源码（去注释）不含任何音频链路关键词。
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as nodeModule from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const srcRoot = path.resolve(process.cwd(), "src");

interface IAssemblyState {
    onCalls: Array<[string, (...args: any[]) => void]>;
    offCalls: Array<[string, (...args: any[]) => void]>;
    forbiddenCalls: string[];
    idbReads: string[];
    idbWrites: Array<{ key: string; value: unknown }>;
    appConfigReads: string[];
    throwOnIdbRead: boolean;
    statsSnapshot: unknown;
    progress: { currentTime: number; duration: number };
    currentMusic: unknown;
    playerState: number;
}

const state: IAssemblyState = {
    onCalls: [],
    offCalls: [],
    forbiddenCalls: [],
    idbReads: [],
    idbWrites: [],
    appConfigReads: [],
    throwOnIdbRead: false,
    statsSnapshot: {
        version: 1,
        updatedAt: 500,
        tracks: { "local:x": { totalSeconds: 12 } },
        days: { "2026-12-06": { totalSeconds: 12, playCount: 1 } },
    },
    progress: { currentTime: 12, duration: 200 },
    currentMusic: { platform: "local", id: "x" },
    playerState: 1,
};
(globalThis as any).__stage0AssemblyState = state;

const mk = (code: string) =>
    "data:text/javascript," + encodeURIComponent(code);

const appConfigStub = mk(`
const s = globalThis.__stage0AssemblyState;
export default { getConfig(k) { s.appConfigReads.push(k); return false; } };
`);

const playStatsStub = mk(`
const s = globalThis.__stage0AssemblyState;
export function getPlayStatsSnapshot() { return s.statsSnapshot; }
`);

const trackPlayerStub = mk(`
const s = globalThis.__stage0AssemblyState;
const obj = {
  get currentMusic() { return s.currentMusic; },
  get progress() { return s.progress; },
  get playerState() { return s.playerState; },
  // 只读探针若调用任何播放器命令 / 订阅事件，一律记为违规
  on(evt, cb) { s.onCalls.push([evt, cb]); },
  off(evt, cb) { s.offCalls.push([evt, cb]); },
  pause() { s.forbiddenCalls.push("pause"); },
  play() { s.forbiddenCalls.push("play"); },
  seekTo() { s.forbiddenCalls.push("seekTo"); },
  skipToNext() { s.forbiddenCalls.push("skipToNext"); },
  setVolume() { s.forbiddenCalls.push("setVolume"); },
  setLocalGain() { s.forbiddenCalls.push("setLocalGain"); },
  setAutoNextInterceptor() { s.forbiddenCalls.push("setAutoNextInterceptor"); },
  setTrack() { s.forbiddenCalls.push("setTrack"); },
  setAudioOutputDevice() { s.forbiddenCalls.push("setAudioOutputDevice"); },
};
export default obj;
`);

const userPreferenceStub = mk(`
const s = globalThis.__stage0AssemblyState;
export async function getUserPreferenceIDB(key) {
  s.idbReads.push(key);
  if (s.throwOnIdbRead) throw new Error("idb down");
  return null;
}
export async function setUserPreferenceIDB(key, value) {
  s.idbWrites.push({ key, value });
  s.forbiddenCalls.push("setUserPreferenceIDB");
  return true;
}
`);

const typeStub = mk("export const __typeOnly = undefined;");

const specMocks = new Map<string, string>([
    ["@shared/app-config/renderer", appConfigStub],
    ["@renderer/core/play-stats", playStatsStub],
    ["@renderer/core/track-player", trackPlayerStub],
    ["@/renderer/utils/user-perference", userPreferenceStub],
]);

function aliasBase(specifier: string): string | null {
    if (specifier.startsWith("@/")) {
        return path.join(srcRoot, specifier.slice(2));
    }
    if (specifier.startsWith("@shared/")) {
        return path.join(srcRoot, "shared", specifier.slice(8));
    }
    if (specifier.startsWith("@renderer/")) {
        return path.join(srcRoot, "renderer", specifier.slice(10));
    }
    return null;
}

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        const base = aliasBase(specifier);
        if (base) {
            for (const suffix of [".ts", ".tsx", ".js", "/index.ts"]) {
                if (fs.existsSync(base + suffix)) {
                    return {
                        url: pathToFileURL(base + suffix).href,
                        shortCircuit: true,
                    };
                }
            }
            return { url: typeStub, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

let mod: any;
const KEY = "__musicfreeStage0Probe";

before(async () => {
    const indexUrl = pathToFileURL(
        path.join(srcRoot, "renderer/core/stage0-probe/index.ts"),
    ).href;
    mod = await import(indexUrl);
});

after(() => {
    mod?.uninstallStage0Probe();
});

function reset() {
    mod.uninstallStage0Probe();
    state.onCalls.length = 0;
    state.offCalls.length = 0;
    state.forbiddenCalls.length = 0;
    state.idbReads.length = 0;
    state.idbWrites.length = 0;
    state.appConfigReads.length = 0;
    state.throwOnIdbRead = false;
}

const cdpEnv: {
    sourceOrigin: string;
    hasAudioElement: boolean;
    crossOrigin: string | null;
    captureStreamSupported: boolean;
    audioContextCount: number | null;
    mediaResourceTimeline: number[];
} = {
    sourceOrigin: "https://example.test",
    hasAudioElement: true,
    crossOrigin: null,
    captureStreamSupported: true,
    audioContextCount: 1,
    mediaResourceTimeline: [10, 20],
};

describe("阶段 0 只读探针真实装配层", () => {
    it("install 零订阅、零写盘、零播放器命令", () => {
        reset();
        assert.equal(mod.installStage0Probe(), true);
        assert.deepEqual(state.onCalls, []);
        assert.deepEqual(state.offCalls, []);
        assert.deepEqual(state.idbWrites, []);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("install 幂等，桥不可被赋值覆写", () => {
        reset();
        mod.installStage0Probe();
        assert.equal(mod.installStage0Probe(), false);
        const root = globalThis as any;
        const original = root[KEY];
        try {
            root[KEY] = { hacked: true };
        } catch {
            // 严格模式下赋值 writable:false 会抛错，也是预期
        }
        assert.equal(root[KEY], original, "桥引用未被改写");
        assert.equal(original.version, 1);
    });

    it("surface 只暴露三个只读入口", () => {
        reset();
        mod.installStage0Probe();
        const api = (globalThis as any)[KEY];
        assert.deepEqual(
            [...mod.STAGE0_PROBE_SURFACE],
            ["version", "sample", "surface"],
        );
        assert.deepEqual([...api.surface()], ["version", "sample", "surface"]);
        assert.equal(typeof api.sample, "function");
        assert.equal(typeof api.setUserPreferenceIDB, "undefined");
        assert.equal(typeof api.arm, "undefined");
    });

    it("装配层源码（去注释）不含音频链路关键词", () => {
        const raw = fs.readFileSync(
            path.join(srcRoot, "renderer/core/stage0-probe/index.ts"),
            "utf8",
        );
        const code = raw
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/\/\/.*$/gm, "");
        for (const kw of [
            "AudioContext",
            "captureStream",
            "crossOrigin",
            "createGain",
            "setLocalGain",
            "audioController",
            "createMediaElementSource",
            "BiquadFilter",
            "seekTo(",
            "pause(",
            "setVolume(",
            "setUserPreferenceIDB",
            "trackPlayer.on",
            "trackPlayer.off",
        ]) {
            assert.equal(code.includes(kw), false, `装配层不应出现 ${kw}`);
        }
    });

    it("sample 只读：读快照 / getter / IDB，不订阅不写盘不调命令", async () => {
        reset();
        mod.installStage0Probe();
        const result = await mod.sampleStage0Probe(cdpEnv, true);
        assert.equal(result.verdict.readable, true);
        assert.equal(result.report.stats.trackCount, 1);
        assert.equal(result.report.player.currentTime, 12);
        assert.deepEqual(state.idbReads, ["playStats"]);
        assert.deepEqual(state.appConfigReads, ["visualization.enabled"]);
        assert.deepEqual(state.idbWrites, []);
        assert.deepEqual(state.onCalls, []);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("sample 可重复调用且不改变任何观测计数以外的状态", async () => {
        reset();
        mod.installStage0Probe();
        const first = await mod.sampleStage0Probe(cdpEnv, true);
        const second = await mod.sampleStage0Probe(cdpEnv, true);
        assert.equal(first.verdict.readable, second.verdict.readable);
        assert.equal(state.idbReads.length, 2);
        assert.equal(state.idbWrites.length, 0);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("IDB 读抛错时 persistenceChannelOk 判失败，但采样本身不抛错", async () => {
        reset();
        state.throwOnIdbRead = true;
        mod.installStage0Probe();
        const result = await mod.sampleStage0Probe(cdpEnv, true);
        assert.equal(result.verdict.readable, false);
        assert.deepEqual(result.verdict.failed, ["persistenceChannelOk"]);
        assert.equal(result.report.hasPersistedHistory, false);
        assert.deepEqual(state.idbWrites, []);
    });

    it("zeroAudioTouch=false 时判定为未打通", async () => {
        reset();
        mod.installStage0Probe();
        const result = await mod.sampleStage0Probe(cdpEnv, false);
        assert.equal(result.verdict.readable, false);
        assert.deepEqual(result.verdict.failed, ["zeroAudioTouch"]);
        assert.match(result.text, /读数链路未完全打通/);
    });

    it("bad stats 快照时报 statsSnapshotValid 失败", async () => {
        reset();
        state.statsSnapshot = { version: 99 };
        mod.installStage0Probe();
        const result = await mod.sampleStage0Probe(cdpEnv, true);
        assert.equal(result.verdict.readable, false);
        assert.deepEqual(result.verdict.failed, ["statsSnapshotValid"]);
        state.statsSnapshot = {
            version: 1,
            updatedAt: 500,
            tracks: { "local:x": { totalSeconds: 12 } },
            days: { "2026-12-06": { totalSeconds: 12, playCount: 1 } },
        };
    });

    it("uninstall 可清理桥（测试热卸载用）", () => {
        reset();
        mod.installStage0Probe();
        assert.ok((globalThis as any)[KEY]);
        mod.uninstallStage0Probe();
        assert.equal((globalThis as any)[KEY], undefined);
    });
});
