import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    collectDecidableCandidates,
    createDeclinedStore,
    DECISION_TIMEOUT,
    decisionKey,
    filterDecidedCandidate,
} from "./same-song-guard.pure.ts";

const original = {
    platform: "163",
    id: "a-1",
    title: "Moonlight Shadow",
    artist: "Maggie Reilly",
    duration: 270,
} as IMusic.IMusicItem;

const item = (platform: string, id: string, title: string, artist: string) =>
    ({ platform, id, title, artist }) as IMusic.IMusicItem;

describe("collectDecidableCandidates", () => {
    it("只收 accept / confirm，reject 不给用户看", () => {
        const list = collectDecidableCandidates(original, [
            item("qq", "1", "Moonlight Shadow", "Maggie Reilly"), // accept
            item("qq", "2", "Hotel Californian", "Someone"), // confirm（近似且歌手不符）
            item("qq", "3", "Twinkle Twinkle Little Star", "X"), // reject
        ]);
        assert.equal(list.length >= 1, true);
        assert.equal(
            list.some((c) => c.musicItem.id === "3"),
            false,
            "明显不同的歌不应出现在决策列表里",
        );
    });

    it("没有原曲时返回空", () => {
        assert.equal(
            collectDecidableCandidates(null, [item("qq", "1", "X", "Y")]).length,
            0,
        );
    });
});

describe("filterDecidedCandidate", () => {
    it("用户拍板后，confirm 档也能通过（不再被同曲校验二次拦截）", () => {
        const chosen = item("qq", "2", "Hotel Californian", "Someone");
        assert.equal(filterDecidedCandidate(chosen, { original }), chosen);
    });

    it("仍排除它自己与已经试过的", () => {
        assert.equal(
            filterDecidedCandidate(item("163", "a-1", "X", "Y"), { original }),
            null,
        );
        assert.equal(
            filterDecidedCandidate(item("qq", "2", "X", "Y"), {
                original,
                triedItemKeys: ["qq@2"],
            }),
            null,
        );
    });

    it("原曲不短、候选是试听片段时排除", () => {
        assert.equal(
            filterDecidedCandidate(
                { ...item("qq", "3", "X", "Y"), duration: 30 },
                { original: { ...original, duration: 270 } },
            ),
            null,
        );
    });
});

describe("decisionKey / 已拒绝记忆", () => {
    it("主键是平台@id，缺字段返回空", () => {
        assert.equal(decisionKey(original), "163@a-1");
        assert.equal(decisionKey({ platform: "qq" }), "");
    });

    it("add 之后 has 命中，clear 之后清空", () => {
        const store = createDeclinedStore();
        assert.equal(store.has(original), false);
        store.add(original);
        assert.equal(store.has(original), true);
        assert.equal(store.has(item("qq", "other", "X", "Y")), false);
        store.clear();
        assert.equal(store.has(original), false);
    });

    it("各 store 实例互不干扰", () => {
        const a = createDeclinedStore();
        const b = createDeclinedStore();
        a.add(original);
        assert.equal(a.has(original), true);
        assert.equal(b.has(original), false);
    });
});

describe("决策超时", () => {
    it("五分钟，明显长于自动换源预算", () => {
        assert.equal(DECISION_TIMEOUT, 5 * 60 * 1000);
        assert.ok(DECISION_TIMEOUT > 20000);
    });
});
