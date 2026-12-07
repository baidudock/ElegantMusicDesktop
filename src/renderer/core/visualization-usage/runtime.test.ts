/**
 * 可视化使用强度统计的运行时契约。
 *
 * 重点覆盖：会话计时、重复事件防护、关闭事件不凭空造段、脏数据容错。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    createVisualizationUsageRuntime,
    normalizeUsageData,
    type IVisualizationUsageRuntimeDeps,
} from "./runtime.ts";

interface IHarness {
    runtime: ReturnType<typeof createVisualizationUsageRuntime>;
    emitOpen(startedAt: number): void;
    emitClose(endedAt: number): void;
    persisted: unknown[];
    changed: unknown[];
    now: () => number;
    setNow(ts: number): void;
}

function makeHarness(initial: unknown = null): IHarness {
    let clock = new Date(2026, 2, 10, 12, 0, 0).getTime();
    const persisted: unknown[] = [];
    const changed: unknown[] = [];
    let openCb: ((ts: number) => void) | null = null;
    let closeCb: ((ts: number) => void) | null = null;

    const deps: IVisualizationUsageRuntimeDeps = {
        onOpened(cb) {
            openCb = cb;
            return () => {
                openCb = null;
            };
        },
        onClosed(cb) {
            closeCb = cb;
            return () => {
                closeCb = null;
            };
        },
        load: async () => initial,
        persist(data) {
            persisted.push(data);
        },
        now: () => clock,
        onChange(data) {
            changed.push(data);
        },
    };

    const runtime = createVisualizationUsageRuntime(deps);

    return {
        runtime,
        emitOpen(ts) {
            openCb?.(ts);
        },
        emitClose(ts) {
            closeCb?.(ts);
        },
        persisted,
        changed,
        now: () => clock,
        setNow(ts) {
            clock = ts;
        },
    };
}

describe("normalizeUsageData", () => {
    it("null / 非对象回落到空统计", () => {
        assert.equal(normalizeUsageData(null).totalSessions, 0);
        assert.equal(normalizeUsageData(undefined).totalSessions, 0);
        assert.equal(normalizeUsageData("x").totalSessions, 0);
    });

    it("保留合法的天数据，丢弃非法项", () => {
        const out = normalizeUsageData({
            version: 1,
            updatedAt: 100,
            days: {
                "2026-03-01": { sessions: 2, durationMs: 5000 },
                "2026-03-02": { sessions: 0, durationMs: 0 },
                bad: { sessions: -1, durationMs: -10 },
            },
            totalSessions: 2,
            totalDurationMs: 5000,
            lastUsedAt: 999,
        });
        assert.equal(out.days["2026-03-01"].sessions, 2);
        assert.equal(out.days["2026-03-01"].durationMs, 5000);
        assert.equal(out.days["2026-03-02"], undefined);
        assert.equal(out.days.bad, undefined);
        assert.equal(out.totalSessions, 2);
    });

    it("负数被夹到 0", () => {
        const out = normalizeUsageData({
            totalSessions: -5,
            totalDurationMs: -100,
            lastUsedAt: -1,
        });
        assert.equal(out.totalSessions, 0);
        assert.equal(out.totalDurationMs, 0);
        assert.equal(out.lastUsedAt, 0);
    });
});

describe("可视化使用强度运行时", () => {
    it("开启后处于跟踪中，关闭后结算并写盘", async () => {
        const h = makeHarness();
        await h.runtime.start();

        h.emitOpen(h.now());
        assert.equal(h.runtime.isTracking(), true);

        h.setNow(h.now() + 60_000);
        h.emitClose(h.now());

        assert.equal(h.runtime.isTracking(), false);
        const snap = h.runtime.getSnapshot();
        assert.equal(snap.totalSessions, 1);
        assert.equal(snap.totalDurationMs, 60_000);
        assert.equal(h.persisted.length, 1);
    });

    it("重复的开启事件不把时长算成两段", async () => {
        const h = makeHarness();
        await h.runtime.start();

        h.emitOpen(h.now());
        h.setNow(h.now() + 10_000);
        h.emitOpen(h.now()); // 重复
        h.setNow(h.now() + 50_000);
        h.emitClose(h.now());

        assert.equal(h.runtime.getSnapshot().totalSessions, 1);
        assert.equal(h.runtime.getSnapshot().totalDurationMs, 60_000);
    });

    it("没有进行中会话时收到关闭事件 → 不凭空造一段", async () => {
        const h = makeHarness();
        await h.runtime.start();

        h.emitClose(h.now());
        assert.equal(h.runtime.getSnapshot().totalSessions, 0);
        assert.equal(h.persisted.length, 0);
    });

    it("stop() 会结算进行中的会话，不丢数据", async () => {
        const h = makeHarness();
        await h.runtime.start();

        h.emitOpen(h.now());
        h.setNow(h.now() + 30_000);
        h.runtime.stop();

        assert.equal(h.runtime.getSnapshot().totalSessions, 1);
        assert.equal(h.runtime.getSnapshot().totalDurationMs, 30_000);
    });

    it("start() 会把持久化数据读回内存", async () => {
        const h = makeHarness({
            version: 1,
            updatedAt: 100,
            days: { "2026-03-01": { sessions: 3, durationMs: 9000 } },
            totalSessions: 3,
            totalDurationMs: 9000,
            lastUsedAt: 500,
        });
        await h.runtime.start();
        assert.equal(h.runtime.getSnapshot().totalSessions, 3);
        assert.equal(h.runtime.getSnapshot().days["2026-03-01"].sessions, 3);
    });

    it("load 失败时回落到空统计，不崩溃", async () => {
        const broken = createVisualizationUsageRuntime({
            ...{
                onOpened: () => () => undefined,
                onClosed: () => () => undefined,
                persist: () => undefined,
                now: () => 1000,
                onChange: () => undefined,
            },
            load: async () => {
                throw new Error("idb down");
            },
        });
        await broken.start();
        assert.equal(broken.getSnapshot().totalSessions, 0);
    });

    it("汇总接口可用且反映累计时长", async () => {
        const h = makeHarness();
        await h.runtime.start();

        h.emitOpen(h.now());
        h.setNow(h.now() + 60 * 60 * 1000); // 1 小时
        h.emitClose(h.now());

        const summary = h.runtime.getSummary();
        assert.equal(summary.totalSessions, 1);
        assert.equal(summary.totalDurationMinutes, 60);
        assert.equal(summary.level, "occasional");
    });

    it("过短的会话不计入统计（误触）", async () => {
        const h = makeHarness();
        await h.runtime.start();

        h.emitOpen(h.now());
        h.setNow(h.now() + 200);
        h.emitClose(h.now());

        assert.equal(h.runtime.getSnapshot().totalSessions, 0);
    });

    it("start 幂等：重复调用不会挂两套监听", async () => {
        const h = makeHarness();
        await h.runtime.start();
        await h.runtime.start();

        h.emitOpen(h.now());
        h.setNow(h.now() + 60_000);
        h.emitClose(h.now());

        assert.equal(h.runtime.getSnapshot().totalSessions, 1);
    });
});
