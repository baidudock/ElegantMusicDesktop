import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    AB_LOOP_COOLDOWN_MS,
    AB_LOOP_END_MARGIN,
    AB_LOOP_MIN_SPAN,
    AB_LOOP_TOLERANCE,
    advancePhase,
    clampPoint,
    emptyAbLoopState,
    formatPoint,
    markLooped,
    normalizeRange,
    shouldSeekBack,
    type AbLoopPhase,
    type IAbLoopRange,
    type IAbLoopState,
} from "./pure.ts";

function looping(a: number, b: number, lastLoopAt = 0): IAbLoopState {
    return { phase: "looping", a, b, lastLoopAt };
}

describe("常量契约", () => {
    it("四个常量锁定为设计文档里的值", () => {
        assert.equal(AB_LOOP_TOLERANCE, 0.15);
        assert.equal(AB_LOOP_COOLDOWN_MS, 400);
        assert.equal(AB_LOOP_MIN_SPAN, 0.5);
        assert.equal(AB_LOOP_END_MARGIN, 1);
    });
});

describe("emptyAbLoopState", () => {
    it("初始为 off、A/B 与时间戳全 0", () => {
        const state: IAbLoopState = emptyAbLoopState();
        assert.deepEqual(state, {
            phase: "off" satisfies AbLoopPhase,
            a: 0,
            b: 0,
            lastLoopAt: 0,
        });
    });
});

describe("clampPoint", () => {
    it("正常值原样返回", () => {
        assert.equal(clampPoint(12.3, 200), 12.3);
        assert.equal(clampPoint(0, 200), 0);
    });

    it("负数 / NaN / Infinity 回退 0", () => {
        assert.equal(clampPoint(-3, 200), 0);
        assert.equal(clampPoint(NaN, 200), 0);
        assert.equal(clampPoint(Infinity, 200), 0);
    });

    it("钳制到 duration - END_MARGIN", () => {
        assert.equal(clampPoint(199.9, 200), 199);
        assert.equal(clampPoint(500, 200), 199);
        assert.equal(clampPoint(50, 30), 29);
    });

    it("duration 非法时只保证非负", () => {
        assert.equal(clampPoint(88, 0), 88);
        assert.equal(clampPoint(88, NaN), 88);
        assert.equal(clampPoint(88, -1), 88);
        assert.equal(clampPoint(88, Infinity), 88);
    });
});

describe("normalizeRange", () => {
    it("有效区间返回钳制后的 A/B", () => {
        assert.deepEqual(normalizeRange(10, 45, 200), {
            a: 10,
            b: 45,
        } satisfies IAbLoopRange);
    });

    it("B 贴尾被钳到 duration - 1", () => {
        assert.deepEqual(normalizeRange(190, 199.8, 200), { a: 190, b: 199 });
    });

    it("A >= B / 间隔过短返回 null", () => {
        assert.equal(normalizeRange(45, 45, 200), null);
        assert.equal(normalizeRange(50, 40, 200), null);
        assert.equal(normalizeRange(10, 10.4, 200), null, "间隔 0.4 < 0.5");
        assert.equal(normalizeRange(10, 10.5, 200)?.b, 10.5, "边界 0.5 有效");
    });

    it("A 也会被钳制，非法输入不抛错", () => {
        assert.equal(normalizeRange(-5, 20, 200)?.a, 0);
        assert.equal(normalizeRange(NaN, 20, 200)?.a, 0);
        assert.equal(normalizeRange(10, NaN, 200), null);
    });
});

describe("advancePhase 状态机", () => {
    it("off → armedA 记录 A 点", () => {
        const next = advancePhase(emptyAbLoopState(), 12.3, 200);
        assert.equal(next.phase, "armedA");
        assert.equal(next.a, 12.3);
        assert.equal(next.b, 0);
    });

    it("armedA → looping 记录 B 点", () => {
        const armed = advancePhase(emptyAbLoopState(), 12, 200);
        const next = advancePhase(armed, 45, 200);
        assert.equal(next.phase, "looping");
        assert.equal(next.a, 12);
        assert.equal(next.b, 45);
        assert.equal(next.lastLoopAt, 0);
    });

    it("looping → off 完全清空", () => {
        const next = advancePhase(looping(12, 45, 1234), 30, 200);
        assert.deepEqual(next, emptyAbLoopState());
    });

    it("区间无效时停留 armedA 并把点击当作新 A 点", () => {
        const armed = advancePhase(emptyAbLoopState(), 50, 200);
        const next = advancePhase(armed, 40, 200); // B < A
        assert.equal(next.phase, "armedA");
        assert.equal(next.a, 40, "用这次点击重设 A");
        assert.equal(next.b, 0);
    });

    it("A 点贴尾时按 END_MARGIN 钳制", () => {
        const armed = advancePhase(emptyAbLoopState(), 199.9, 200);
        assert.equal(armed.a, 199);
    });

    it("完整循环一圈回到 off", () => {
        let state = emptyAbLoopState();
        state = advancePhase(state, 10, 200);
        state = advancePhase(state, 40, 200);
        state = advancePhase(state, 25, 200);
        assert.deepEqual(state, emptyAbLoopState());
    });
});

describe("shouldSeekBack", () => {
    it("off / armedA 态永不跳回", () => {
        assert.equal(shouldSeekBack(emptyAbLoopState(), 100, 5000), false);
        assert.equal(
            shouldSeekBack({ phase: "armedA", a: 10, b: 0, lastLoopAt: 0 }, 100, 5000),
            false,
        );
    });

    it("未到 B 点不跳，到达 B（含容差）才跳", () => {
        const state = looping(10, 45);
        assert.equal(shouldSeekBack(state, 44, 5000), false);
        assert.equal(shouldSeekBack(state, 45 - AB_LOOP_TOLERANCE, 5000), true);
        assert.equal(shouldSeekBack(state, 45, 5000), true);
        assert.equal(shouldSeekBack(state, 46, 5000), true, "超过 B 也要跳回");
    });

    it("冷却期内不跳，冷却结束后跳", () => {
        const state = looping(10, 45, 1000);
        assert.equal(shouldSeekBack(state, 45, 1000 + AB_LOOP_COOLDOWN_MS - 1), false);
        assert.equal(shouldSeekBack(state, 45, 1000 + AB_LOOP_COOLDOWN_MS), true);
    });

    it("lastLoopAt=0 不受冷却影响", () => {
        assert.equal(shouldSeekBack(looping(10, 45, 0), 45, 1), true);
    });

    it("非法进度安全返回 false", () => {
        assert.equal(shouldSeekBack(looping(10, 45), NaN, 5000), false);
        assert.equal(shouldSeekBack(looping(10, 45), Infinity, 5000), false);
    });
});

describe("markLooped", () => {
    it("只更新 lastLoopAt，不改 A/B/phase", () => {
        const state = looping(10, 45);
        const next = markLooped(state, 8888);
        assert.equal(next.lastLoopAt, 8888);
        assert.equal(next.a, 10);
        assert.equal(next.b, 45);
        assert.equal(next.phase, "looping");
        assert.equal(state.lastLoopAt, 0, "不改入参");
    });
});

describe("formatPoint", () => {
    it("固定一位小数", () => {
        assert.equal(formatPoint(0), "0.0");
        assert.equal(formatPoint(12.34), "12.3");
        assert.equal(formatPoint(199), "199.0");
    });

    it("非法 / 负数按 0 处理", () => {
        assert.equal(formatPoint(-1), "0.0");
        assert.equal(formatPoint(NaN), "0.0");
        assert.equal(formatPoint(Infinity), "0.0");
    });
});
