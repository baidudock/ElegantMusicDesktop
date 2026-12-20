/**
 * 阶段 2 crossfade 纯逻辑的显式契约。
 *
 * 约定要求 pure.ts 的每个具名值导出都在同名单测里被直接断言，
 * 因此这里逐个点名，不依赖「被其它函数间接调用」就算覆盖。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    CROSSFADE_HANDOFF_TOLERANCE,
    CROSSFADE_MAX_ENVELOPE_STEP,
    CROSSFADE_MIN_DURATION,
    CROSSFADE_SECONDS,
    canActivateSilentHandoff,
    canCompleteCrossfadeHandoff,
    canStartCrossfade,
    crossfadeEnvelopeStep,
    decideContinuationOffset,
    decideCrossfadeGains,
    decideCrossfadeGainsAt,
    decideSeekOffset,
    formatCrossfadeGate,
    getFadeProgress,
    isInFadeWindow,
    type ICrossfadeGateInput,
} from "./crossfade.pure.ts";

const eligible: ICrossfadeGateInput = {
    featureEnabled: true,
    desktopOnly: true,
    visualizationActive: false,
    primaryLocalFile: true,
    nextLocalFile: true,
    nextUrlReady: true,
    duration: 180,
};

describe("常量契约", () => {
    it("交叉时长固定 3 秒，最小标称时长留足余量", () => {
        assert.equal(CROSSFADE_SECONDS, 3);
        assert.equal(CROSSFADE_MIN_DURATION, 8);
        assert.ok(CROSSFADE_MIN_DURATION > CROSSFADE_SECONDS);
    });
});

describe("canStartCrossfade 白名单", () => {
    it("全部条件满足才放行", () => {
        assert.deepEqual(canStartCrossfade(eligible), {
            allowed: true,
            reason: "allowed",
        });
    });

    it("开关关闭 / 非桌面 立即直通", () => {
        assert.equal(canStartCrossfade({ ...eligible, featureEnabled: false }).reason, "feature-disabled");
        assert.equal(canStartCrossfade({ ...eligible, desktopOnly: false }).reason, "non-desktop");
    });

    it("可视化活跃直通（C1 互斥）", () => {
        assert.equal(canStartCrossfade({ ...eligible, visualizationActive: true }).reason, "visualization-active");
    });

    it("非本地 file: / 下一首非本地 / URL 未就绪 直通", () => {
        assert.equal(canStartCrossfade({ ...eligible, primaryLocalFile: false }).reason, "primary-not-local");
        assert.equal(canStartCrossfade({ ...eligible, nextLocalFile: false }).reason, "next-not-local");
        assert.equal(canStartCrossfade({ ...eligible, nextUrlReady: false }).reason, "next-url-missing");
    });

    it("时长未知 / 太短 直通", () => {
        assert.equal(canStartCrossfade({ ...eligible, duration: NaN }).reason, "duration-unknown");
        assert.equal(canStartCrossfade({ ...eligible, duration: 0 }).reason, "duration-unknown");
        assert.equal(canStartCrossfade({ ...eligible, duration: 3 }).reason, "track-too-short");
        assert.equal(canStartCrossfade({ ...eligible, duration: CROSSFADE_MIN_DURATION }).allowed, true);
    });

    it("reason 顺序即优先级：多个不满足时返回第一个", () => {
        assert.equal(
            canStartCrossfade({
                featureEnabled: false,
                desktopOnly: false,
                visualizationActive: true,
                primaryLocalFile: false,
                nextLocalFile: false,
                nextUrlReady: false,
                duration: 1,
            }).reason,
            "feature-disabled",
        );
    });

    it("下一首是本地文件但 URL 未就绪 → 必须报 next-url-missing（回归防护）", () => {
        // 回归：装配层曾把 nextLocalFile 与 nextUrlReady 绑定成同值，
        // 导致这里命中 next-not-local，预取分支永不触发，交叉永远不启动。
        // 「是否已下载完整」与「异步预取是否返回」是两个独立事实，
        // 必须能分别表达，否则预取 → 启动的链路会死锁。
        assert.equal(
            canStartCrossfade({ ...eligible, nextLocalFile: true, nextUrlReady: false }).reason,
            "next-url-missing",
        );
    });
});

describe("isInFadeWindow", () => {
    it("剩余时间落入窗口才进入", () => {
        assert.equal(isInFadeWindow(177, 180, 3), true); // 剩 3 秒 → 边界内
        assert.equal(isInFadeWindow(178.5, 180, 3), true); // 剩 1.5 秒
        assert.equal(isInFadeWindow(176.5, 180, 3), false); // 剩 3.5 秒 → 边界外
    });

    it("窗口外（剩太多 / 已播完）不进入", () => {
        assert.equal(isInFadeWindow(176, 180, 3), false); // 剩 4 秒
        assert.equal(isInFadeWindow(100, 180, 3), false);
        assert.equal(isInFadeWindow(180, 180, 3), false);
        assert.equal(isInFadeWindow(181, 180, 3), false);
    });

    it("非法输入（NaN / 负时长 / 负进度 / 非法 fade）一律不进入", () => {
        assert.equal(isInFadeWindow(NaN, 180, 3), false);
        assert.equal(isInFadeWindow(10, 0, 3), false);
        assert.equal(isInFadeWindow(-1, 180, 3), false);
        assert.equal(isInFadeWindow(178, 180, 0), false);
        assert.equal(isInFadeWindow(178, 180, NaN), false);
    });
});

describe("getFadeProgress", () => {
    it("剩余 fadeSeconds 为 0，剩余 0 为 1，中间线性", () => {
        assert.equal(getFadeProgress(177, 180, 3), 0);
        assert.equal(getFadeProgress(178.5, 180, 3), 0.5);
        assert.equal(getFadeProgress(180, 180, 3), 1);
    });

    it("超出窗口的进度被钳到 [0, 1]", () => {
        assert.equal(getFadeProgress(100, 180, 3), 0); // 剩 80 秒，尚未进窗口 → clamp 到 0
        assert.equal(getFadeProgress(181, 180, 3), 1); // 已越界 → clamp 到 1
    });

    it("非法输入钳到 0，不产生 NaN", () => {
        assert.equal(getFadeProgress(NaN, 180, 3), 0);
        assert.equal(getFadeProgress(178, 180, 0), 0);
        assert.equal(getFadeProgress(178, NaN, 3), 0);
    });
});

describe("decideCrossfadeGains", () => {
    it("交叉起点：主元素满音量、第二元素静音", () => {
        assert.deepEqual(decideCrossfadeGains(0.8, 1, 0), {
            primary: 0.8,
            secondary: 0,
        });
    });

    it("交叉中点：两路各半，总和为 base", () => {
        const gains = decideCrossfadeGains(0.8, 0.5, 0.5);
        assert.equal(gains.primary, 0.2);
        assert.equal(gains.secondary, 0.2);
    });

    it("交叉终点：主元素静音、第二元素满音量", () => {
        assert.deepEqual(decideCrossfadeGains(1, 1, 1), {
            primary: 0,
            secondary: 1,
        });
    });

    it("base 恒为 userVolume × localGain，钳到 [0, 1]", () => {
        assert.deepEqual(decideCrossfadeGains(2, 2, 0), { primary: 1, secondary: 0 });
        assert.deepEqual(decideCrossfadeGains(-1, 1, 1), { primary: 0, secondary: 0 });
    });

    it("小数保留 3 位，避免浮点噪声触发 volumechange 误判", () => {
        const gains = decideCrossfadeGains(1, 1, 0.3333);
        assert.equal(gains.secondary, 0.333);
        assert.equal(gains.primary, 0.667);
    });
});

describe("decideSeekOffset", () => {
    it("时长足够时跳过已淡入的 3 秒，避免下一首前 3 秒重播", () => {
        assert.equal(decideSeekOffset(3, 180), 3);
    });

    it("下一首时长不足以跳过时退回首帧，宁可极短落差也不重复", () => {
        assert.equal(decideSeekOffset(3, 3), 0);
        assert.equal(decideSeekOffset(3, 3.4), 0);
        assert.equal(decideSeekOffset(3, 3.6), 3); // > 3 + 0.5
    });

    it("非法输入退回首帧，不产生 NaN", () => {
        assert.equal(decideSeekOffset(NaN, 180), 0);
        assert.equal(decideSeekOffset(3, 0), 0);
        assert.equal(decideSeekOffset(0, 180), 0);
    });
});

describe("decideContinuationOffset（按第二元素实际播放进度接续）", () => {
    it("以第二元素实际播到的秒数为接续位置", () => {
        // 回归：曾按「下一首标称时长」推算，而本地音乐项没有 duration 字段，
        // 恒得 0 → 主元素从头重播下一首前几秒，交叉淡化的听感优势被抵消。
        assert.equal(decideContinuationOffset(2.446), 2.446);
    });

    it("保留 3 位小数，与音量包络同一精度口径", () => {
        assert.equal(decideContinuationOffset(2.446023), 2.446);
        assert.equal(decideContinuationOffset(1.0005), 1.001);
    });

    it("进度非法 / 为 0 时退回首帧（宁可极短静音也不重复内容）", () => {
        assert.equal(decideContinuationOffset(0), 0);
        assert.equal(decideContinuationOffset(NaN), 0);
        assert.equal(decideContinuationOffset(-1), 0);
        assert.equal(decideContinuationOffset(undefined as any), 0);
    });
});

describe("formatCrossfadeGate", () => {
    it("放行与直通都输出稳定短码，不含音源信息", () => {
        assert.equal(
            formatCrossfadeGate({ allowed: true, reason: "allowed" }),
            "[crossfade] allow (allowed)",
        );
        assert.equal(
            formatCrossfadeGate({ allowed: false, reason: "cross-origin" as any }),
            "[crossfade] passthrough (cross-origin)",
        );
    });
});

describe("包络连续性契约（B19：包络必须高频推进）", () => {
    it("阈值 0.02 是 rAF(~16ms) 与 ontimeupdate(~265ms) 的分界", () => {
        assert.equal(CROSSFADE_MAX_ENVELOPE_STEP, 0.02);
        assert.ok(crossfadeEnvelopeStep(16) < CROSSFADE_MAX_ENVELOPE_STEP);
        assert.ok(crossfadeEnvelopeStep(265) > CROSSFADE_MAX_ENVELOPE_STEP);
    });

    it("包络循环实际间隔 33ms（30Hz）的步进仍在阈值内——唤醒减半的契约依据", () => {
        // track-player 的包络循环 2026-12-17 从 16ms 调到 33ms：
        // 16ms 步进 ≈ 0.0053 有 4 倍冗余，33ms 步进 ≈ 0.011 仍有约 2 倍冗余。
        // 这里把「33ms 在阈值内」固化为契约，防止未来有人调回更慢的间隔。
        assert.ok(
            crossfadeEnvelopeStep(33) < CROSSFADE_MAX_ENVELOPE_STEP,
            `33ms 步进 ${crossfadeEnvelopeStep(33)} 不应超过 ${CROSSFADE_MAX_ENVELOPE_STEP}`,
        );
        // 阈值语义：60ms 间隔是分界点（0.02 = 60/3000）
        assert.ok(Math.abs(crossfadeEnvelopeStep(60) - 0.02) < 1e-9);
    });

    it("crossfadeEnvelopeStep：间隔越大步进越大，非法输入归 0，越界钳到 1", () => {
        assert.ok(Math.abs(crossfadeEnvelopeStep(16, 3) - 16 / 3000) < 1e-9);
        assert.ok(Math.abs(crossfadeEnvelopeStep(265, 3) - 265 / 3000) < 1e-9);
        assert.equal(crossfadeEnvelopeStep(-1), 0);
        assert.equal(crossfadeEnvelopeStep(Number.NaN), 0);
        assert.equal(crossfadeEnvelopeStep(16, 0), 0);
        assert.equal(crossfadeEnvelopeStep(99999, 3), 1);
    });

    it("rAF(~16ms) 采样：相邻增益步进全部低于阈值，包络连续", () => {
        const duration = 30;
        const stepS = 0.016;
        let prev = decideCrossfadeGainsAt(duration - CROSSFADE_SECONDS, duration);
        let maxStep = 0;
        for (
            let t = duration - CROSSFADE_SECONDS + stepS;
            t <= duration;
            t += stepS
        ) {
            const cur = decideCrossfadeGainsAt(t, duration);
            maxStep = Math.max(maxStep, Math.abs(cur.secondary - prev.secondary));
            prev = cur;
        }
        assert.ok(maxStep > 0);
        assert.ok(
            maxStep <= CROSSFADE_MAX_ENVELOPE_STEP,
            `rAF 采样最大步进 ${maxStep} 不应超过 ${CROSSFADE_MAX_ENVELOPE_STEP}`,
        );
    });

    it("ontimeupdate(~265ms) 采样：步进远超阈值，正是 B19 的台阶", () => {
        const duration = 30;
        const stepS = 0.265;
        let prev = decideCrossfadeGainsAt(duration - CROSSFADE_SECONDS, duration);
        let maxStep = 0;
        for (
            let t = duration - CROSSFADE_SECONDS + stepS;
            t <= duration;
            t += stepS
        ) {
            const cur = decideCrossfadeGainsAt(t, duration);
            maxStep = Math.max(maxStep, Math.abs(cur.secondary - prev.secondary));
            prev = cur;
        }
        assert.ok(
            maxStep > CROSSFADE_MAX_ENVELOPE_STEP,
            `ontimeupdate 采样最大步进 ${maxStep} 应被判为台阶`,
        );
    });

    it("decideCrossfadeGainsAt 与分步调用等价，窗口外钳到两端点", () => {
        const d = 30;
        assert.deepEqual(
            decideCrossfadeGainsAt(28.5, d, 3),
            decideCrossfadeGains(1, 1, getFadeProgress(28.5, d, 3)),
        );
        assert.deepEqual(decideCrossfadeGainsAt(0, d, 3), {
            primary: 1,
            secondary: 0,
        });
        assert.deepEqual(decideCrossfadeGainsAt(30, d, 3), {
            primary: 0,
            secondary: 1,
        });
    });

    it("fadeSeconds 按实际剩余时间缩短时，包络仍从 0 平滑到 1（无启动瞬态）", () => {
        const d = 30;
        // 预取是异步的：拿到下一首 URL 时窗口常已走掉一截，剩余 2.4 秒
        const start = 27.6;
        const fade = d - start;
        assert.deepEqual(decideCrossfadeGainsAt(start, d, fade), {
            primary: 1,
            secondary: 0,
        });
        assert.deepEqual(decideCrossfadeGainsAt(d, d, fade), {
            primary: 0,
            secondary: 1,
        });
        assert.deepEqual(decideCrossfadeGainsAt(start + fade / 2, d, fade), {
            primary: 0.5,
            secondary: 0.5,
        });
        // 反证：若仍按固定 3 秒归一化，启动瞬间 p 直接跳到 0.2
        // （主元素音量从 1 突降，这就是另一种台阶）
        assert.equal(decideCrossfadeGainsAt(start, d, 3).secondary, 0.2);
    });
});

describe("canCompleteCrossfadeHandoff：交接静音（缺陷 2）的收口判定", () => {
    const ready = {
        handoffPending: true,
        hasNewSource: true,
        isPlaying: true,
        currentTime: 2.4,
        seekTarget: 2.4,
    };

    it("默认常量与就绪场景", () => {
        assert.equal(CROSSFADE_HANDOFF_TOLERANCE, 0.08);
        assert.equal(canCompleteCrossfadeHandoff(ready), true);
    });

    it("非交接态直接不完成", () => {
        assert.equal(canCompleteCrossfadeHandoff({ ...ready, handoffPending: false }), false);
    });

    it("主元素未换源时不完成（否则会摘掉唯一出声的次元素）", () => {
        assert.equal(canCompleteCrossfadeHandoff({ ...ready, hasNewSource: false }), false);
    });

    it("主元素尚未真正起播（ended/paused）时不完成", () => {
        assert.equal(canCompleteCrossfadeHandoff({ ...ready, isPlaying: false }), false);
    });

    it("播放位置未到接续点时不完成（避免残留上一首开头）", () => {
        assert.equal(
            canCompleteCrossfadeHandoff({ ...ready, currentTime: 2.4 - 0.2, seekTarget: 2.4 }),
            false,
        );
        // 边界：容差内算就绪
        assert.equal(
            canCompleteCrossfadeHandoff({
                ...ready,
                currentTime: 2.4 - CROSSFADE_HANDOFF_TOLERANCE,
            }),
            true,
        );
    });

    it("seekTarget 为 0（无接续位置）时按位置非负判定", () => {
        assert.equal(
            canCompleteCrossfadeHandoff({ ...ready, currentTime: 0, seekTarget: 0 }),
            true,
        );
    });

    it("非法时间值不完成（NaN / Infinity）", () => {
        assert.equal(
            canCompleteCrossfadeHandoff({ ...ready, currentTime: NaN }),
            false,
        );
        assert.equal(
            canCompleteCrossfadeHandoff({ ...ready, seekTarget: Infinity }),
            false,
        );
    });

    it("四个条件逐个破坏都要挡住 —— 防止漏判造成静音", () => {
        const cases = [
            { ...ready, handoffPending: false },
            { ...ready, hasNewSource: false },
            { ...ready, isPlaying: false },
            { ...ready, currentTime: ready.seekTarget - 1 },
        ];
        for (const c of cases) {
            assert.equal(canCompleteCrossfadeHandoff(c), false);
        }
    });
});

describe("canActivateSilentHandoff（关闭态静默预交接的接管就绪判定）", () => {
    const ready = {
        silentMode: true,
        hasSecondary: true,
        readyState: 3, // HAVE_FUTURE_DATA
        networkState: 2, // NETWORK_LOADING
    };

    it("就绪时允许接管", () => {
        assert.equal(canActivateSilentHandoff(ready), true);
    });

    it("readyState 更高（HAVE_ENOUGH_DATA）也允许", () => {
        assert.equal(canActivateSilentHandoff({ ...ready, readyState: 4 }), true);
    });

    it("非静默模式 / 无第二元素都不允许", () => {
        assert.equal(canActivateSilentHandoff({ ...ready, silentMode: false }), false);
        assert.equal(canActivateSilentHandoff({ ...ready, hasSecondary: false }), false);
    });

    it("readyState 不足 3（还没缓冲到可起播）不允许", () => {
        for (const rs of [0, 1, 2, NaN, -1]) {
            assert.equal(canActivateSilentHandoff({ ...ready, readyState: rs }), false);
        }
    });

    it("networkState=3（NETWORK_NO_SOURCE，加载失败）不允许", () => {
        assert.equal(canActivateSilentHandoff({ ...ready, networkState: 3 }), false);
    });

    it("缺字段按未就绪处理，不抛异常", () => {
        assert.equal(canActivateSilentHandoff({} as never), false);
    });
});
