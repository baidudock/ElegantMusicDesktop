/**
 * AB 循环装配层（真实 index.ts）的行为单测 —— 「不碰音频链路」的机器防线。
 *
 * 用 Node 22 module.registerHooks 把外设换成可观测 stub，pure.ts 仍是真实代码：
 * - setupAbLoop() 只注册两个 trackPlayer 事件；
 * - 唯一的播放器动作是公开命令 seekTo(a)，其余命令一律记为违规；
 * - 装配层源码（去注释）不含任何音频链路关键词；
 * - 驱动 off → 设 A → 设 B → 到 B 跳回 A → 冷却 → 切歌重置完整链路。
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as nodeModule from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const srcRoot = path.resolve(process.cwd(), "src");

type IAnyFn = (...args: any[]) => void;

interface IAssemblyState {
    playerListeners: Map<string, Set<IAnyFn>>;
    playerOnCalls: Array<[string, IAnyFn]>;
    playerOffCalls: Array<[string, IAnyFn]>;
    forbiddenCalls: string[];
    seeks: number[];
    progress: { currentTime: number; duration: number };
    storeValues: any[];
}

const state: IAssemblyState = {
    playerListeners: new Map(),
    playerOnCalls: [],
    playerOffCalls: [],
    forbiddenCalls: [],
    seeks: [],
    progress: { currentTime: 0, duration: 200 },
    storeValues: [],
};
(globalThis as any).__abLoopAssemblyState = state;

const mk = (code: string) =>
    "data:text/javascript," + encodeURIComponent(code);

const storeStub = mk(`
const s = globalThis.__abLoopAssemblyState;
export default class Store {
  constructor(init) { this.value = init; }
  setValue(v) { this.value = v; s.storeValues.push(v); }
  useValue() { return this.value; }
  getValue() { return this.value; }
  onValueChange() { return () => {}; }
}
`);

const playerEnumStub = mk(`
export const PlayerEvents = {
  MusicChanged: "music-changed",
  StateChanged: "state-changed",
  ProgressChanged: "progress-changed",
};
`);

const trackPlayerStub = mk(`
const s = globalThis.__abLoopAssemblyState;
const obj = {
  on(evt, cb) {
    s.playerOnCalls.push([evt, cb]);
    if (!s.playerListeners.has(evt)) s.playerListeners.set(evt, new Set());
    s.playerListeners.get(evt).add(cb);
  },
  off(evt, cb) {
    s.playerOffCalls.push([evt, cb]);
    s.playerListeners.get(evt)?.delete(cb);
  },
  get progress() { return s.progress; },
  // 白名单：AB 循环唯一允许的播放器命令
  seekTo(seconds) { s.seeks.push(seconds); },
  // 其余播放器 / 音频链路方法一旦被调用都记为违规
  pause() { s.forbiddenCalls.push("pause"); },
  play() { s.forbiddenCalls.push("play"); },
  skipToNext() { s.forbiddenCalls.push("skipToNext"); },
  setAutoNextInterceptor() { s.forbiddenCalls.push("setAutoNextInterceptor"); },
  setVolume() { s.forbiddenCalls.push("setVolume"); },
  setLocalGain() { s.forbiddenCalls.push("setLocalGain"); },
  setTrack() { s.forbiddenCalls.push("setTrack"); },
  setAudioOutputDevice() { s.forbiddenCalls.push("setAudioOutputDevice"); },
};
export default obj;
`);

const typeStub = mk("export const __typeOnly = undefined;");

const specMocks = new Map<string, string>([
    ["@/common/store", storeStub],
    ["@renderer/core/track-player/enum", playerEnumStub],
    ["@renderer/core/track-player", trackPlayerStub],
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

before(async () => {
    const indexUrl = pathToFileURL(
        path.join(srcRoot, "renderer/core/ab-loop/index.ts"),
    ).href;
    mod = await import(indexUrl);
    resetWiring();
});

after(() => {
    mod?.teardownAbLoop();
});

/** 每个用例重新接线并清空观测量，避免单例状态互相污染 */
function resetWiring() {
    mod.teardownAbLoop();
    state.playerOnCalls.length = 0;
    state.playerOffCalls.length = 0;
    state.forbiddenCalls.length = 0;
    state.seeks.length = 0;
    state.storeValues.length = 0;
    state.progress = { currentTime: 0, duration: 200 };
    mod.setupAbLoop();
}

function emit(event: string, ...args: unknown[]) {
    for (const cb of state.playerListeners.get(event) ?? []) {
        cb(...args);
    }
}

function setProgress(currentTime: number, duration = 200) {
    state.progress = { currentTime, duration };
}

describe("AB 循环真实装配层", () => {
    it("setup 只注册两个播放器事件，未调用任何播放器命令", () => {
        assert.equal(state.playerOnCalls.length, 2);
        assert.deepEqual(
            state.playerOnCalls.map(([evt]) => evt).sort(),
            ["music-changed", "progress-changed"],
        );
        assert.deepEqual(state.forbiddenCalls, []);
        assert.deepEqual(state.seeks, []);
    });

    it("装配层源码（去注释）不含音频链路关键词", () => {
        const raw = fs.readFileSync(
            path.join(srcRoot, "renderer/core/ab-loop/index.ts"),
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
            "pause(",
            "setVolume(",
        ]) {
            assert.equal(code.includes(kw), false, `装配层不应出现 ${kw}`);
        }
        assert.equal(code.includes("seekTo("), true, "唯一允许的播放器命令");
    });

    it("off → 设 A → 设 B → 到 B 跳回 A 的完整链路", () => {
        resetWiring();
        assert.equal(mod.getAbLoopState().phase, "off");

        setProgress(12);
        mod.cycleAbLoop();
        assert.equal(mod.getAbLoopState().phase, "armedA");
        assert.equal(mod.getAbLoopState().a, 12);

        setProgress(45);
        mod.cycleAbLoop();
        assert.equal(mod.getAbLoopState().phase, "looping");
        assert.equal(mod.getAbLoopState().b, 45);

        emit("progress-changed", { currentTime: 44, duration: 200 });
        assert.deepEqual(state.seeks, [], "未到 B 不跳");

        emit("progress-changed", { currentTime: 45, duration: 200 });
        assert.deepEqual(state.seeks, [12], "到 B 只调用一次 seekTo(12)");
        assert.ok(mod.getAbLoopState().lastLoopAt > 0, "记录跳回时间戳");
        assert.deepEqual(state.forbiddenCalls, [], "全程无其它播放器命令");
    });

    it("跳回后冷却期内不会连续 seek", () => {
        resetWiring();
        setProgress(10);
        mod.cycleAbLoop();
        setProgress(40);
        mod.cycleAbLoop();
        emit("progress-changed", { currentTime: 40, duration: 200 });
        emit("progress-changed", { currentTime: 40, duration: 200 });
        emit("progress-changed", { currentTime: 40, duration: 200 });
        assert.equal(state.seeks.length, 1, "markLooped 接线生效，冷却挡住重复 seek");
    });

    it("切歌自动清空 A/B 点", () => {
        resetWiring();
        setProgress(10);
        mod.cycleAbLoop();
        setProgress(40);
        mod.cycleAbLoop();
        assert.equal(mod.getAbLoopState().phase, "looping");
        emit("music-changed", { platform: "local", id: "new" });
        assert.deepEqual(mod.getAbLoopState(), {
            phase: "off",
            a: 0,
            b: 0,
            lastLoopAt: 0,
        });
    });

    it("第三次点击回到 off，clear 也清空", () => {
        resetWiring();
        setProgress(10);
        mod.cycleAbLoop();
        setProgress(40);
        mod.cycleAbLoop();
        mod.cycleAbLoop();
        assert.equal(mod.getAbLoopState().phase, "off");
        setProgress(20);
        mod.cycleAbLoop();
        mod.clearAbLoop();
        assert.equal(mod.getAbLoopState().phase, "off");
    });

    it("精确微调新动作只改 Store，全程零播放器命令", () => {
        resetWiring();
        setProgress(10);
        mod.cycleAbLoop(); // armedA，A=10
        setProgress(40);
        mod.cycleAbLoop(); // looping，A=10 B=40

        mod.nudgeAbLoopPoint("a", 0.1);
        assert.equal(mod.getAbLoopState().a, 10.1);
        mod.nudgeAbLoopPoint("b", -1);
        assert.equal(mod.getAbLoopState().b, 39);
        mod.setAbLoopPoint("a", 12.345);
        assert.equal(mod.getAbLoopState().a, 12.345);
        assert.equal(mod.getAbLoopState().phase, "looping");
        assert.deepEqual(state.seeks, [], "精确设定不触发 seekTo");
        assert.deepEqual(state.forbiddenCalls, [], "全程无播放器命令");
    });

    it("取当前进度只读取 getter，不调用播放器命令", () => {
        resetWiring();
        setProgress(12.5);
        mod.setAbLoopPointToCurrent("a");
        assert.equal(mod.getAbLoopState().phase, "armedA");
        assert.equal(mod.getAbLoopState().a, 12.5);
        setProgress(45.25);
        mod.setAbLoopPointToCurrent("b");
        assert.equal(mod.getAbLoopState().phase, "looping");
        assert.equal(mod.getAbLoopState().b, 45.25);
        assert.deepEqual(state.seeks, []);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("off 态微调 A 无效、微调 B 无效（与 pure 契约一致）", () => {
        resetWiring();
        setProgress(20);
        mod.nudgeAbLoopPoint("a", 1);
        mod.setAbLoopPoint("b", 30);
        assert.equal(mod.getAbLoopState().phase, "off");
        assert.deepEqual(state.seeks, []);
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("teardown 解绑所有订阅且可重复调用", () => {
        resetWiring();
        mod.teardownAbLoop();
        assert.equal(state.playerOffCalls.length, 2);
        for (const listeners of state.playerListeners.values()) {
            assert.equal(listeners.size, 0);
        }
        mod.teardownAbLoop(); // 幂等
        assert.equal(state.playerOffCalls.length, 2);
    });
});
