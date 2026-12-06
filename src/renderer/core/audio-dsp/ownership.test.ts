/** 单一所有权登记的契约单测（阶段 1 骨架，不接线但行为必须有定义） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createOwnershipRegistry } from "./ownership.ts";

describe("createOwnershipRegistry", () => {
    it("初始无持有者", () => {
        assert.equal(createOwnershipRegistry().owner(), null);
    });

    it("第一个领取者获得所有权", () => {
        const registry = createOwnershipRegistry();
        assert.equal(registry.claim("equalizer"), true);
        assert.equal(registry.owner(), "equalizer");
    });

    it("同一持有者可重复领取（幂等），后来者一律被拒", () => {
        const registry = createOwnershipRegistry();
        registry.claim("equalizer");
        assert.equal(registry.claim("equalizer"), true);
        assert.equal(registry.claim("visualization"), false);
        assert.equal(registry.owner(), "equalizer");
    });

    it("只有当前持有者能释放，释放后可重新领取", () => {
        const registry = createOwnershipRegistry();
        registry.claim("equalizer");
        assert.equal(registry.release("visualization"), false);
        assert.equal(registry.release("equalizer"), true);
        assert.equal(registry.owner(), null);
        assert.equal(registry.claim("crossfade"), true);
        assert.equal(registry.owner(), "crossfade");
    });

    it("空 / 非法 token 不能领取", () => {
        const registry = createOwnershipRegistry();
        assert.equal(registry.claim(""), false);
        assert.equal(registry.claim(null as unknown as string), false);
        assert.equal(registry.owner(), null);
    });
});
