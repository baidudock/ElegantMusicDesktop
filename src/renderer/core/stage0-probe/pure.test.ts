/**
 * 阶段 0 只读探针 pure.ts 的契约单测。
 *
 * verify:conventions 第 5 项要求每个具名值导出都被直接断言，这里逐个覆盖：
 * PROBE_VERSION / READABILITY_CHECKS / summarizeStats / buildProbeReport /
 * judgeReadability / formatProbeReport。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    PROBE_VERSION,
    READABILITY_CHECKS,
    buildProbeReport,
    formatProbeReport,
    judgeReadability,
    summarizeStats,
    type IProbeEnv,
    type IProbePlayer,
    type IProbeRaw,
} from "./pure.ts";

// 仅用于构造 fixture 的本地形状（不 import 装配层，保持 pure 单测零依赖）
type IFixtureEnv = IProbeEnv;
type IFixturePlayer = IProbePlayer;

const env: IFixtureEnv = {
    sourceOrigin: "https://example.test",
    hasAudioElement: true,
    crossOrigin: null,
    captureStreamSupported: true,
    visualizationEnabled: false,
    audioContextCount: 2,
    mediaResourceTimeline: [120, 340],
};

const player: IFixturePlayer = {
    reachable: true,
    hasCurrentMusic: true,
    currentTime: 12,
    duration: 200,
    playerState: 1,
};

const validStats = {
    version: PROBE_VERSION,
    updatedAt: 1000,
    tracks: { "local:a": { totalSeconds: 20 } },
    days: { "2026-12-06": { totalSeconds: 20, playCount: 1 } },
};

function raw(overrides: Partial<IProbeRaw> = {}): IProbeRaw {
    return {
        bridgeMounted: true,
        statsSnapshot: validStats,
        persisted: validStats,
        persistenceOk: true,
        player,
        env,
        zeroAudioTouch: true,
        sampledAt: 123456,
        ...overrides,
    };
}

describe("PROBE_VERSION / READABILITY_CHECKS 常量契约", () => {
    it("版本为 1，检查项顺序与实现一致", () => {
        assert.equal(PROBE_VERSION, 1);
        assert.deepEqual([...READABILITY_CHECKS], [
            "bridgeMounted",
            "statsSnapshotValid",
            "playerReadonlyReachable",
            "persistenceChannelOk",
            "zeroAudioTouch",
        ]);
    });
});

describe("summarizeStats", () => {
    it("合法快照：版本、曲目数、天数、updatedAt、按日累计秒数", () => {
        assert.deepEqual(summarizeStats(validStats), {
            valid: true,
            version: 1,
            trackCount: 1,
            dayCount: 1,
            updatedAt: 1000,
            totalSeconds: 20,
        });
    });

    it("多天累计并四舍五入到 2 位", () => {
        const s = summarizeStats({
            version: 1,
            updatedAt: 5,
            tracks: {},
            days: {
                a: { totalSeconds: 1.234 },
                b: { totalSeconds: 2.345 },
                c: { totalSeconds: "not-a-number" },
            },
        });
        assert.equal(s.valid, true);
        assert.equal(s.dayCount, 3);
        assert.equal(s.totalSeconds, 3.58);
    });

    it("null / 数组 / 字符串 / 缺字段一律容错为 invalid", () => {
        for (const bad of [null, undefined, [], "x", 42, {}, { version: 1 }]) {
            assert.equal(summarizeStats(bad).valid, false, `应失效：${String(bad)}`);
        }
        assert.equal(summarizeStats(null).trackCount, 0);
        assert.equal(summarizeStats({ version: 0, tracks: {}, days: {} }).valid, false);
    });

    it("不修改输入对象", () => {
        const input = JSON.parse(JSON.stringify(validStats));
        const snapshot = JSON.stringify(input);
        summarizeStats(input);
        assert.equal(JSON.stringify(input), snapshot);
    });
});

describe("buildProbeReport", () => {
    it("五项检查全通过，并带出环境基线与历史标记", () => {
        const report = buildProbeReport(raw());
        assert.equal(report.version, 1);
        assert.equal(report.sampledAt, 123456);
        assert.equal(report.checks.length, 5);
        assert.deepEqual(
            report.checks.map((c) => c.key),
            [...READABILITY_CHECKS],
        );
        assert.ok(report.checks.every((c) => c.ok));
        assert.equal(report.hasPersistedHistory, true);
        assert.deepEqual(report.env, env);
        assert.deepEqual(report.player, player);
    });

    it("桥未挂载 / 快照非法 / getters 不可达 / IDB 异常 / 触碰音频 分别判失败", () => {
        const cases: Array<[Partial<IProbeRaw>, string]> = [
            [{ bridgeMounted: false }, "bridgeMounted"],
            [{ statsSnapshot: null }, "statsSnapshotValid"],
            [
                {
                    player: {
                        reachable: false,
                        hasCurrentMusic: false,
                        currentTime: 0,
                        duration: 0,
                        playerState: 0,
                    },
                },
                "playerReadonlyReachable",
            ],
            [{ persistenceOk: false }, "persistenceChannelOk"],
            [{ zeroAudioTouch: false }, "zeroAudioTouch"],
        ];
        for (const [overrides, failedKey] of cases) {
            const report = buildProbeReport(raw(overrides));
            const failed = report.checks.filter((c) => !c.ok).map((c) => c.key);
            assert.deepEqual(failed, [failedKey]);
        }
    });

    it("currentTime 为 NaN 时播放器可达性判失败", () => {
        const report = buildProbeReport(
            raw({
                player: {
                    reachable: true,
                    hasCurrentMusic: false,
                    currentTime: Number.NaN,
                    duration: 200,
                    playerState: 1,
                },
            }),
        );
        assert.equal(
            report.checks.find((c) => c.key === "playerReadonlyReachable")?.ok,
            false,
        );
    });

    it("duration=Infinity（真机启动未加载音源）不算不可达，但列入 caveats", () => {
        const report = buildProbeReport(
            raw({
                player: {
                    reachable: true,
                    hasCurrentMusic: true,
                    currentTime: 0,
                    duration: Number.POSITIVE_INFINITY,
                    playerState: 0,
                },
            }),
        );
        assert.equal(
            report.checks.find((c) => c.key === "playerReadonlyReachable")?.ok,
            true,
        );
        assert.match(
            report.checks.find((c) => c.key === "playerReadonlyReachable")?.detail ?? "",
            /时长未知/,
        );
        const verdict = judgeReadability(report);
        assert.equal(verdict.readable, true);
        assert.ok(verdict.caveats.some((c) => /duration 非有限数/.test(c)));
    });

    it("duration=NaN 时播放器可达性判失败", () => {
        const report = buildProbeReport(
            raw({
                player: {
                    reachable: true,
                    hasCurrentMusic: false,
                    currentTime: 0,
                    duration: Number.NaN,
                    playerState: 1,
                },
            }),
        );
        assert.equal(
            report.checks.find((c) => c.key === "playerReadonlyReachable")?.ok,
            false,
        );
    });

    it("IndexedDB 无历史数据时 hasPersistedHistory=false，但检查项仍可全通过", () => {
        const report = buildProbeReport(raw({ persisted: null }));
        assert.equal(report.hasPersistedHistory, false);
        assert.ok(report.checks.every((c) => c.ok));
    });

    it("IndexedDB 里是坏数据也算有历史（只标记存在，不误判链路上报）", () => {
        const report = buildProbeReport(raw({ persisted: { junk: 1 } }));
        assert.equal(report.hasPersistedHistory, true);
    });
});

describe("judgeReadability", () => {
    it("全通过 → readable=true，observedRealPlayback 随历史数据变化", () => {
        const v = judgeReadability(buildProbeReport(raw()));
        assert.equal(v.readable, true);
        assert.deepEqual(v.failed, []);
        assert.equal(v.passed.length, 5);
        assert.equal(v.observedRealPlayback, true);
    });

    it("任一检查失败 → readable=false 且精确列出失败项", () => {
        const report = buildProbeReport(
            raw({ bridgeMounted: false, persistenceOk: false }),
        );
        const v = judgeReadability(report);
        assert.equal(v.readable, false);
        assert.deepEqual(v.failed, ["bridgeMounted", "persistenceChannelOk"]);
        assert.deepEqual(v.passed, [
            "statsSnapshotValid",
            "playerReadonlyReachable",
            "zeroAudioTouch",
        ]);
    });

    it("无历史数据 / AudioContext 不可用 / 无媒体时序时给出三条诚实 caveats", () => {
        const report = buildProbeReport(
            raw({
                persisted: null,
                env: {
                    ...env,
                    audioContextCount: null,
                    mediaResourceTimeline: [],
                },
            }),
        );
        const v = judgeReadability(report);
        assert.equal(v.observedRealPlayback, false);
        assert.equal(v.caveats.length, 3);
        assert.match(v.caveats[0], /IndexedDB 暂无历史播放数据/);
        assert.match(v.caveats[1], /AudioContext 数量/);
        assert.match(v.caveats[2], /媒体资源加载时序/);
    });

    it("环境齐备且无历史时只有一条 caveat", () => {
        const v = judgeReadability(buildProbeReport(raw({ persisted: null })));
        assert.equal(v.caveats.length, 1);
    });
});

describe("formatProbeReport", () => {
    it("包含结论、五项逐项、播放器与音源基线", () => {
        const report = buildProbeReport(raw());
        const text = formatProbeReport(report, judgeReadability(report));
        assert.match(text, /阶段 0 只读探针报告/);
        assert.match(text, /播放统计真能读/);
        assert.match(text, /✓ bridgeMounted/);
        assert.match(text, /origin=https:\/\/example.test/);
        assert.match(text, /audioContexts=2/);
        assert.match(text, /历史播放数据\s+: 有/);
    });

    it("失败时结论标记为未打通，并打印 caveats", () => {
        const report = buildProbeReport(
            raw({ bridgeMounted: false, persisted: null }),
        );
        const text = formatProbeReport(report, judgeReadability(report));
        assert.match(text, /读数链路未完全打通/);
        assert.match(text, /✗ bridgeMounted/);
        assert.match(text, /未覆盖 \/ 提示/);
        assert.match(text, /需在有音源的真机人工复跑/);
    });
});
