/**
 * 阶段 1 隔离骨架纯逻辑的显式契约。
 *
 * 约定要求 pure.ts 的每个具名值导出都在同名单测里被直接断言
 * （见 scripts/verify-conventions.js 第 5 项），因此这里逐个点名，
 * 不依赖「被其它函数间接调用」就算覆盖。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    DSP_DEFAULT_ENABLED,
    DSP_GUARDRAILS,
    DSP_VERSION,
    canEnableDsp,
    clampGain,
    classifySource,
    decideGainEnvelope,
    formatDspDecision,
    type ICapabilityInput,
} from "./pure.ts";

const eligible: ICapabilityInput = {
    sourceClass: "local",
    featureEnabled: true,
    visualizationActive: false,
    audioContextAvailable: true,
    elementOwned: false,
    desktopOnly: true,
};

describe("常量契约", () => {
    it("版本与默认开关锁定为最保守值", () => {
        assert.equal(DSP_VERSION, 1);
        assert.equal(DSP_DEFAULT_ENABLED, false);
    });

    it("七条硬规则全部留存且可枚举", () => {
        assert.equal(DSP_GUARDRAILS.length, 7);
        assert.match(DSP_GUARDRAILS[0], /独立目录/);
        assert.match(DSP_GUARDRAILS[4], /crossOrigin/);
        assert.match(DSP_GUARDRAILS[6], /互斥/);
    });
});

describe("classifySource", () => {
    it("本地文件优先判为 local", () => {
        assert.equal(classifySource("https://a.test", "https://b.test", true), "local");
        assert.equal(classifySource("", "", true), "local");
    });

    it("origin 缺失 / 不透明一律判 unknown（最坏情况直通）", () => {
        assert.equal(classifySource("", "https://page.test", false), "unknown");
        assert.equal(classifySource("https://a.test", "", false), "unknown");
        assert.equal(classifySource("null", "https://page.test", false), "unknown");
        assert.equal(
            classifySource("about:blank", "https://page.test", false),
            "unknown",
        );
    });

    it("同源判定忽略尾斜杠与大小写差异", () => {
        assert.equal(
            classifySource("HTTPS://Page.TEST/", "https://page.test", false),
            "same-origin",
        );
    });

    it("不同 origin 判为 cross-origin", () => {
        assert.equal(
            classifySource("https://cdn.test", "https://page.test", false),
            "cross-origin",
        );
    });
});

describe("clampGain", () => {
    it("合法值原样保留，超过 1 钳到 1", () => {
        assert.equal(clampGain(0.5), 0.5);
        assert.equal(clampGain(1), 1);
        assert.equal(clampGain(2), 1);
        assert.equal(clampGain("0.25"), 0.25);
    });

    it("非有限数 / 负数 / 空值一律归 0", () => {
        assert.equal(clampGain(0), 0);
        assert.equal(clampGain(-0.5), 0);
        assert.equal(clampGain(Number.NaN), 0);
        assert.equal(clampGain(Number.POSITIVE_INFINITY), 0);
        assert.equal(clampGain(null), 0);
        assert.equal(clampGain(undefined), 0);
    });
});

describe("canEnableDsp", () => {
    it("四条能力位 + 开关 + 桌面全满足才 allow", () => {
        assert.deepEqual(canEnableDsp(eligible), {
            decision: "allow",
            reason: "allowed",
        });
        assert.deepEqual(
            canEnableDsp({ ...eligible, sourceClass: "same-origin" }),
            { decision: "allow", reason: "allowed" },
        );
    });

    it("逐条否定都返回 passthrough 且给出稳定短码", () => {
        const cases: Array<[Partial<ICapabilityInput>, string]> = [
            [{ featureEnabled: false }, "feature-disabled"],
            [{ desktopOnly: false }, "non-desktop"],
            [{ sourceClass: "unknown" }, "source-unknown"],
            [{ sourceClass: "cross-origin" }, "cross-origin"],
            [{ visualizationActive: true }, "visualization-active"],
            [{ audioContextAvailable: false }, "audio-context-unavailable"],
            [{ elementOwned: true }, "element-owned"],
        ];
        for (const [patch, reason] of cases) {
            const result = canEnableDsp({ ...eligible, ...patch });
            assert.equal(result.decision, "passthrough", reason);
            assert.equal(result.reason, reason);
        }
    });

    it("多个条件同时不满足时按优先级只报第一条", () => {
        assert.equal(
            canEnableDsp({ ...eligible, featureEnabled: false, elementOwned: true })
                .reason,
            "feature-disabled",
        );
    });

    it("跨域优先于可视化活跃被报出，保证降级原因稳定", () => {
        assert.equal(
            canEnableDsp({
                ...eligible,
                sourceClass: "cross-origin",
                visualizationActive: true,
            }).reason,
            "cross-origin",
        );
    });
});

describe("decideGainEnvelope", () => {
    it("起点 / 中点 / 终点按线性交错，主元素只复算不被写", () => {
        assert.deepEqual(decideGainEnvelope(1, 1, 0, 10), {
            primary: 1,
            secondary: 0,
        });
        assert.deepEqual(decideGainEnvelope(1, 1, 5, 10), {
            primary: 0.5,
            secondary: 0.5,
        });
        assert.deepEqual(decideGainEnvelope(1, 1, 10, 10), {
            primary: 0,
            secondary: 1,
        });
    });

    it("复算 F1 的全局音量 × 本地增益，且结果钳在 [0,1]", () => {
        const env = decideGainEnvelope(0.8, 0.5, 5, 10);
        assert.equal(env.primary, 0.2);
        assert.equal(env.secondary, 0.2);
        assert.ok(env.primary >= 0 && env.primary <= 1);
        assert.ok(env.secondary >= 0 && env.secondary <= 1);
    });

    it("fadeSeconds 非法 / 进度超界时安全收敛，不产生 NaN", () => {
        assert.deepEqual(decideGainEnvelope(0.6, 1, 3, 0), {
            primary: 0,
            secondary: 0.6,
        });
        assert.deepEqual(decideGainEnvelope(0.6, 1, 99, 10), {
            primary: 0,
            secondary: 0.6,
        });
        assert.deepEqual(decideGainEnvelope(0.6, 1, Number.NaN, 10), {
            primary: 0,
            secondary: 0.6,
        });
    });

    it("纯函数：不修改任何入参（这里都是标量，额外验证可重复）", () => {
        const a = decideGainEnvelope(0.7, 0.9, 2, 8);
        const b = decideGainEnvelope(0.7, 0.9, 2, 8);
        assert.deepEqual(a, b);
    });
});

describe("formatDspDecision", () => {
    it("文本含版本、决策与短码，且不含音源信息", () => {
        const text = formatDspDecision(canEnableDsp(eligible));
        assert.match(text, /\[audio-dsp\] v1 allow \(allowed\)/);
        const passthrough = formatDspDecision({
            decision: "passthrough",
            reason: "cross-origin",
        });
        assert.match(passthrough, /passthrough \(cross-origin\)/);
        assert.equal(passthrough.includes("https://"), false);
    });
});
