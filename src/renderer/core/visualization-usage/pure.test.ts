/**
 * 可视化使用强度统计的纯逻辑契约。
 *
 * 约定要求 pure.ts 的每个具名值导出都在同名单测里被直接断言，
 * 因此这里逐个点名，不依赖「被其它函数间接调用」就算覆盖。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    DEFAULT_RECENT_DAYS,
    MAX_TRACKED_DAYS,
    SESSION_MAX_DURATION_MS,
    SESSION_MIN_DURATION_MS,
    USAGE_OCCASIONAL_MINUTES,
    USAGE_RARE_MINUTES,
    VISUALIZATION_USAGE_VERSION,
    applySession,
    computeSessionDuration,
    describeUsageLevel,
    emptyVisualizationUsage,
    recentDailyUsage,
    shouldCountSession,
    summarizeUsage,
    toDayKey,
    type IVisualizationUsageData,
    type VisualizationUsageLevel,
} from "./pure.ts";

describe("常量契约", () => {
    it("版本号明确，便于将来迁移", () => {
        assert.equal(VISUALIZATION_USAGE_VERSION, 1);
    });

    it("会话时长上下限固定", () => {
        assert.equal(SESSION_MIN_DURATION_MS, 1000);
        assert.equal(SESSION_MAX_DURATION_MS, 12 * 60 * 60 * 1000);
    });

    it("分档阈值固定（分钟）", () => {
        assert.equal(USAGE_RARE_MINUTES, 30);
        assert.equal(USAGE_OCCASIONAL_MINUTES, 300);
    });

    it("保留天数有上限，防 IDB 无限增长", () => {
        assert.equal(MAX_TRACKED_DAYS, 400);
    });
});

describe("toDayKey", () => {
    it("折成本地时区的自然日", () => {
        const t = new Date(2026, 0, 2, 3, 4, 5).getTime();
        assert.equal(toDayKey(t), "2026-01-02");
    });

    it("同一天的早晚时段归到同一个 key", () => {
        const a = new Date(2026, 5, 15, 0, 0, 1).getTime();
        const b = new Date(2026, 5, 15, 23, 59, 59).getTime();
        assert.equal(toDayKey(a), toDayKey(b));
    });

    it("非法时间戳返回空串", () => {
        assert.equal(toDayKey(0), "");
        assert.equal(toDayKey(-1), "");
        assert.equal(toDayKey(NaN), "");
    });
});

describe("computeSessionDuration", () => {
    it("正常会话返回真实时长", () => {
        assert.equal(
            computeSessionDuration({ startedAt: 1000, endedAt: 61_000 }),
            60_000,
        );
    });

    it("结束早于开始返回 0（时钟回拨 / 脏数据）", () => {
        assert.equal(
            computeSessionDuration({ startedAt: 61_000, endedAt: 1000 }),
            0,
        );
    });

    it("超过上限被钳制（「开着忘了关」不算长时间使用）", () => {
        const long = SESSION_MAX_DURATION_MS + 10 * 60 * 60 * 1000;
        assert.equal(
            computeSessionDuration({ startedAt: 1000, endedAt: long }),
            SESSION_MAX_DURATION_MS,
        );
    });

    it("非法输入返回 0，不产生 NaN", () => {
        assert.equal(
            computeSessionDuration({ startedAt: NaN, endedAt: 1000 }),
            0,
        );
        assert.equal(
            computeSessionDuration({ startedAt: 0, endedAt: 1000 }),
            0,
        );
        assert.equal(
            computeSessionDuration({ startedAt: 1000, endedAt: undefined as any }),
            0,
        );
    });
});

describe("shouldCountSession", () => {
    it("正常时长计入", () => {
        assert.equal(shouldCountSession(60_000), true);
    });

    it("短于下限不计入（误触 / 闪开）", () => {
        assert.equal(shouldCountSession(0), false);
        assert.equal(shouldCountSession(500), false);
        assert.equal(shouldCountSession(SESSION_MIN_DURATION_MS - 1), false);
    });

    it("恰好达到下限计入", () => {
        assert.equal(shouldCountSession(SESSION_MIN_DURATION_MS), true);
    });

    it("非法值不计入", () => {
        assert.equal(shouldCountSession(NaN), false);
        assert.equal(shouldCountSession(-1), false);
    });
});

describe("applySession", () => {
    const base = emptyVisualizationUsage();

    it("累计会话数与总时长", () => {
        const a = applySession(base, { startedAt: 1000, endedAt: 61_000 });
        assert.equal(a.totalSessions, 1);
        assert.equal(a.totalDurationMs, 60_000);
        // 第二次会话 1000 → 121000，时长 120000ms
        const b = applySession(a, { startedAt: 1000, endedAt: 121_000 });
        assert.equal(b.totalSessions, 2);
        assert.equal(b.totalDurationMs, 180_000);
    });

    it("按自然日分组", () => {
        const t1 = new Date(2026, 2, 1, 10, 0, 0).getTime();
        const t2 = new Date(2026, 2, 2, 10, 0, 0).getTime();
        let data = applySession(base, { startedAt: t1, endedAt: t1 + 60_000 });
        data = applySession(data, { startedAt: t2, endedAt: t2 + 60_000 });
        assert.equal(data.days["2026-03-01"].sessions, 1);
        assert.equal(data.days["2026-03-02"].sessions, 1);
        assert.equal(data.days["2026-03-01"].durationMs, 60_000);
    });

    it("不修改入参（纯函数）", () => {
        const input: IVisualizationUsageData = {
            ...emptyVisualizationUsage(),
            totalSessions: 5,
        };
        const snapshot = JSON.stringify(input);
        applySession(input, { startedAt: 1000, endedAt: 61_000 });
        assert.equal(JSON.stringify(input), snapshot);
    });

    it("过短会话不计入，但仍更新 updatedAt", () => {
        const t = new Date(2026, 2, 1, 10, 0, 0).getTime();
        const out = applySession(base, { startedAt: t, endedAt: t + 100 });
        assert.equal(out.totalSessions, 0);
        assert.equal(out.totalDurationMs, 0);
        assert.equal(out.updatedAt, t + 100);
    });

    it("非法会话被忽略", () => {
        const out = applySession(base, { startedAt: NaN, endedAt: 1000 });
        assert.equal(out.totalSessions, 0);
    });

    it("记录最近使用时间", () => {
        const t = new Date(2026, 2, 1, 10, 0, 0).getTime();
        const out = applySession(base, { startedAt: t, endedAt: t + 60_000 });
        assert.equal(out.lastUsedAt, t);
    });

    it("超出保留天数上限时丢弃最旧的天", () => {
        let data = emptyVisualizationUsage();
        // 造 MAX_TRACKED_DAYS + 5 天的数据
        for (let i = 0; i < MAX_TRACKED_DAYS + 5; i++) {
            const t = new Date(2020, 0, 1 + i).getTime();
            data = applySession(data, { startedAt: t, endedAt: t + 60_000 });
        }
        assert.equal(Object.keys(data.days).length, MAX_TRACKED_DAYS);
        // 最旧的一天应被丢掉
        assert.equal(data.days["2020-01-01"], undefined);
    });

    it("脏数据入参（null）不崩溃", () => {
        const out = applySession(null as any, { startedAt: 1000, endedAt: 61_000 });
        assert.equal(out.version, VISUALIZATION_USAGE_VERSION);
    });
});

describe("summarizeUsage", () => {
    const now = new Date(2026, 2, 10, 12, 0, 0).getTime();

    it("从未使用 → never", () => {
        const s = summarizeUsage(emptyVisualizationUsage(), now);
        assert.equal(s.level, "never");
        assert.equal(s.totalSessions, 0);
        assert.equal(s.daysSinceLastUse, -1);
    });

    it("累计 < 30 分钟 → rare", () => {
        const data = applySession(emptyVisualizationUsage(), {
            startedAt: now - 60_000,
            endedAt: now,
        });
        const s = summarizeUsage(data, now);
        assert.equal(s.level, "rare");
        assert.equal(s.totalDurationMinutes, 1);
    });

    it("累计 30 分钟 ~ 5 小时 → occasional", () => {
        const data = applySession(emptyVisualizationUsage(), {
            startedAt: now - 60 * 60 * 1000,
            endedAt: now,
        });
        assert.equal(summarizeUsage(data, now).level, "occasional");
    });

    it("累计 ≥ 5 小时 → frequent", () => {
        const data = applySession(emptyVisualizationUsage(), {
            startedAt: now - 6 * 60 * 60 * 1000,
            endedAt: now,
        });
        assert.equal(summarizeUsage(data, now).level, "frequent");
    });

    it("统计活跃天数与距上次使用天数", () => {
        const t = new Date(2026, 2, 1, 10, 0, 0).getTime();
        let data = applySession(emptyVisualizationUsage(), {
            startedAt: t,
            endedAt: t + 60_000,
        });
        data = applySession(data, {
            startedAt: new Date(2026, 2, 5, 10, 0, 0).getTime(),
            endedAt: new Date(2026, 2, 5, 10, 1, 0).getTime(),
        });
        const s = summarizeUsage(data, now);
        assert.equal(s.activeDays, 2);
        assert.ok(s.daysSinceLastUse >= 4);
    });

    it("脏数据入参不崩溃", () => {
        const s = summarizeUsage(null as any, now);
        assert.equal(s.level, "never");
        assert.equal(s.totalSessions, 0);
    });
});

describe("describeUsageLevel", () => {
    it("每个分档都有对应说明", () => {
        const levels: VisualizationUsageLevel[] = [
            "never",
            "rare",
            "occasional",
            "frequent",
        ];
        for (const l of levels) {
            assert.ok(describeUsageLevel(l).length > 0);
        }
        assert.match(describeUsageLevel("never"), /从未使用/);
    });
});

describe("recentDailyUsage", () => {
    const now = new Date(2026, 2, 2, 12, 0, 0).getTime();

    function sampleData(): IVisualizationUsageData {
        return {
            ...emptyVisualizationUsage(),
            days: {
                "2026-03-01": { sessions: 2, durationMs: 60_000 },
                "2026-03-02": { sessions: 1, durationMs: 240_000 },
            },
        };
    }

    it("默认窗口口径固定为 14 天", () => {
        assert.equal(DEFAULT_RECENT_DAYS, 14);
        assert.equal(recentDailyUsage(sampleData(), now, DEFAULT_RECENT_DAYS).length, 14);
    });

    it("返回 count 天、时间升序、最后一天是今天", () => {
        const days = recentDailyUsage(sampleData(), now, 3);
        assert.equal(days.length, 3);
        assert.deepEqual(
            days.map((d) => d.dayKey),
            ["2026-02-28", "2026-03-01", "2026-03-02"],
        );
    });

    it("跨月回推正确（2026 年 2 月只有 28 天）", () => {
        const days = recentDailyUsage(sampleData(), now, 4);
        assert.equal(days[0].dayKey, "2026-02-27");
    });

    it("有数据的天回填会话数与时长，没数据的天全零", () => {
        const days = recentDailyUsage(sampleData(), now, 3);
        assert.deepEqual(
            { ...days[0] },
            {
                dayKey: "2026-02-28",
                sessions: 0,
                durationMs: 0,
                durationMinutes: 0,
                intensity: 0,
            },
        );
        assert.equal(days[1].sessions, 2);
        assert.equal(days[1].durationMs, 60_000);
        assert.equal(days[1].durationMinutes, 1);
        assert.equal(days[2].durationMinutes, 4);
    });

    it("相对强度按窗口最大值归一化到 1~4，未使用为 0", () => {
        const days = recentDailyUsage(sampleData(), now, 3);
        assert.equal(days[0].intensity, 0);
        assert.equal(days[1].intensity, 1);
        assert.equal(days[2].intensity, 4);
    });

    it("窗口内没有任何使用时强度全为 0", () => {
        const days = recentDailyUsage(emptyVisualizationUsage(), now, 5);
        assert.ok(days.every((d) => d.intensity === 0 && d.sessions === 0));
    });

    it("count 为 0 / 负数 / 非数值时返回空数组", () => {
        assert.equal(recentDailyUsage(sampleData(), now, 0).length, 0);
        assert.equal(recentDailyUsage(sampleData(), now, -3).length, 0);
        assert.equal(recentDailyUsage(sampleData(), now, NaN).length, 0);
    });

    it("非法 now 不读时间源、不崩溃，仍返回定长全零序列", () => {
        const days = recentDailyUsage(sampleData(), 0, 3);
        assert.equal(days.length, 3);
        assert.ok(days.every((d) => d.sessions === 0 && d.durationMs === 0));
    });

    it("脏数据入参（null / 脏 days）不崩溃", () => {
        const a = recentDailyUsage(null as any, now, 3);
        assert.equal(a.length, 3);
        const b = recentDailyUsage(
            { ...emptyVisualizationUsage(), days: { "2026-03-02": { sessions: -5, durationMs: -1 } } } as any,
            now,
            2,
        );
        assert.equal(b[1].sessions, 0);
        assert.equal(b[1].durationMs, 0);
    });

    it("不修改入参（纯函数）", () => {
        const data = sampleData();
        const snapshot = JSON.stringify(data);
        recentDailyUsage(data, now, DEFAULT_RECENT_DAYS);
        assert.equal(JSON.stringify(data), snapshot);
    });
});
