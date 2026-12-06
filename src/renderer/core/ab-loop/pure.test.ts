import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    AB_LOOP_COARSE_STEP,
    AB_LOOP_COOLDOWN_MS,
    AB_LOOP_END_MARGIN,
    AB_LOOP_FINE_STEP,
    AB_LOOP_MIN_SPAN,
    AB_LOOP_NUDGE_STEPS,
    AB_LOOP_TOLERANCE,
    advancePhase,
    clampPoint,
    emptyAbLoopState,
    formatPoint,
    formatPointPrecise,
    markLooped,
    normalizeRange,
    nudgePoint,
    parsePointInput,
    rangeSpan,
    setPoint,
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

    it("精确微调步长与按钮步进", () => {
        assert.equal(AB_LOOP_FINE_STEP, 0.1);
        assert.equal(AB_LOOP_COARSE_STEP, 1);
        assert.deepEqual([...AB_LOOP_NUDGE_STEPS], [-1, -0.1, 0.1, 1]);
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

describe("parsePointInput（精确微调输入解析）", () => {
    it("纯秒数（含小数 / s 后缀 / 前后空白）", () => {
        assert.equal(parsePointInput("83.4"), 83.4);
        assert.equal(parsePointInput(" 12 "), 12);
        assert.equal(parsePointInput("45.678s"), 45.678);
        assert.equal(parsePointInput("0"), 0);
    });

    it("mm:ss 与 hh:mm:ss", () => {
        assert.equal(parsePointInput("1:23.4"), 83.4);
        assert.equal(parsePointInput("0:01:23.4"), 83.4);
        assert.equal(parsePointInput("2:00"), 120);
    });

    it("三位小数截断，不引入浮点脏值", () => {
        assert.equal(parsePointInput("1.23456"), 1.235);
    });

    it("非法输入一律返回 null", () => {
        for (const bad of [
            "",
            "   ",
            "abc",
            "-1",
            "1:",
            ":2",
            "1:2:3:4",
            "1.2.3",
            "Infinity",
            "NaN",
            null,
            undefined,
            12,
            {},
        ]) {
            assert.equal(parsePointInput(bad), null, `应拒绝：${String(bad)}`);
        }
    });
});

describe("setPoint（精确设定 A / B）", () => {
    it("off 设 A 进入 armedA；off 设 B 无效", () => {
        const off = emptyAbLoopState();
        assert.deepEqual(setPoint(off, "a", 12.3, 200), {
            phase: "armedA",
            a: 12.3,
            b: 0,
            lastLoopAt: 0,
        });
        assert.deepEqual(setPoint(off, "b", 45, 200), off);
    });

    it("armedA 设 A 更新；设 B 合法进入 looping，非法停留 armedA", () => {
        const armed: IAbLoopState = {
            phase: "armedA",
            a: 10,
            b: 0,
            lastLoopAt: 0,
        };
        assert.deepEqual(setPoint(armed, "a", 20, 200), {
            phase: "armedA",
            a: 20,
            b: 0,
            lastLoopAt: 0,
        });
        assert.deepEqual(setPoint(armed, "b", 45, 200), {
            phase: "looping",
            a: 10,
            b: 45,
            lastLoopAt: 0,
        });
        assert.deepEqual(setPoint(armed, "b", 5, 200), armed, "B <= A 被丢弃");
    });

    it("looping 设点钳制到刚好合法，不丢循环态", () => {
        const state = looping(10, 45);
        // A 调到 B 之后 → 钳到 45 - 0.5 = 44.5，仍合法
        const movedA = setPoint(state, "a", 60, 200);
        assert.equal(movedA.phase, "looping");
        assert.equal(movedA.a, 44.5);
        assert.equal(movedA.b, 45);
        // B 调到 A 之前 → 钳到 10 + 0.5 = 10.5
        const movedB = setPoint(state, "b", 2, 200);
        assert.equal(movedB.phase, "looping");
        assert.equal(movedB.a, 10);
        assert.equal(movedB.b, 10.5);
    });

    it("设定值按 duration 钳到 END_MARGIN 之内", () => {
        const state = looping(10, 45);
        assert.equal(setPoint(state, "b", 999, 200).b, 199);
        assert.equal(setPoint(state, "a", -5, 200).a, 0);
    });

    it("任何改动都重置 lastLoopAt", () => {
        const state = looping(10, 45, 8888);
        assert.equal(setPoint(state, "a", 12, 200).lastLoopAt, 0);
        assert.equal(setPoint(state, "b", 50, 200).lastLoopAt, 0);
        assert.equal(state.lastLoopAt, 8888, "不改入参");
    });

    it("duration 非法时不设上界且不抛错", () => {
        const state = looping(10, 45);
        assert.equal(setPoint(state, "b", 500, NaN).b, 500);
    });
});

describe("nudgePoint（步长微调）", () => {
    it("off 无点可调、armedA 无 B 可调", () => {
        const off = emptyAbLoopState();
        assert.deepEqual(nudgePoint(off, "a", 0.1, 200), off);
        const armed: IAbLoopState = {
            phase: "armedA",
            a: 10,
            b: 0,
            lastLoopAt: 0,
        };
        assert.deepEqual(nudgePoint(armed, "b", 0.1, 200), armed);
    });

    it("looping 按 0.1 步长微调并消除浮点误差", () => {
        const state = looping(10, 45);
        assert.equal(nudgePoint(state, "a", 0.1, 200).a, 10.1);
        assert.equal(nudgePoint(state, "b", -0.1, 200).b, 44.9);
        assert.equal(nudgePoint(state, "a", -1, 200).a, 9);
    });

    it("累计 10 次 0.1 不产生 10.99999 脏值", () => {
        let state = looping(10, 45);
        for (let i = 0; i < 10; i += 1) {
            state = nudgePoint(state, "a", 0.1, 200);
        }
        assert.equal(state.a, 11);
    });

    it("微调越界时被钳制，且非法 delta 安全忽略", () => {
        const state = looping(10, 45);
        assert.equal(nudgePoint(state, "a", -100, 200).a, 0);
        assert.equal(nudgePoint(state, "b", 1000, 200).b, 199);
        assert.deepEqual(nudgePoint(state, "a", NaN, 200), state);
    });
});

describe("rangeSpan / formatPointPrecise", () => {
    it("rangeSpan：非 looping 为 0，looping 为 B-A", () => {
        assert.equal(rangeSpan(emptyAbLoopState()), 0);
        assert.equal(rangeSpan(looping(10, 45.25)), 35.25);
        assert.equal(rangeSpan(looping(45, 10)), 0, "非法区间按 0");
    });

    it("formatPointPrecise：默认 2 位，可指定 0-3 位，非法按 0", () => {
        assert.equal(formatPointPrecise(12.345), "12.35");
        assert.equal(formatPointPrecise(12.345, 3), "12.345");
        assert.equal(formatPointPrecise(12.345, 0), "12");
        assert.equal(formatPointPrecise(12.345, 9), "12.345", "最多 3 位");
        assert.equal(formatPointPrecise(NaN), "0.00");
        assert.equal(formatPointPrecise(-1), "0.00");
    });
});
