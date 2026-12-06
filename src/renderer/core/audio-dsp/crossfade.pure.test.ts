/**
 * 阶段 2 crossfade 纯逻辑的显式契约。
 *
 * 约定要求 pure.ts 的每个具名值导出都在同名单测里被直接断言，
 * 因此这里逐个点名，不依赖「被其它函数间接调用」就算覆盖。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    CROSSFADE_MIN_DURATION,
    CROSSFADE_SECONDS,
    canStartCrossfade,
    decideContinuationOffset,
    decideCrossfadeGains,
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
