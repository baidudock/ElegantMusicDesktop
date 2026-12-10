/**
 * 睡眠定时装配层的行为测试。
 *
 * 用 Node 22 的 module.registerHooks 把外设换成可观测 stub，
 * index.ts 与 pure.ts 仍是真实代码。
 *
 * 覆盖的关键分支：
 * 1. **重启后按配置重新武装**（本轮修复的核心）：
 *    AppConfig.setup() 在 bootstrap 更早广播全量配置，本模块注册监听时
 *    已错过那次通知，必须主动读一次初始配置。
 * 2. duration / endOfQueue / off 三态各自的武装行为
 * 3. setupSleepTimer 幂等（重复调用不重复注册）
 * 4. 到点暂停 + 复位，且配置回写不触发重启回环
 */
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as nodeModule from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const srcRoot = path.resolve(process.cwd(), "src");

interface ITimerState {
    config: Record<string, any>;
    storeValue: any;
    configCallbacks: Array<(patch: any, config: any) => void>;
    setConfigCalls: Array<Record<string, any>>;
    pauseCalls: number;
    interceptors: Array<(info: any) => boolean>;
    intervals: Array<{ fn: () => void; ms: number }>;
    clearedIntervals: number[];
    playerState: string;
}
const state: ITimerState = {
    config: {},
    storeValue: null,
    configCallbacks: [],
    setConfigCalls: [],
    pauseCalls: 0,
    interceptors: [],
    intervals: [],
    clearedIntervals: [],
    playerState: "playing",
};
(globalThis as any).__sleepTimerState = state;

let nextIntervalId = 0;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

function resetState() {
    state.config = {};
    state.storeValue = null;
    state.configCallbacks = [];
    state.setConfigCalls = [];
    state.pauseCalls = 0;
    state.interceptors = [];
    state.intervals = [];
    state.clearedIntervals = [];
    state.playerState = "playing";
    nextIntervalId = 0;
}

const mk = (code: string) => "data:text/javascript," + encodeURIComponent(code);

const storeStub = mk(`
export default class Store {
  constructor(initial) {
    if (!globalThis.__sleepTimerState.storeValue) {
      globalThis.__sleepTimerState.storeValue = { ...initial };
    }
  }
  getValue() { return globalThis.__sleepTimerState.storeValue; }
  setValue(v) { globalThis.__sleepTimerState.storeValue = v; }
  useValue() { return { value: globalThis.__sleepTimerState.storeValue }; }
}
`);

const appConfigStub = mk(`
const s = globalThis.__sleepTimerState;
export default {
  getConfig(k) { return s.config[k]; },
  setConfig(patch) {
    s.setConfigCalls.push({ ...patch });
    Object.assign(s.config, patch);
  },
  onConfigUpdate(cb) { s.configCallbacks.push(cb); },
};
`);

const trackPlayerStub = mk(`
const s = globalThis.__sleepTimerState;
const obj = {
  get playerState() { return s.playerState; },
  pause() { s.pauseCalls++; },
  setAutoNextInterceptor(fn) { s.interceptors.push(fn); },
};
export default obj;
`);

const constantStub = mk(`
export const PlayerState = { Playing: "playing", Paused: "paused" };
export const RepeatMode = {
  Queue: "queue-repeat", Shuffle: "shuffle", Loop: "loop",
};
`);

const specMocks = new Map<string, string>([
    ["@/common/store", storeStub],
    ["@shared/app-config/renderer", appConfigStub],
    ["@renderer/core/track-player", trackPlayerStub],
    ["@/common/constant", constantStub],
]);

const pureUrl = pathToFileURL(
    path.join(srcRoot, "renderer/core/sleep-timer/pure.ts"),
).href;

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specifier === "./pure") {
            return { url: pureUrl, shortCircuit: true };
        }
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

async function loadModule(caseNo: number) {
    const url =
        pathToFileURL(
            path.join(srcRoot, "renderer/core/sleep-timer/index.ts"),
        ).href + `?case=${caseNo}`;
    return await import(url);
}

describe("睡眠定时装配层", () => {
    before(() => {
        (globalThis as any).setInterval = (
            fn: () => void,
            ms: number,
            ...args: any[]
        ) => {
            if (ms === 1000) {
                const id = nextIntervalId++;
                state.intervals.push({ fn, ms });
                return id as any;
            }
            return (realSetInterval as any)(fn, ms, ...args);
        };
        (globalThis as any).clearInterval = (id: any) => {
            if (typeof id === "number" && id >= 0 && id < nextIntervalId) {
                state.clearedIntervals.push(id);
                return;
            }
            (realClearInterval as any)(id);
        };
    });

    after(() => {
        (globalThis as any).setInterval = realSetInterval;
        (globalThis as any).clearInterval = realClearInterval;
    });

    it("重启后配置 duration → 自动重新计时", async () => {
        resetState();
        state.config = {
            "sleepTimer.mode": "duration",
            "sleepTimer.durationMinutes": 15,
        };
        const mod = await loadModule(1);
        mod.setupSleepTimer();

        assert.equal(state.storeValue.mode, "duration");
        assert.ok(state.storeValue.endAt > Date.now());
        assert.equal(state.storeValue.remaining, 900);
        assert.equal(state.intervals.length, 1);
        assert.equal(state.interceptors.length, 1);
        // 配置本来就是 duration，不该回写（避免配置回环）
        assert.equal(state.setConfigCalls.length, 0);
    });

    it("重启后配置 endOfQueue → 自动重新武装，无需 tick", async () => {
        resetState();
        state.config = { "sleepTimer.mode": "endOfQueue" };
        const mod = await loadModule(2);
        mod.setupSleepTimer();

        assert.equal(state.storeValue.mode, "endOfQueue");
        assert.equal(state.storeValue.endAt, null);
        assert.equal(state.intervals.length, 0);
        assert.equal(state.setConfigCalls.length, 0);
    });

    it("重启后配置 off → 不武装", async () => {
        resetState();
        state.config = { "sleepTimer.mode": "off" };
        const mod = await loadModule(3);
        mod.setupSleepTimer();

        assert.equal(state.storeValue.mode, "off");
        assert.equal(state.intervals.length, 0);
        // 只注册了钩子与配置监听，没有回写配置
        assert.equal(state.interceptors.length, 1);
        assert.equal(state.setConfigCalls.length, 0);
    });

    it("重复 setup 幂等：不重复注册钩子/监听/定时器", async () => {
        resetState();
        state.config = {
            "sleepTimer.mode": "duration",
            "sleepTimer.durationMinutes": 10,
        };
        const mod = await loadModule(4);
        mod.setupSleepTimer();
        mod.setupSleepTimer();
        mod.setupSleepTimer();

        assert.equal(state.interceptors.length, 1);
        assert.equal(state.configCallbacks.length, 1);
        assert.equal(state.intervals.length, 1);
    });

    it("倒计时到点：暂停并复位，配置回写不触发重启", async () => {
        resetState();
        state.config = {
            "sleepTimer.mode": "duration",
            "sleepTimer.durationMinutes": 1,
        };
        const mod = await loadModule(5);
        mod.setupSleepTimer();

        state.storeValue.endAt = Date.now() - 1000;
        state.intervals[0].fn();

        assert.equal(state.pauseCalls, 1);
        assert.equal(state.storeValue.mode, "off");
        assert.equal(state.storeValue.remaining, 0);
        assert.deepEqual(state.setConfigCalls, [{ "sleepTimer.mode": "off" }]);
        assert.deepEqual(state.clearedIntervals, [0]);

        // resetToOff 的 setConfig 会广播 patch，回环不得重新武装
        // （clearInterval 在 stub 里只记录调用、不移除数组项，
        //   所以判据是「没有新增 interval」，而不是数组清空）
        const intervalsBeforeCallback = state.intervals.length;
        state.configCallbacks[0]({ "sleepTimer.mode": "off" }, state.config);
        assert.equal(state.storeValue.mode, "off");
        assert.equal(state.intervals.length, intervalsBeforeCallback);
    });
});
