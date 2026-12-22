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
import { fileURLToPath, pathToFileURL } from "node:url";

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

/**
 * `constant.ts` 的桩：直接指向**真文件**。
 *
 * 之前是手写 stub（只导出 PlayerState），结果漏了 `defaultFont`，
 * ESM 静态检查报 "does not provide an export named 'defaultFont'" → 整组 cancelled。
 *
 * 现在 `npm test` 已加 `--experimental-transform-types`（enum 能被转成对象），
 * 真文件里的 TS enum 也能加载。真文件是纯常量 + enum，无副作用，
 * 比手写 stub 更不容易漏导出。
 */
const constantStub = pathToFileURL(
    path.join(srcRoot, "common/constant.ts"),
).href;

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

/**
 * 纯类型模块的空壳 stub。
 *
 * 源码里大量 `import { IAppConfig } from "@/types/app-config"` 这种写法 ——
 * TypeScript 编译时会被擦除，但 Node ESM 直接加载就报
 * "does not provide an export named 'IAppConfig'"，让整个 suite 被 cancelled。
 *
 * ESM 的具名导入是静态检查，Proxy 顶不上，只能显式导出这些名字，
 * 运行时值一律 undefined（类型没有运行时语义，装配层不会真的用它）。
 */
const typeModuleStubs = new Map<string, string>([
    [
        "@/types/app-config",
        mk("export const IAppConfig = undefined;"),
    ],
    [
        "@/types/audio-controller",
        mk("export const IAudioController = undefined;"),
    ],
    [
        "@shared/message-bus/type",
        mk(
            "export const IAppState = undefined;" +
                "export const ICommand = undefined;" +
                "export const IPortMessage = undefined;",
        ),
    ],
    ["./type", mk("export const IGlobalContext = undefined;")],
]);

/**
 * `@shared/app-config/renderer` 的桩。
 *
 * 它在模块顶层读 `window["@shared/app-config"]` —— Node 里没有 window，
 * 直接加载会 "window is not defined"。装配层只需要它能取到默认配置。
 */
const appConfigRendererStub = mk(`
const defaultConfig = {
  "playMusic.defaultQuality": "standard",
  "playMusic.whenQualityMissing": "fallback",
  "playMusic.smartTrackTitle": true,
  "lyric.recognition.token": "",
};
export default {
  getConfig(key) {
    return defaultConfig[key];
  },
  setupConfig() {},
  setConfig() {},
  onConfigUpdate() {},
  reset() {},
};
`);

const specMocks = new Map<string, string>([
    ["@/common/store", storeStub],
    ["@/common/constant", constantStub],
    ["@renderer/core/track-player/enum", playerEnumStub],
    ["@renderer/core/track-player", trackPlayerStub],
    ["@/renderer/utils/user-perference", userPreferenceStub],
    ["@shared/app-config/renderer", appConfigRendererStub],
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
        if (typeModuleStubs.has(specifier)) {
            return {
                url: typeModuleStubs.get(specifier),
                shortCircuit: true,
            };
        }
        /**
         * 相对路径指向 `constant.ts` 的也要拦。
         *
         * `media-util.ts` 用 `from "./constant.ts"` 导入常量 ——
         * 相对路径不经过别名分支，会加载真的 `constant.ts`，
         * 而它含 TS enum（Node 的 strip-only 模式不支持）→ 整个 suite 被 cancelled，
         * 进而让 `npm test` 退出码为 1、阻塞发版阶段 0。
         */
        if (/(^|[/\\])constant\.ts$/.test(specifier)) {
            return { url: constantStub, shortCircuit: true };
        }
        /**
         * 其余相对路径：补上 `.ts` 扩展名再解析。
         *
         * 源码里大量使用 `from "./xxx"`（webpack 能解析，Node ESM 不行）。
         * 逐个改源码风险大且没必要 —— 这里在解析层统一补扩展名，
         * 凡是磁盘上存在 `xxx.ts` / `xxx.tsx` / `xxx/index.ts` 的都按它解析。
         */
        if (specifier.startsWith(".")) {
            const parentFile = context?.parentURL;
            if (parentFile) {
                const basePath = path.dirname(
                    fileURLToPath(parentFile),
                );
                const candidate = path.resolve(basePath, specifier);
                for (const suffix of [
                    "",
                    ".ts",
                    ".tsx",
                    "/index.ts",
                    "/index.tsx",
                ]) {
                    const target = candidate + suffix;
                    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
                        return {
                            url: pathToFileURL(target).href,
                            shortCircuit: true,
                        };
                    }
                }
            }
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

/**
 * 最小 `window` 桩。
 *
 * 渲染层的 preload 桥模式在模块顶层读 `window["@shared/xxx"]`
 * （i18n / app-config / logger …）—— Node 里没有 window，直接加载会
 * "window is not defined"，把整个 suite 取消。
 *
 * 逐个 stub 这些模块不现实（数量多且会变），这里给一个空的 window，
 * 让 `window["@shared/…"]` 读到 undefined 而不是抛错。
 */
(globalThis as any).window = globalThis.window ?? {};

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

    it("restorePlayStats 从备份恢复统计并落盘，空值不覆盖", () => {
        const before = state.writes.length;
        assert.equal(mod.restorePlayStats(null), false);
        assert.equal(state.writes.length, before, "null 不应触发写盘");

        const restored = {
            version: 1,
            updatedAt: 1766320000000,
            tracks: {
                "qq|1": {
                    platform: "qq",
                    id: "1",
                    title: "Song A",
                    artist: "Artist A",
                    playCount: 3,
                    totalSeconds: 420.5,
                    lastPlayedAt: 1766320000000,
                },
            },
            days: { "2026-12-21": { playCount: 3, totalSeconds: 420.5 } },
        };
        assert.equal(mod.restorePlayStats(restored), true);
        assert.ok(state.writes.length > before);
        const last = state.writes.at(-1);
        assert.equal(last.key, "playStats");
        assert.equal(last.value.tracks["qq|1"].playCount, 3);
        assert.equal(last.value.tracks["qq|1"].totalSeconds, 420.5);
        assert.equal(last.value.days["2026-12-21"].playCount, 3);
        assert.equal(state.storeValues.at(-1).tracks["qq|1"].title, "Song A");
        assert.deepEqual(state.forbiddenCalls, []);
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
