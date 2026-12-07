/**
 * 装配层（真实 index.ts）的行为单测。
 *
 * runtime.test.ts 验证可注入编排；这里验证「真实外设接线」：
 * - setupVisualizationUsage() 只注册两个 message-bus command，不碰音频链路；
 * - 装配层源码（去注释）不出现音频链路关键词；
 * - command 事件 → 会话计时 → IndexedDB 写盘的完整链路；
 * - teardown 后不再写盘。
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
    commandListeners: Map<string, Set<(...args: any[]) => void>>;
    offCalls: string[];
    forbiddenCalls: string[];
    writes: Array<{ key: string; value: any }>;
    loaded: unknown;
    storeValues: any[];
}

const state: IAssemblyState = {
    commandListeners: new Map(),
    offCalls: [],
    forbiddenCalls: [],
    writes: [],
    loaded: null,
    storeValues: [],
};
(globalThis as any).__visUsageAssemblyState = state;

const mk = (code: string) => "data:text/javascript," + encodeURIComponent(code);

const storeStub = mk(`
const s = globalThis.__visUsageAssemblyState;
export default class Store {
  constructor(init) { this.value = init; }
  setValue(v) { this.value = v; s.storeValues.push(v); }
  useValue() { return this.value; }
  getValue() { return this.value; }
  onValueChange() { return () => {}; }
}
`);

const messageBusStub = mk(`
const s = globalThis.__visUsageAssemblyState;
export default {
  onCommand(command, cb) {
    if (!s.commandListeners.has(command)) s.commandListeners.set(command, new Set());
    s.commandListeners.get(command).add(cb);
  },
  offCommand(command, cb) {
    s.commandListeners.get(command)?.delete(cb);
    s.offCalls.push(command);
  },
  sendCommand() {},
  syncAppState() {},
  pushVisualizationFrame() {},
  setFrameProvider() {},
};
`);

const userPreferenceStub = mk(`
const s = globalThis.__visUsageAssemblyState;
export async function getUserPreferenceIDB(key) { return s.loaded; }
export async function setUserPreferenceIDB(key, value) {
  s.writes.push({ key, value });
  return true;
}
export function useUserPreferenceIDBValue() { return [null, () => {}]; }
`);

const specMocks = new Map<string, string>([
    ["@/common/store", storeStub],
    ["@shared/message-bus/renderer/main", messageBusStub],
    ["@renderer/utils/user-preference", userPreferenceStub],
]);

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        // Node 会把 "@renderer/utils/user-preference" 当成 npm 包 "@renderer/utils" 的子路径，
        // 从而报 Cannot find package。这里按「路径前缀」匹配回我们的 mock。
        for (const [mockKey, mockUrl] of specMocks) {
            if (mockKey.startsWith("@") && specifier.startsWith(mockKey.split("/").slice(0, 2).join("/"))) {
                return { url: mockUrl, shortCircuit: true };
            }
        }
        // 相对导入无扩展名 → 补 .ts
        if (
            specifier.startsWith("./") &&
            !specifier.endsWith(".ts") &&
            context.parentURL?.startsWith("file:")
        ) {
            return nextResolve(specifier + ".ts", context);
        }
        return nextResolve(specifier, context);
    },
});

function emitCommand(command: string, payload: unknown) {
    const set = state.commandListeners.get(command);
    if (!set) {
        throw new Error(`没有订阅 command: ${command}`);
    }
    for (const cb of set) {
        cb(payload, "main");
    }
}

let module: any;

before(async () => {
    // 动态 import() 单参数后不允许尾随逗号（TS1009），拆成两步写
    const moduleUrl = pathToFileURL(
        path.join(srcRoot, "renderer/core/visualization-usage/index.ts"),
    ).href;
    module = await import(moduleUrl);
});

after(() => {
    module?.teardownVisualizationUsage?.();
});

describe("可视化使用强度装配层", () => {
    it("只订阅两个 command，不碰任何播放器命令", async () => {
        module.setupVisualizationUsage();
        // setup 内部 await load()，订阅在 microtask 之后才注册
        await new Promise((r) => setTimeout(r, 50));
        assert.ok(state.commandListeners.has("VisualizationWindowOpened"));
        assert.ok(state.commandListeners.has("VisualizationWindowClosed"));
        // 不应订阅任何播放器相关 command
        for (const cmd of state.commandListeners.keys()) {
            assert.ok(
                cmd.startsWith("VisualizationWindow"),
                `不应订阅非可视化 command: ${cmd}`,
            );
        }
    });

    it("装配层源码不出现音频链路关键词", () => {
        const file = path.join(srcRoot, "renderer/core/visualization-usage/index.ts");
        const raw = fs.readFileSync(file, "utf8");
        // 去注释后再查，避免注释里的说明文字造成误判
        const code = raw
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/\/\/.*$/gm, "");
        for (const kw of [
            "captureStream",
            "AudioContext",
            "createMediaElementSource",
            "crossOrigin",
            "new Audio",
            "AnalyserNode",
        ]) {
            assert.equal(
                code.includes(kw),
                false,
                `装配层不应出现音频链路关键词: ${kw}`,
            );
        }
    });

    it("不订阅播放器事件、不读播放状态", () => {
        const file = path.join(srcRoot, "renderer/core/visualization-usage/index.ts");
        const code = fs.readFileSync(file, "utf8");
        assert.equal(code.includes("trackPlayer"), false);
        assert.equal(code.includes("PlayerEvents"), false);
    });

    it("开启 → 关闭 → 写盘：完整链路", async () => {
        state.writes.length = 0;
        module.setupVisualizationUsage();
        // 等 start() 把持久化数据读回来
        await new Promise((r) => setTimeout(r, 50));

        const startedAt = Date.now();
        emitCommand("VisualizationWindowOpened", startedAt);
        await new Promise((r) => setTimeout(r, 30));
        emitCommand("VisualizationWindowClosed", startedAt + 60_000);
        await new Promise((r) => setTimeout(r, 50));

        assert.equal(state.writes.length >= 1, true, "关闭后应写盘");
        const last = state.writes[state.writes.length - 1];
        assert.equal(last.key, "visualizationUsage");
        assert.equal(last.value.totalSessions, 1);
        assert.equal(last.value.totalDurationMs, 60_000);
    });

    it("快照与汇总可读", async () => {
        const snap = module.getVisualizationUsageSnapshot();
        assert.ok(snap);
        assert.ok(typeof snap.totalSessions === "number");
        const summary = module.getVisualizationUsageSummary();
        assert.ok(["never", "rare", "occasional", "frequent"].includes(summary.level));
    });

    it("teardown 后不再接收事件", async () => {
        module.teardownVisualizationUsage();
        assert.equal(state.offCalls.includes("VisualizationWindowOpened"), true);
        assert.equal(state.offCalls.includes("VisualizationWindowClosed"), true);
    });
});
