import assert from "node:assert/strict";
import test from "node:test";

import {
    buildCandidateAttempts,
    buildQualityLadder,
    classifyProbeFailure,
    classifyProbeStatus,
    clampTimeout,
    canRetryProbe,
    fallbackLayers,
    findSameSongInSheets,
    isSameSongEntry,
    mediaKey,
    normalizeSongText,
    pickCandidates,
    pickSameSongItems,
    remainingBudget,
    retryDelayMs,
    sourceKey,
} from "./pure.ts";

/* ------------------------------------------------------------------ *
 * 探测结果分类
 * ------------------------------------------------------------------ */

test("2xx / 206 算好源", () => {
    assert.equal(classifyProbeStatus(200), "ok");
    assert.equal(classifyProbeStatus(206), "ok");
    assert.equal(classifyProbeStatus(299), "ok");
});

test("401/403 算坏源（鉴权、防盗链、VIP 限制）", () => {
    assert.equal(classifyProbeStatus(401), "broken");
    assert.equal(classifyProbeStatus(403), "broken");
});

test("404/410 算坏源（资源没了）", () => {
    assert.equal(classifyProbeStatus(404), "broken");
    assert.equal(classifyProbeStatus(410), "broken");
});

test("5xx 不算坏源 —— 可能只是 CDN 抖动或服务端在重启", () => {
    assert.equal(classifyProbeStatus(500), "uncertain");
    assert.equal(classifyProbeStatus(502), "uncertain");
    assert.equal(classifyProbeStatus(503), "uncertain");
});

test("其它 4xx 也不判死", () => {
    assert.equal(classifyProbeStatus(400), "uncertain");
    assert.equal(classifyProbeStatus(429), "uncertain");
});

test("请求失败（DNS / 超时 / 连接被拒）一律不确定", () => {
    assert.equal(classifyProbeFailure(new Error("timeout")), "uncertain");
    assert.equal(classifyProbeFailure(), "uncertain");
});

/* ------------------------------------------------------------------ *
 * 音质顺序
 * ------------------------------------------------------------------ */

test("音质梯子：当前音质排第一", () => {
    const ladder = buildQualityLadder("high");
    assert.equal(ladder[0], "high");
    assert.equal(ladder.length, 4);
});

test("音质梯子：优先高音质时从高往低", () => {
    const ladder = buildQualityLadder("standard", "higher");
    assert.deepEqual(ladder, ["standard", "high", "super", "low"]);
});

test("音质梯子：优先低音质时从低往高", () => {
    const ladder = buildQualityLadder("standard", "lower");
    assert.deepEqual(ladder, ["standard", "low", "high", "super"]);
});

test("音质梯子：认不出的音质退回全集", () => {
    const ladder = buildQualityLadder("nonexistent" as any);
    assert.equal(ladder.length, 4);
});

/* ------------------------------------------------------------------ *
 * 标识
 * ------------------------------------------------------------------ */

test("条目标识与音源标识", () => {
    assert.equal(mediaKey({ platform: "163", id: "1" }), "163@1");
    assert.equal(mediaKey({ platform: "163" }), "");
    assert.equal(sourceKey("163", "1", "high"), "163@1@high");
});

/* ------------------------------------------------------------------ *
 * 同一首歌的判定
 * ------------------------------------------------------------------ */

test("歌名歌手都一样算同一首", () => {
    assert.ok(
        isSameSongEntry(
            { title: "晴天", artist: "周杰伦" },
            { title: "晴天", artist: "周杰伦" },
        ),
    );
});

test("格式差异不算不同（空格、括号、标点、大小写）", () => {
    assert.ok(
        isSameSongEntry(
            { title: "Sunny Day", artist: "A B" },
            { title: "sunnyday", artist: "ab" },
        ),
    );
    assert.equal(
        normalizeSongText("  晴天 - Live  "),
        "晴天live",
    );
});

test("括号里的内容不一样就是不同的一首", () => {
    assert.ok(
        !isSameSongEntry(
            { title: "晴天", artist: "周杰伦" },
            { title: "晴天 (Live)", artist: "周杰伦" },
        ),
    );
});

test("歌名一样但歌手不一样不算同一首", () => {
    assert.ok(
        !isSameSongEntry(
            { title: "晴天", artist: "周杰伦" },
            { title: "晴天", artist: "林俊杰" },
        ),
    );
});

test("缺歌手时宁可漏掉也不乱认", () => {
    assert.ok(
        !isSameSongEntry(
            { title: "晴天", artist: "周杰伦" },
            { title: "晴天" },
        ),
    );
});

/* ------------------------------------------------------------------ *
 * 从本地歌单里找同一首歌
 * ------------------------------------------------------------------ */

test("能从歌单里找出同一首歌的另一个条目", () => {
    const sheets = [
        {
            id: "s1",
            musicList: [
                { platform: "163", id: "a", title: "晴天", artist: "周杰伦" },
                { platform: "qq", id: "b", title: "晴天", artist: "周杰伦" },
                { platform: "163", id: "c", title: "稻香", artist: "周杰伦" },
            ],
        },
    ];
    const found = findSameSongInSheets(sheets, {
        platform: "163",
        id: "a",
        title: "晴天",
        artist: "周杰伦",
    });
    assert.equal(found.length, 1);
    assert.equal(found[0].platform, "qq");
});

test("找不到时给空数组", () => {
    assert.deepEqual(
        findSameSongInSheets([], { platform: "163", id: "a", title: "x" }),
        [],
    );
    assert.deepEqual(
        findSameSongInSheets(undefined, { platform: "163", id: "a" }),
        [],
    );
});

test("同一个条目在多个歌单里只出现一次", () => {
    const item = { platform: "qq", id: "b", title: "晴天", artist: "周杰伦" };
    const sheets = [
        { id: "s1", musicList: [item] },
        { id: "s2", musicList: [item] },
    ];
    const found = findSameSongInSheets(sheets, {
        platform: "163",
        id: "a",
        title: "晴天",
        artist: "周杰伦",
    });
    assert.equal(found.length, 1);
});

test("从散条目里也能挑出同一首歌", () => {
    const found = pickSameSongItems(
        [
            { platform: "163", id: "a", title: "晴天", artist: "周杰伦" },
            { platform: "qq", id: "b", title: "晴天", artist: "周杰伦" },
            { platform: "kg", id: "c", title: "稻香", artist: "周杰伦" },
            undefined,
        ],
        { platform: "163", id: "a", title: "晴天", artist: "周杰伦" },
    );
    assert.equal(found.length, 1);
    assert.equal(found[0].platform, "qq");
});

test("散条目里会排除试过的", () => {
    const found = pickSameSongItems(
        [{ platform: "qq", id: "b", title: "晴天", artist: "周杰伦" }],
        { platform: "163", id: "a", title: "晴天", artist: "周杰伦" },
        { triedItemKeys: ["qq@b"] },
    );
    assert.equal(found.length, 0);
});

/* ------------------------------------------------------------------ *
 * 候选的排除与排序
 * ------------------------------------------------------------------ */

test("排除它自己", () => {
    const picked = pickCandidates(
        [{ platform: "163", id: "a", title: "晴天", artist: "周杰伦" }],
        { original: { platform: "163", id: "a", title: "晴天", artist: "周杰伦" } },
    );
    assert.equal(picked.length, 0);
});

test("排除已经确认播不了的与已经试过的", () => {
    const picked = pickCandidates(
        [
            { platform: "qq", id: "b", title: "晴天", artist: "周杰伦" },
            { platform: "kg", id: "c", title: "晴天", artist: "周杰伦" },
        ],
        {
            original: { platform: "163", id: "a" },
            brokenItemKeys: ["qq@b"],
            triedItemKeys: ["kg@c"],
        },
    );
    assert.equal(picked.length, 0);
});

test("兜底源排最后", () => {
    const picked = pickCandidates(
        [
            { platform: "bili", id: "x", title: "晴天", artist: "周杰伦", isFallback: true },
            { platform: "qq", id: "y", title: "晴天", artist: "周杰伦" },
        ],
        { original: { platform: "163", id: "a", title: "晴天", artist: "周杰伦" } },
    );
    assert.equal(picked[0].platform, "qq");
    assert.equal(picked[1].platform, "bili");
});

test("同平台优先于别的平台", () => {
    const picked = pickCandidates(
        [
            { platform: "qq", id: "y", title: "晴天", artist: "周杰伦" },
            { platform: "163", id: "z", title: "晴天", artist: "周杰伦" },
        ],
        { original: { platform: "163", id: "a", title: "晴天", artist: "周杰伦" } },
    );
    assert.equal(picked[0].platform, "163");
});

test("原唱优先", () => {
    const picked = pickCandidates(
        [
            { platform: "qq", id: "y", title: "晴天", artist: "周杰伦" },
            { platform: "qq", id: "z", title: "晴天", artist: "周杰伦", isOriginArtist: true },
        ],
        { original: { platform: "163", id: "a", title: "晴天", artist: "周杰伦" } },
    );
    assert.equal(picked[0].id, "z");
});

test("时长更接近原曲的优先（别选成 DJ 版）", () => {
    const picked = pickCandidates(
        [
            { platform: "qq", id: "dj", title: "晴天", artist: "周杰伦", duration: 395 },
            { platform: "qq", id: "std", title: "晴天", artist: "周杰伦", duration: 275 },
        ],
        { original: { platform: "163", id: "a", title: "晴天", artist: "周杰伦", duration: 275 } },
    );
    assert.equal(picked[0].id, "std");
});

test("30 秒的试听片段顶上去也白搭，要排除掉", () => {
    const picked = pickCandidates(
        [
            { platform: "qq", id: "clip", title: "晴天", artist: "周杰伦", duration: 30 },
            { platform: "qq", id: "full", title: "晴天", artist: "周杰伦", duration: 275 },
        ],
        { original: { platform: "163", id: "a", title: "晴天", artist: "周杰伦", duration: 275 } },
    );
    assert.equal(picked.length, 1);
    assert.equal(picked[0].id, "full");
});

test("原曲本来就短的时候，短片段不算问题", () => {
    const picked = pickCandidates(
        [{ platform: "qq", id: "clip", title: "儿歌", artist: "某人", duration: 30 }],
        { original: { platform: "163", id: "a", title: "儿歌", artist: "某人", duration: 40 } },
    );
    assert.equal(picked.length, 1);
});

/* ------------------------------------------------------------------ *
 * 预算
 * ------------------------------------------------------------------ */

test("剩余预算与超时夹取", () => {
    assert.equal(remainingBudget(1000, 400), 600);
    assert.equal(remainingBudget(1000, 1200), -200);
    assert.equal(clampTimeout(1500, 600), 600);
    assert.equal(clampTimeout(1500, 3000), 1500);
    assert.equal(clampTimeout(1500, 0), 0);
    assert.equal(clampTimeout(1500, -100), 0);
});

test("只有暂时性探测失败才重试", () => {
    assert.equal(canRetryProbe("uncertain"), true);
    assert.equal(canRetryProbe("broken"), false);
    assert.equal(canRetryProbe("ok"), false);
});

test("重试退避逐次延长，避免连续猛打接口", () => {
    assert.equal(retryDelayMs(0), 300);
    assert.equal(retryDelayMs(1), 600);
    assert.equal(retryDelayMs(2), 1200);
});

/* ------------------------------------------------------------------ *
 * 层次顺序
 * ------------------------------------------------------------------ */

test("换源层次从快到慢", () => {
    assert.deepEqual(fallbackLayers, [
        "same-platform",
        "local-sheet",
        "cross-platform",
    ]);
});

test("跨平台候选按条目展开音质，不再固定 standard", () => {
    const items = [
        { platform: "qq", id: "1", title: "A", artist: "B" },
        { platform: "kugou", id: "2", title: "A", artist: "B" },
    ];
    const attempts = buildCandidateAttempts(items, "super", 2);
    assert.equal(attempts.length, 8);
    assert.deepEqual(attempts.slice(0, 4).map((it) => it.quality), ["standard", "super", "high", "low"]);
    assert.equal(attempts[4].musicItem.platform, "kugou");
});

test("候选上限限制展开数量，避免救援请求无限增长", () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ platform: "qq", id: String(i) }));
    assert.equal(buildCandidateAttempts(items, "standard", 3).length, 12);
});


// ── 导出契约（逐个补齐 pure 模块导出覆盖）──────────────────────
// 这些导出此前只被模块内部函数间接使用、测试里没有直接断言。
// 用动态 import 自包含地取到模块，避免改动上面的 import 列表。
test("导出契约：抓取超时 8000 / 重试上限 2", async () => {
    const m = await import("./pure.ts");
    assert.equal(m.SOURCE_FETCH_TIMEOUT, 8000);
    assert.equal(m.TRANSIENT_RETRY_LIMIT, 2);
});
