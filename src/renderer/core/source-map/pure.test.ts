import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    getStaleChainRefs,
    MAX_CHAIN_DEPTH,
    refKey,
    resolveChainKey,
    walkChain,
    type IMapEdge,
} from "./pure.ts";

/** 构造一条映射边 */
function edge(
    platform: string,
    id: string,
    toPlatform: string,
    toId: string,
): IMapEdge {
    return { platform, id, toPlatform, toId };
}

describe("refKey", () => {
    it("拼成 platform@id", () => {
        assert.equal(refKey({ platform: "QQ音乐", id: "123" }), "QQ音乐@123");
    });

    it("缺字段返回空串", () => {
        assert.equal(refKey({ platform: "", id: "123" }), "");
        assert.equal(refKey({ platform: "QQ音乐", id: "" }), "");
    });
});

describe("walkChain", () => {
    it("单层映射：走到末端", () => {
        const edges = [edge("QQ音乐", "123", "网易云", "456")];
        const { nodes, cyclic } = walkChain(edges, {
            platform: "QQ音乐",
            id: "123",
        });
        assert.deepEqual(nodes, [
            { platform: "QQ音乐", id: "123" },
            { platform: "网易云", id: "456" },
        ]);
        assert.equal(cyclic, false);
    });

    it("成环时标记 cyclic", () => {
        const edges = [
            edge("A", "1", "B", "2"),
            edge("B", "2", "A", "1"),
        ];
        const { cyclic } = walkChain(edges, { platform: "A", id: "1" });
        assert.equal(cyclic, true);
    });

    it("无映射时只有起点", () => {
        const { nodes, cyclic } = walkChain([], {
            platform: "QQ音乐",
            id: "123",
        });
        assert.deepEqual(nodes, [{ platform: "QQ音乐", id: "123" }]);
        assert.equal(cyclic, false);
    });
});

describe("resolveChainKey", () => {
    it("没有映射时返回空串", () => {
        assert.equal(
            resolveChainKey([], { platform: "QQ音乐", id: "123" }),
            "",
        );
    });

    it("一层映射直接给出目标", () => {
        const edges = [edge("QQ音乐", "123", "网易云", "456")];
        assert.equal(
            resolveChainKey(edges, { platform: "QQ音乐", id: "123" }),
            "网易云@456",
        );
    });

    it("三层映射走到链的末端", () => {
        const edges = [
            edge("QQ音乐", "123", "网易云", "456"),
            edge("网易云", "456", "酷狗", "789"),
        ];
        assert.equal(
            resolveChainKey(edges, { platform: "QQ音乐", id: "123" }),
            "酷狗@789",
        );
    });

    it("从链的中间层出发也走到末端", () => {
        const edges = [
            edge("QQ音乐", "123", "网易云", "456"),
            edge("网易云", "456", "酷狗", "789"),
        ];
        assert.equal(
            resolveChainKey(edges, { platform: "网易云", id: "456" }),
            "酷狗@789",
        );
    });

    it("成环时停在环上不无限追", () => {
        const edges = [
            edge("A", "1", "B", "2"),
            edge("B", "2", "A", "1"),
        ];
        const result = resolveChainKey(edges, { platform: "A", id: "1" });
        // A→B→A：第三步发现已访问过，停在 A@1（与起点相同 → 空串）
        assert.equal(result, "");
    });

    it("超长链被判定为不可信，返回空串", () => {
        const edges: IMapEdge[] = [];
        for (let i = 0; i < 20; i++) {
            edges.push(edge("P" + i, "id", "P" + (i + 1), "id"));
        }
        const result = resolveChainKey(edges, { platform: "P0", id: "id" });
        // 链深超过 MAX_CHAIN_DEPTH → 不可信 → 不给结论
        assert.equal(result, "");
    });

    it("空起点返回空串", () => {
        assert.equal(resolveChainKey([], { platform: "", id: "" }), "");
    });
});

describe("getStaleChainRefs", () => {
    it("没有映射时返回空数组", () => {
        assert.deepEqual(
            getStaleChainRefs([], { platform: "QQ音乐", id: "123" }),
            [],
        );
    });

    it("一层映射时起点就是该被覆盖的旧条目", () => {
        const edges = [edge("QQ音乐", "123", "网易云", "456")];
        assert.deepEqual(
            getStaleChainRefs(edges, { platform: "QQ音乐", id: "123" }),
            [{ platform: "QQ音乐", id: "123" }],
        );
    });

    it("三层映射时返回起点与中间层，不含末端", () => {
        const edges = [
            edge("QQ音乐", "123", "网易云", "456"),
            edge("网易云", "456", "酷狗", "789"),
        ];
        assert.deepEqual(
            getStaleChainRefs(edges, { platform: "QQ音乐", id: "123" }),
            [
                { platform: "QQ音乐", id: "123" },
                { platform: "网易云", id: "456" },
            ],
        );
    });

    it("末端本身不算该被覆盖的", () => {
        const edges = [
            edge("QQ音乐", "123", "网易云", "456"),
            edge("网易云", "456", "酷狗", "789"),
        ];
        // 从中间层出发：中间层该被覆盖，末端不该
        assert.deepEqual(
            getStaleChainRefs(edges, { platform: "网易云", id: "456" }),
            [{ platform: "网易云", id: "456" }],
        );
    });

    it("与 resolveChainKey 结论一致：末端相同", () => {
        const edges = [
            edge("QQ音乐", "123", "网易云", "456"),
            edge("网易云", "456", "酷狗", "789"),
        ];
        const stale = getStaleChainRefs(edges, {
            platform: "QQ音乐",
            id: "123",
        });
        const endKey = resolveChainKey(edges, {
            platform: "QQ音乐",
            id: "123",
        });
        // 该被覆盖的都不等于末端
        stale.forEach((it) => {
            assert.notEqual(refKey(it), endKey);
        });
    });

    it("成环时不无限收集", () => {
        const edges = [
            edge("A", "1", "B", "2"),
            edge("B", "2", "A", "1"),
        ];
        const refs = getStaleChainRefs(edges, { platform: "A", id: "1" });
        assert.ok(refs.length <= MAX_CHAIN_DEPTH);
    });

    it("空起点返回空数组", () => {
        assert.deepEqual(getStaleChainRefs([], { platform: "", id: "" }), []);
    });
});
