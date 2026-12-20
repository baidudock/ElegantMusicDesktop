import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    DEFAULT_ZOMBIE_AGE_MS,
    decidePrune,
    pruneChainEndKey,
    splitKey,
    type IPruneEdge,
    type IPruneInput,
} from "./prune.pure.ts";
import { refKey, resolveChainKey } from "./pure.ts";

/** 构造一条映射边 */
function edge(
    platform: string,
    id: string,
    toPlatform: string,
    toId: string,
    at?: number,
): IPruneEdge {
    return { platform, id, toPlatform, toId, at };
}

/** 判定的默认输入：所有目标都存在、所有源都被引用 */
function baseInput(edges: IPruneEdge[]): IPruneInput {
    return {
        edges,
        targetExists: () => true,
        stillReferenced: () => true,
        now: 1_000_000_000_000,
    };
}

/** 取决策里的 reason 列表 */
function reasons(decisions: { reason: string }[]): string[] {
    return decisions.map((d) => d.reason);
}

/** 模拟执行删除后剩下的边 */
function applyDecisions(
    edges: IPruneEdge[],
    decisions: { platform: string; id: string }[],
): IPruneEdge[] {
    const removed = new Set(
        decisions.map((d) => refKey({ platform: d.platform, id: d.id })),
    );
    return edges.filter(
        (e) => !removed.has(refKey({ platform: e.platform, id: e.id })),
    );
}

describe("splitKey", () => {
    it("从最后一个 @ 拆开", () => {
        assert.deepEqual(splitKey("QQ音乐@123"), {
            platform: "QQ音乐",
            id: "123",
        });
    });

    it("id 里带 @ 也能正确拆", () => {
        assert.deepEqual(splitKey("p@x@y"), { platform: "p@x", id: "y" });
    });

    it("没有 @ → 整串当 platform", () => {
        assert.deepEqual(splitKey("abc"), { platform: "abc", id: "" });
    });
});

describe("decidePrune —— 硬过期（自映射 / 字段不完整）", () => {
    it("自映射 → 删（reason=self-map）", () => {
        const decisions = decidePrune(
            baseInput([edge("QQ音乐", "123", "QQ音乐", "123")]),
        );
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0].reason, "self-map");
    });

    it("字段不完整 → 删（reason=incomplete）", () => {
        const decisions = decidePrune(
            baseInput([edge("QQ音乐", "", "网易云", "456")]),
        );
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0].reason, "incomplete");
    });

    it("空映射表 → 返回空数组，不抛错", () => {
        const decisions = decidePrune(baseInput([]));
        assert.deepEqual(decisions, []);
    });
});

describe("decidePrune —— C（链末端失效）", () => {
    it("单层映射：目标不在库 → 删", () => {
        const input = baseInput([edge("QQ音乐", "123", "网易云", "456")]);
        input.targetExists = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0].reason, "target-missing");
        assert.equal(decisions[0].platform, "QQ音乐");
        assert.equal(decisions[0].id, "123");
    });

    it("单层映射：目标在库 → 不删", () => {
        const decisions = decidePrune(
            baseInput([edge("QQ音乐", "123", "网易云", "456")]),
        );
        assert.equal(decisions.length, 0);
    });

    it("链末端失效 → 整条链都删（不只是末端那一条）", () => {
        // A→B→C，C 不在库 ⇒ 查 A 和查 B 都会走到 C ⇒ 两条边都指向坏源
        const input = baseInput([
            edge("A", "1", "B", "2"),
            edge("B", "2", "C", "3"),
        ]);
        input.targetExists = (ref) => ref.id !== "3";
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 2);
        assert.deepEqual(reasons(decisions).sort(), [
            "target-missing",
            "target-missing",
        ]);
        // 两条边都要删
        const deleted = new Set(
            decisions.map((d) => refKey({ platform: d.platform, id: d.id })),
        );
        assert.ok(deleted.has("A@1"));
        assert.ok(deleted.has("B@2"));
    });

    it("链末端在库 → 整条链都不删", () => {
        const input = baseInput([
            edge("A", "1", "B", "2"),
            edge("B", "2", "C", "3"),
        ]);
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 0);
    });

    it("中间层不在库但末端在库 → 不删（查 A 走的是末端，中间层用不到）", () => {
        // A→B→C，B 不在库但 C 在库。查 A 的链末端是 C（C 可用）⇒ 整条链工作正常
        const input = baseInput([
            edge("A", "1", "B", "2"),
            edge("B", "2", "C", "3"),
        ]);
        input.targetExists = (ref) => ref.id !== "2";
        const decisions = decidePrune(input);
        // A 的链末端是 C（C 在库）→ A 不该被删
        assert.ok(!decisions.some((d) => d.platform === "A"));
        // B 的链末端也是 C（C 在库）→ B 也不该被删
        assert.equal(decisions.length, 0);
    });

    it("删掉失效链后：起点查不到映射（退回正常取源流程）", () => {
        const edges: IPruneEdge[] = [
            edge("A", "1", "B", "2"),
            edge("B", "2", "C", "3"),
        ];
        const input = baseInput(edges);
        input.targetExists = (ref) => ref.id !== "3";
        const decisions = decidePrune(input);
        const remaining = applyDecisions(edges, decisions);
        // 链全被清掉 ⇒ A 查不到末端
        assert.equal(
            resolveChainKey(remaining, { platform: "A", id: "1" }),
            "",
        );
    });

    it("成环的链 → 一条都不删（链不可信，删了会丢信息）", () => {
        const input = baseInput([
            edge("A", "1", "B", "2"),
            edge("B", "2", "A", "1"),
        ]);
        input.targetExists = () => false;
        const decisions = decidePrune(input);
        assert.deepEqual(decisions, []);
    });
});

describe("decidePrune —— 僵尸（A + B 联合条件）", () => {
    const now = 1_000_000_000_000;

    it("超期 + 无引用 → 删（reason=zombie）", () => {
        const input = baseInput([
            edge("A", "1", "B", "2", now - DEFAULT_ZOMBIE_AGE_MS - 1),
        ]);
        input.stillReferenced = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0].reason, "zombie");
    });

    it("超期 + 有引用 → 不删（用户还在用）", () => {
        const input = baseInput([
            edge("A", "1", "B", "2", now - DEFAULT_ZOMBIE_AGE_MS - 1),
        ]);
        input.stillReferenced = () => true;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 0);
    });

    it("无引用 + 未超期 → 不删", () => {
        const input = baseInput([edge("A", "1", "B", "2", now - 1000)]);
        input.stillReferenced = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 0);
    });

    it("阈值边界：恰好等于阈值 → 不删（严格大于才删）", () => {
        const input = baseInput([
            edge("A", "1", "B", "2", now - DEFAULT_ZOMBIE_AGE_MS),
        ]);
        input.stillReferenced = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 0);
    });

    it("阈值边界：超过阈值 1 毫秒 → 删", () => {
        const input = baseInput([
            edge("A", "1", "B", "2", now - DEFAULT_ZOMBIE_AGE_MS - 1),
        ]);
        input.stillReferenced = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 1);
    });

    it("没有 at（时间未知）→ 不按僵尸删", () => {
        const input = baseInput([edge("A", "1", "B", "2")]);
        input.stillReferenced = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 0);
    });

    it("自定义阈值生效", () => {
        const input = baseInput([edge("A", "1", "B", "2", now - 1000)]);
        input.stillReferenced = () => false;
        input.zombieAgeMs = 500;
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0].reason, "zombie");
    });
});

describe("decidePrune —— 优先级与独立性", () => {
    it("目标缺失优先于僵尸判定", () => {
        const now = 1_000_000_000_000;
        const input = baseInput([
            edge("A", "1", "B", "2", now - DEFAULT_ZOMBIE_AGE_MS - 1),
        ]);
        input.targetExists = () => false;
        input.stillReferenced = () => false;
        const decisions = decidePrune(input);
        assert.equal(decisions[0].reason, "target-missing");
    });

    it("多条映射各自独立判定", () => {
        const input = baseInput([
            edge("A", "1", "B", "2"),
            edge("C", "3", "D", "4"),
        ]);
        input.targetExists = (ref) => ref.id !== "4";
        const decisions = decidePrune(input);
        assert.equal(decisions.length, 1);
        assert.equal(decisions[0].platform, "C");
    });
});

describe("pruneChainEndKey", () => {
    it("走到链末端", () => {
        const edges = [
            edge("A", "1", "B", "2"),
            edge("B", "2", "C", "3"),
        ];
        assert.equal(
            pruneChainEndKey(edges, { platform: "A", id: "1" }),
            "C@3",
        );
    });

    it("起点就是末端 → 返回空串", () => {
        const edges = [edge("A", "1", "B", "2")];
        assert.equal(pruneChainEndKey(edges, { platform: "B", id: "2" }), "");
    });

    it("成环 → 返回空串", () => {
        const edges = [
            edge("A", "1", "B", "2"),
            edge("B", "2", "A", "1"),
        ];
        assert.equal(pruneChainEndKey(edges, { platform: "A", id: "1" }), "");
    });
});

describe("常量契约", () => {
    it("僵尸阈值默认 180 天", () => {
        assert.equal(DEFAULT_ZOMBIE_AGE_MS, 180 * 24 * 60 * 60 * 1000);
    });
});
