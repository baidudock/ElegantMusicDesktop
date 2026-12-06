/**
 * 装配层（真实 index.ts）的行为单测。
 *
 * runtime.test.ts 验证可注入编排；这里验证「真实外设接线」：
 * - setupPlayStats() 只注册三个 trackPlayer 事件，不调用任何播放器命令 / 音频方法；
 * - 装配层源码（去注释）不出现音频链路关键词；
 * - 播放器事件 → 聚合 → IndexedDB 写盘的完整链路；
 * - clear / teardown 的行为。
 *
 * 用 Node 22 module.registerHooks 把外设换成可观测 stub，
 * pure.ts / runtime.ts 仍是真实代码（相对路径走 nextResolve）。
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
    playerListeners: Map<string, Set<(...args: any[]) => void>>;
    playerOnCalls: Array<[string, (...args: any[]) => void]>;
    playerOffCalls: Array<[string, (...args: any[]) => void]>;
    forbiddenCalls: string[];
    writes: Array<{ key: string; value: any }>;
    loaded: unknown;
    storeValues: any[];
}

const state: IAssemblyState = {
    playerListeners: new Map(),
    playerOnCalls: [],
    playerOffCalls: [],
    forbiddenCalls: [],
    writes: [],
    loaded: null,
    storeValues: [],
};
(globalThis as any).__playStatsAssemblyState = state;

const mk = (code: string) =>
    "data:text/javascript," + encodeURIComponent(code);

const storeStub = mk(`
const s = globalThis.__playStatsAssemblyState;
export default class Store {
  constructor(init) { this.value = init; }
  setValue(v) { this.value = v; s.storeValues.push(v); }
  useValue() { return this.value; }
  getValue() { return this.value; }
  onValueChange() { return () => {}; }
}
`);

const constantStub = mk(
    "export const PlayerState = { None: 0, Playing: 1, Paused: 2, Buffering: 3 };",
);

const playerEnumStub = mk(`
export const PlayerEvents = {
  MusicChanged: "music-changed",
  StateChanged: "state-changed",
  ProgressChanged: "progress-changed",
};
`);

const trackPlayerStub = mk(`
const s = globalThis.__playStatsAssemblyState;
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
  get currentMusic() { return null; },
  get progress() { return { currentTime: 0, duration: 200 }; },
  get playerState() { return 1; },
  // 装配层只读事件，任何播放器命令 / 音频链路方法被调用都记为违规
  pause() { s.forbiddenCalls.push("pause"); },
  play() { s.forbiddenCalls.push("play"); },
  seekTo() { s.forbiddenCalls.push("seekTo"); },
  skipToNext() { s.forbiddenCalls.push("skipToNext"); },
  setVolume() { s.forbiddenCalls.push("setVolume"); },
  setLocalGain() { s.forbiddenCalls.push("setLocalGain"); },
  setAutoNextInterceptor() { s.forbiddenCalls.push("setAutoNextInterceptor"); },
  setTrack() { s.forbiddenCalls.push("setTrack"); },
};
export default obj;
`);

const userPreferenceStub = mk(`
const s = globalThis.__playStatsAssemblyState;
export async function getUserPreferenceIDB(key) { return s.loaded; }
export async function setUserPreferenceIDB(key, value) {
  s.writes.push({ key, value });
  return true;
}
`);

const typeStub = mk("export const __typeOnly = undefined;");

const specMocks = new Map<string, string>([
    ["@/common/store", storeStub],
    ["@/common/constant", constantStub],
    ["@renderer/core/track-player/enum", playerEnumStub],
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

/** setup 里 start() 是 async（要 await load），等一个宏任务确保事件已注册 */
before(async () => {
    const indexUrl = pathToFileURL(
        path.join(srcRoot, "renderer/core/play-stats/index.ts"),
    ).href;
    mod = await import(indexUrl);
    mod.setupPlayStats();
    await new Promise((resolve) => setImmediate(resolve));
});

after(() => {
    mod?.teardownPlayStats();
});

function emit(event: string, ...args: unknown[]) {
    for (const cb of state.playerListeners.get(event) ?? []) {
        cb(...args);
    }
}

function song(id: string) {
    return {
        platform: "local",
        id,
        title: `歌曲 ${id}`,
        artist: "歌手",
        duration: 200,
    };
}

describe("播放统计真实装配层", () => {
    it("setup 只注册三个播放器事件，不触碰音频链路", () => {
        assert.equal(state.playerOnCalls.length, 3);
        assert.deepEqual(
            state.playerOnCalls.map(([evt]) => evt).sort(),
            ["music-changed", "progress-changed", "state-changed"],
        );
        assert.deepEqual(state.forbiddenCalls, []);
    });

    it("装配层源码（去注释）不含音频链路关键词", () => {
        const raw = fs.readFileSync(
            path.join(srcRoot, "renderer/core/play-stats/index.ts"),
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
            "seekTo(",
            "pause(",
        ]) {
            assert.equal(code.includes(kw), false, `装配层不应出现 ${kw}`);
        }
    });

    it("恢复数据后通知 UI Store", () => {
        assert.ok(state.storeValues.length >= 1, "start 后至少推送一次数据");
        assert.equal(state.storeValues[0].version, 1);
    });

    it("播放器事件 → 切歌结算 → IndexedDB 写盘全链路", () => {
        const before = state.writes.length;
        emit("music-changed", song("a"));
        emit("state-changed", 1); // Playing
        emit("progress-changed", { currentTime: 0, duration: 200 });
        for (let t = 1; t <= 20; t += 1) {
            emit("progress-changed", { currentTime: t, duration: 200 });
        }
        emit("music-changed", song("b")); // 切歌 → 结算 a
        assert.ok(state.writes.length > before, "切歌结算触发写盘");
        const last = state.writes.at(-1);
        assert.equal(last.key, "playStats");
        assert.equal(last.value.tracks["local:a"].playCount, 1);
        assert.equal(last.value.tracks["local:a"].totalSeconds, 20);
        assert.equal(last.value.days !== undefined, true);
        assert.deepEqual(state.forbiddenCalls, [], "全程未调用播放器命令");
    });

    it("clearPlayStats 清空并持久化", () => {
        const before = state.writes.length;
        mod.clearPlayStats();
        assert.ok(state.writes.length > before);
        const last = state.writes.at(-1).value;
        assert.deepEqual(last.tracks, {});
        assert.deepEqual(last.days, {});
    });

    it("teardown 解绑所有订阅且可重复调用", () => {
        mod.teardownPlayStats();
        assert.equal(state.playerOffCalls.length, 3);
        for (const listeners of state.playerListeners.values()) {
            assert.equal(listeners.size, 0);
        }
        mod.teardownPlayStats(); // 幂等
        assert.equal(state.playerOffCalls.length, 3);
    });
});
