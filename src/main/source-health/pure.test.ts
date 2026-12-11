import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    DEFAULT_SOURCE_ORDER,
    UNHEALTHY_THRESHOLD,
    createSourceHealth,
    healthSnapshot,
    isHealthy,
    isHealthyResponse,
    isUnhealthy,
    pickPlayableKuwoRids,
    rankSources,
    recordProbe,
} from "./pure.ts";

describe("source-health 状态机", () => {
    it("新源既非健康也非失效", () => {
        const s = createSourceHealth("vkeys");
        assert.equal(isHealthy(s), false);
        assert.equal(isUnhealthy(s), false);
    });

    it("一次成功即判定健康", () => {
        const s = recordProbe(createSourceHealth("vkeys"), true, 1000);
        assert.equal(isHealthy(s), true);
        assert.equal(isUnhealthy(s), false);
        assert.equal(s.successes, 1);
    });

    it("连续失败达阈值判定失效，且清除成功计数", () => {
        let s = recordProbe(createSourceHealth("vkeys"), true, 1000);
        for (let i = 0; i < UNHEALTHY_THRESHOLD; i++) {
            s = recordProbe(s, false, 2000 + i, "接口返回空");
        }
        assert.equal(isHealthy(s), false);
        assert.equal(isUnhealthy(s), true);
        assert.equal(s.failures, UNHEALTHY_THRESHOLD);
        assert.equal(s.lastError, "接口返回空");
    });

    it("成功后失败计数清零", () => {
        let s = createSourceHealth("vkeys");
        s = recordProbe(s, false, 1);
        s = recordProbe(s, false, 2);
        assert.equal(isUnhealthy(s), true);
        s = recordProbe(s, true, 3);
        assert.equal(isUnhealthy(s), false);
        assert.equal(isHealthy(s), true);
    });
});

describe("rankSources", () => {
    const states = () => ({
        vkeys: createSourceHealth("vkeys"),
        "kuwo-openapi": createSourceHealth("kuwo-openapi"),
        meting: createSourceHealth("meting"),
    });

    it("全未知时保持默认顺序", () => {
        assert.deepEqual(rankSources(states()), [...DEFAULT_SOURCE_ORDER]);
    });

    it("健康源排最前", () => {
        const s = states();
        s.meting = recordProbe(s.meting, true, 1);
        assert.equal(rankSources(s)[0], "meting");
    });

    it("失效源排最后", () => {
        const s = states();
        s.vkeys = recordProbe(s.vkeys, true, 1);
        s["kuwo-openapi"] = recordProbe(recordProbe(s["kuwo-openapi"], false, 1), false, 2);
        const ranked = rankSources(s);
        assert.equal(ranked[ranked.length - 1], "kuwo-openapi");
    });

    it("排序结果稳定且包含全部源", () => {
        const s = states();
        const ranked = rankSources(s);
        assert.equal(ranked.length, DEFAULT_SOURCE_ORDER.length);
        assert.deepEqual([...ranked].sort(), [...DEFAULT_SOURCE_ORDER].sort());
    });
});

describe("healthSnapshot", () => {
    it("输出所有源的只读状态", () => {
        const s = {
            vkeys: recordProbe(createSourceHealth("vkeys"), false, 123, "空"),
            "kuwo-openapi": createSourceHealth("kuwo-openapi"),
            meting: recordProbe(createSourceHealth("meting"), true, 456),
        };
        const snap = healthSnapshot(s);
        assert.equal(snap.length, 3);
        assert.equal(snap[0].id, "vkeys");
        assert.equal(snap[0].lastError, "空");
        assert.equal(snap[2].healthy, true);
        assert.equal(snap[2].lastCheckAt, 456);
    });
});

describe("isHealthyResponse", () => {
    it("vkeys：code 0 且有直链才算健康", () => {
        assert.equal(
            isHealthyResponse("vkeys", { code: 0, data: { url: "https://x/a.m4a" } }),
            true,
        );
        assert.equal(isHealthyResponse("vkeys", { code: 110000, data: {} }), false);
        assert.equal(isHealthyResponse("vkeys", { code: 0, data: {} }), false);
    });

    it("kuwo：成功码是 200，只看 url，不再写死 code 0", () => {
        // 2026-12-11 真实响应形状
        assert.equal(
            isHealthyResponse("kuwo-openapi", {
                code: 200,
                msg: "success",
                data: { url: "https://kw-lv.kuwo.cn/a.mp3" },
            }),
            true,
        );
        assert.equal(
            isHealthyResponse("kuwo-openapi", { code: 0, data: { url: "https://x/a.mp3" } }),
            true,
        );
        assert.equal(isHealthyResponse("kuwo-openapi", { url: "https://x/a.mp3" }), true);
        // 旧探针用坏曲目拿到的两种响应，都不该被当成网关失效
        assert.equal(
            isHealthyResponse("kuwo-openapi", { code: -1001, msg: "该歌曲已下线" }),
            false,
        );
        assert.equal(
            isHealthyResponse("kuwo-openapi", { code: -1, msg: "该歌曲为付费内容" }),
            false,
        );
        assert.equal(isHealthyResponse("kuwo-openapi", { code: 200, data: {} }), false);
    });

    it("meting：必须是真实直链，元数据数组不再算健康", () => {
        assert.equal(isHealthyResponse("meting", "https://m802.music.126.net/a.mp3?x=1"), true);
        assert.equal(
            isHealthyResponse("meting", "  https://m802.music.126.net/a.mp3  "),
            true,
        );
        assert.equal(isHealthyResponse("meting", ""), false);
        assert.equal(isHealthyResponse("meting", "   "), false);
        assert.equal(isHealthyResponse("meting", "not a url"), false);
        // 旧探针的假阳性载荷：type=song 返回的元数据数组
        assert.equal(
            isHealthyResponse("meting", [{ url: "https://api.injahow.cn/meting/?type=url&id=x" }]),
            false,
        );
    });
});

describe("pickPlayableKuwoRids", () => {
    const search = (list: unknown[]) => ({
        code: 200,
        data: { total: String(list.length), list },
    });

    it("挑出可试听 rid 并去重", () => {
        const rids = pickPlayableKuwoRids(
            search([
                { rid: 350122583, isListenFee: false, payInfo: { cannotOnlinePlay: 0 } },
                { rid: 350122583, isListenFee: false, payInfo: { cannotOnlinePlay: 0 } },
                { rid: 661044811, isListenFee: false, payInfo: { cannotOnlinePlay: 0 } },
            ]),
        );
        assert.deepEqual(rids, ["350122583", "661044811"]);
    });

    it("跳过付费与禁止在线播放的条目", () => {
        const rids = pickPlayableKuwoRids(
            search([
                { rid: 1, isListenFee: true, payInfo: { cannotOnlinePlay: 0 } },
                { rid: 2, isListenFee: false, payInfo: { cannotOnlinePlay: 1 } },
                { rid: 3, isListenFee: false, payInfo: { cannotOnlinePlay: 0 } },
            ]),
        );
        assert.deepEqual(rids, ["3"]);
    });

    it("受 limit 限制，异常结构返回空数组", () => {
        assert.deepEqual(
            pickPlayableKuwoRids(search([{ rid: 1 }, { rid: 2 }, { rid: 3 }, { rid: 4 }]), 2),
            ["1", "2"],
        );
        assert.deepEqual(pickPlayableKuwoRids(null), []);
        assert.deepEqual(pickPlayableKuwoRids({ data: {} }), []);
        assert.deepEqual(pickPlayableKuwoRids(search([{ rid: 1 }]), 0), []);
    });
});


// ── 导出契约（逐个补齐 pure 模块导出覆盖）──────────────────────
// 这些导出此前只被模块内部函数间接使用、测试里没有直接断言。
// 用动态 import 自包含地取到模块，避免改动上面的 import 列表。
it("导出契约：HEALTHY_THRESHOLD 是健康阈值 1", async () => {
    const m = await import("./pure.ts");
    assert.equal(m.HEALTHY_THRESHOLD, 1);
});
