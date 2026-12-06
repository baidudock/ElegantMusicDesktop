import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import {
    createPlayStatsRuntime,
    type IPlayStatsRuntime,
    type IPlayStatsRuntimeDeps,
    type IRawTrack,
} from "./runtime.ts";
import { dayKey, emptyStats, type IPlayStatsData } from "./pure.ts";

const FIXED_NOW = new Date(2026, 11, 6, 12, 0, 0).getTime();
const TODAY = "2026-12-06";

function song(id: string): IRawTrack {
    return {
        platform: "local",
        id,
        title: `歌曲 ${id}`,
        artist: "歌手",
        duration: 200,
    };
}

interface IHarness {
    runtime: IPlayStatsRuntime;
    writes: IPlayStatsData[];
    changes: IPlayStatsData[];
    setNow(ts: number): void;
    emitMusic(raw: IRawTrack | null): void;
    emitState(playing: boolean): void;
    emitProgress(currentTime: number, duration: number): void;
    flush(): void;
    hide(): void;
    subscriptionCount(): number;
}

function makeHarness(loaded: unknown = null): IHarness {
    let now = FIXED_NOW;
    const writes: IPlayStatsData[] = [];
    const changes: IPlayStatsData[] = [];
    const musicCbs = new Set<(raw: IRawTrack | null) => void>();
    const stateCbs = new Set<(playing: boolean) => void>();
    const progressCbs = new Set<(t: number, d: number) => void>();
    let flushCb: (() => void) | null = null;
    let hiddenCb: (() => void) | null = null;

    const deps: IPlayStatsRuntimeDeps = {
        onMusicChanged(cb) {
            musicCbs.add(cb);
            return () => musicCbs.delete(cb);
        },
        onStateChanged(cb) {
            stateCbs.add(cb);
            return () => stateCbs.delete(cb);
        },
        onProgress(cb) {
            progressCbs.add(cb);
            return () => progressCbs.delete(cb);
        },
        load: async () => loaded,
        persist(data) {
            writes.push(data);
        },
        now: () => now,
        onChange(data) {
            changes.push(data);
        },
        scheduleFlush(cb) {
            flushCb = cb;
            return () => {
                flushCb = null;
            };
        },
        onVisibilityHidden(cb) {
            hiddenCb = cb;
            return () => {
                hiddenCb = null;
            };
        },
    };

    const runtime = createPlayStatsRuntime(deps);
    return {
        runtime,
        writes,
        changes,
        setNow(ts) {
            now = ts;
        },
        emitMusic(raw) {
            for (const cb of musicCbs) cb(raw);
        },
        emitState(playing) {
            for (const cb of stateCbs) cb(playing);
        },
        emitProgress(currentTime, duration) {
            for (const cb of progressCbs) cb(currentTime, duration);
        },
        flush() {
            flushCb?.();
        },
        hide() {
            hiddenCb?.();
        },
        subscriptionCount() {
            return musicCbs.size + stateCbs.size + progressCbs.size;
        },
    };
}

/** 让某首歌累计指定秒数（每帧增量 <= 2，模拟真实 ProgressChanged） */
function playFor(h: IHarness, seconds: number, startAt = 0) {
    h.emitState(true);
    h.emitProgress(startAt, 200);
    let t = startAt;
    const step = 1;
    while (t < startAt + seconds) {
        t = Math.min(t + step, startAt + seconds);
        h.emitProgress(t, 200);
    }
}

describe("播放统计运行时编排", () => {
    let h: IHarness;

    beforeEach(async () => {
        h = makeHarness();
        await h.runtime.start();
    });

    it("start 通知 UI 且初始为空数据", () => {
        assert.equal(h.changes.length, 1);
        assert.deepEqual(h.runtime.getSnapshot(), emptyStats());
        assert.equal(h.subscriptionCount(), 3, "三个播放器事件订阅");
    });

    it("首帧进度只记基准，不产生累计", () => {
        h.emitMusic(song("a"));
        h.emitState(true);
        h.emitProgress(10, 200);
        h.runtime.settle();
        assert.equal(h.writes.length, 0);
        assert.deepEqual(h.runtime.getSnapshot(), emptyStats());
    });

    it("正常播放累计有效增量，未达阈值只记时长", () => {
        h.emitMusic(song("a"));
        playFor(h, 5);
        h.runtime.settle();
        const data = h.runtime.getSnapshot();
        assert.equal(data.tracks["local:a"].totalSeconds, 5);
        assert.equal(data.tracks["local:a"].playCount, 0);
        assert.equal(data.days[TODAY].totalSeconds, 5);
        assert.equal(data.days[TODAY].playCount, 0);
        assert.equal(h.writes.length, 1, "切歌结算立即写盘");
    });

    it("达到阈值算一次播放", () => {
        h.emitMusic(song("a"));
        playFor(h, 20);
        h.runtime.settle();
        const data = h.runtime.getSnapshot();
        assert.equal(data.tracks["local:a"].playCount, 1);
        assert.equal(data.tracks["local:a"].totalSeconds, 20);
        assert.equal(data.days[TODAY].playCount, 1);
        assert.equal(data.tracks["local:a"].title, "歌曲 a");
        assert.equal(data.tracks["local:a"].lastPlayedAt, FIXED_NOW);
    });

    it("暂停期间不累计，恢复后从新基准继续", () => {
        h.emitMusic(song("a"));
        h.emitState(true);
        h.emitProgress(10, 200);
        h.emitProgress(11, 200);
        h.emitState(false);
        h.emitProgress(50, 200); // 暂停后大跳跃不计
        h.emitState(true);
        h.emitProgress(50, 200); // 恢复首帧只记基准
        h.emitProgress(51, 200);
        h.runtime.settle();
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].totalSeconds, 2);
    });

    it("seek 回退与超过 2 秒的大跳跃都不计", () => {
        h.emitMusic(song("a"));
        h.emitState(true);
        h.emitProgress(10, 200);
        h.emitProgress(11, 200);
        h.emitProgress(4, 200); // 拖回
        h.emitProgress(4.5, 200);
        h.emitProgress(40, 200); // 大跳跃
        h.emitProgress(40.5, 200);
        h.runtime.settle();
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].totalSeconds, 2);
    });

    it("切歌自动结算上一首，并切换到新歌基准", () => {
        h.emitMusic(song("a"));
        playFor(h, 20);
        h.emitMusic(song("b")); // 切歌 → 结算 a
        assert.equal(h.writes.length, 1);
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].playCount, 1);
        assert.equal(h.runtime.getSnapshot().tracks["local:b"], undefined);

        playFor(h, 20);
        h.runtime.settle();
        const data = h.runtime.getSnapshot();
        assert.equal(data.tracks["local:b"].playCount, 1);
        assert.equal(data.days[TODAY].playCount, 2);
        assert.equal(h.writes.length, 2);
    });

    it("定时 flush 会结算当前累计并写盘，重复 flush 不重复写", () => {
        h.flush();
        assert.equal(h.writes.length, 0, "没有播放不写盘");
        h.emitMusic(song("a"));
        playFor(h, 3);
        h.flush();
        assert.equal(h.writes.length, 1, "flush 先结算再写盘，不丢正在听的秒数");
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].totalSeconds, 3);
        h.flush();
        assert.equal(h.writes.length, 1, "无新增累计时不重复写");
        h.runtime.settle();
        assert.equal(h.writes.length, 1, "已结算，不再写");
    });

    it("分段 flush 不重复计数，按本首歌总秒数判定达标", () => {
        h.emitMusic(song("a"));
        playFor(h, 5);
        h.flush(); // 第一段 5 秒，未达标
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].playCount, 0);
        playFor(h, 15, 5); // 继续播 15 秒，本首歌累计 20 秒
        h.runtime.settle();
        const data = h.runtime.getSnapshot();
        assert.equal(data.tracks["local:a"].playCount, 1, "按总秒数 20 判定达标");
        assert.equal(data.tracks["local:a"].totalSeconds, 20);
        assert.equal(data.days[TODAY].playCount, 1);
    });

    it("一首歌即使多次 flush 也只计一次播放", () => {
        h.emitMusic(song("a"));
        playFor(h, 20);
        h.flush();
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].playCount, 1);
        playFor(h, 20, 20);
        h.flush();
        const data = h.runtime.getSnapshot();
        assert.equal(data.tracks["local:a"].playCount, 1, "countedForCurrent 生效");
        assert.equal(data.tracks["local:a"].totalSeconds, 40);
    });

    it("页面隐藏触发 flush", () => {
        h.emitMusic(song("a"));
        playFor(h, 20);
        h.runtime.settle();
        assert.equal(h.writes.length, 1);
        h.emitMusic(song("b"));
        playFor(h, 20);
        h.hide();
        assert.equal(h.writes.length, 2, "隐藏时把未结算的累计落盘前先结算标记");
    });

    it("clear 清空数据并持久化", () => {
        h.emitMusic(song("a"));
        playFor(h, 20);
        h.runtime.settle();
        assert.equal(h.runtime.getSnapshot().tracks["local:a"].playCount, 1);
        h.runtime.clear();
        assert.deepEqual(h.runtime.getSnapshot(), emptyStats());
        assert.equal(h.writes.length, 2);
        assert.deepEqual(h.writes[1], emptyStats());
        assert.equal(h.changes.at(-1)?.version, 1);
    });

    it("stop 退订所有订阅并 flush", () => {
        h.emitMusic(song("a"));
        playFor(h, 3);
        h.runtime.stop();
        assert.equal(h.subscriptionCount(), 0);
        assert.equal(h.changes.length >= 1, true);
    });

    it("按结算时刻的本地日期归属（跨零点）", () => {
        h.emitMusic(song("a"));
        playFor(h, 20);
        const nextDay = new Date(2026, 11, 7, 0, 30).getTime();
        h.setNow(nextDay);
        h.runtime.settle();
        const data = h.runtime.getSnapshot();
        assert.equal(data.days[dayKey(nextDay)].playCount, 1);
        assert.equal(data.days[TODAY], undefined);
    });
});

describe("播放统计：持久化恢复容错", () => {
    it("null / 坏数据回退空统计，不抛错", async () => {
        const invalidLoads: unknown[] = [
            null,
            undefined,
            "oops",
            42,
            { tracks: null },
        ];
        for (const loaded of invalidLoads) {
            const h = makeHarness(loaded);
            await h.runtime.start();
            assert.deepEqual(h.runtime.getSnapshot(), emptyStats());
        }
    });

    it("恢复合法数据并剪掉过期的按日记录", async () => {
        const loaded: IPlayStatsData = {
            ...emptyStats(),
            tracks: {
                "local:a": {
                    platform: "local",
                    id: "a",
                    title: "A",
                    artist: "",
                    playCount: 7,
                    totalSeconds: 140,
                    lastPlayedAt: FIXED_NOW,
                },
            },
            days: {
                "2020-01-01": { playCount: 1, totalSeconds: 10 },
                [TODAY]: { playCount: 2, totalSeconds: 20 },
            },
        };
        const h = makeHarness(loaded);
        await h.runtime.start();
        const data = h.runtime.getSnapshot();
        assert.equal(data.tracks["local:a"].playCount, 7);
        assert.equal(data.days["2020-01-01"], undefined, "400 天前被剪掉");
        assert.equal(data.days[TODAY].playCount, 2);
        assert.equal(h.changes.length, 1, "恢复后通知 UI 一次");
    });

    it("load 抛错时静默回退空统计", async () => {
        const h = makeHarness();
        // 覆盖 load 为抛错，验证 start 不冒泡
        const failing = createPlayStatsRuntime({
            onMusicChanged: () => () => undefined,
            onStateChanged: () => () => undefined,
            onProgress: () => () => undefined,
            load: async () => {
                throw new Error("db broken");
            },
            persist: () => undefined,
            now: () => FIXED_NOW,
            onChange: () => undefined,
            scheduleFlush: () => () => undefined,
            onVisibilityHidden: () => () => undefined,
        });
        await failing.start();
        assert.deepEqual(failing.getSnapshot(), emptyStats());
        void h;
    });
});
