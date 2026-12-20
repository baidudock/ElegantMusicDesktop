/**
 * 引用计数与导入合并的单元测试。
 *
 * 这个文件只依赖 `pure.ts`（纯函数、零运行时依赖），所以能被 node:test 直接加载。
 */

import assert from "node:assert";
import { describe, it } from "node:test";

import {
    getMusicKey,
    getRefCount,
    importSnapshot,
    rebuildRefCounts,
    removeSourceMaps,
} from "./pure.ts";
import type { ILibraryData, ILibrarySnapshot } from "./types.ts";
import { refCountKey } from "../../common/library-keys.ts";

function emptyData(): ILibraryData {
    return {
        version: 1,
        updatedAt: 0,
        sheets: [],
        musicStore: [],
        musicMeta: [],
        musicMv: [],
        musicDuration: [],
        musicSourceMap: [],
        starredMusicSheets: [],
    };
}

function song(platform: string, id: string, title = "歌") {
    return { platform, id, title, artist: "人", album: "", artwork: "", duration: 100 };
}

describe("引用计数", () => {
    it("按歌单里的引用数重新计算", () => {
        const data = emptyData();
        data.sheets = [
            {
                id: "a",
                title: "A",
                platform: "本地",
                musicList: [
                    { platform: "QQ音乐", id: "1" },
                    { platform: "QQ音乐", id: "2" },
                ],
            },
            {
                id: "b",
                title: "B",
                platform: "本地",
                musicList: [{ platform: "QQ音乐", id: "1" }],
            },
        ];
        data.musicStore = [song("QQ音乐", "1"), song("QQ音乐", "2")];

        rebuildRefCounts(data);

        assert.equal(getRefCount(data.musicStore[0]), 2);
        assert.equal(getRefCount(data.musicStore[1]), 1);
    });

    it("没人引用的歌会被清掉", () => {
        const data = emptyData();
        data.musicStore = [song("QQ音乐", "1"), song("QQ音乐", "2")];
        data.sheets = [
            {
                id: "a",
                title: "A",
                platform: "本地",
                musicList: [{ platform: "QQ音乐", id: "1" }],
            },
        ];

        rebuildRefCounts(data);

        assert.equal(data.musicStore.length, 1);
        assert.equal(data.musicStore[0].id, "1");
    });

    it("带内部数据（比如关联歌词）的歌即使没人引用也留着", () => {
        const data = emptyData();
        const orphan: any = song("QQ音乐", "1");
        orphan["$"] = { associatedLrc: { id: "x" } };
        data.musicStore = [orphan];

        rebuildRefCounts(data);

        assert.equal(data.musicStore.length, 1);
        assert.equal(getRefCount(data.musicStore[0]), 0);
    });

    it("老 Dexie 数据没有计数也能数出来", () => {
        // 模拟从 IndexedDB 读出来的数据：没有 $ref 字段
        const data = emptyData();
        data.sheets = [
            {
                id: "a",
                title: "A",
                platform: "本地",
                musicList: [{ platform: "QQ音乐", id: "1" }],
            },
            {
                id: "b",
                title: "B",
                platform: "本地",
                musicList: [{ platform: "QQ音乐", id: "1" }],
            },
        ];
        data.musicStore = [song("QQ音乐", "1")];

        rebuildRefCounts(data);

        assert.equal(data.musicStore[0][refCountKey], 2);
    });
});

describe("导入合并", () => {
    function snapshot(): ILibrarySnapshot {
        return {
            sheets: [
                {
                    id: "a",
                    title: "歌单 A",
                    platform: "本地",
                    musicList: [{ platform: "QQ音乐", id: "1" }],
                },
            ],
            musicStore: [song("QQ音乐", "1")],
            musicMeta: [{ platform: "QQ音乐", id: "1", title: "改过的名字" }],
            musicMv: [],
            musicDuration: [{ platform: "QQ音乐", id: "1", duration: 233 }],
            musicSourceMap: [
                {
                    platform: "QQ音乐",
                    id: "1",
                    toPlatform: "网易云",
                    toId: "2",
                },
            ],
            starredMusicSheets: [
                { platform: "网易云", id: "9", title: "收藏的歌单" },
            ],
        };
    }

    it("merge 会补上缺失的歌单", () => {
        const data = emptyData();
        const result = importSnapshot(data, snapshot(), "merge");

        assert.equal(result.sheetsAdded, 1);
        assert.equal(result.sheetsSkipped, 0);
        assert.equal(data.sheets.length, 1);
        assert.equal(data.musicMeta.length, 1);
        assert.equal(data.musicDuration.length, 1);
        assert.equal(data.musicSourceMap.length, 1);
        assert.equal(data.starredMusicSheets.length, 1);
    });

    it("merge 不会覆盖服务端已有的歌单", () => {
        const data = emptyData();
        data.sheets = [
            {
                id: "a",
                title: "我在 Web 端改过的名字",
                platform: "本地",
                musicList: [],
            },
        ];

        const result = importSnapshot(data, snapshot(), "merge");

        assert.equal(result.sheetsAdded, 0);
        assert.equal(result.sheetsSkipped, 1);
        assert.equal(data.sheets[0].title, "我在 Web 端改过的名字");
    });

    it("overwrite 会整份替换", () => {
        const data = emptyData();
        data.sheets = [
            { id: "old", title: "旧歌单", platform: "本地", musicList: [] },
        ];
        data.musicStore = [song("QQ音乐", "stale")];

        const result = importSnapshot(data, snapshot(), "overwrite");

        assert.equal(result.mode, "overwrite");
        assert.equal(data.sheets.length, 1);
        assert.equal(data.sheets[0].id, "a");
        assert.equal(
            data.musicStore.find((it) => it.id === "stale"),
            undefined,
        );
    });

    it("导入后会重算引用计数", () => {
        const data = emptyData();
        importSnapshot(data, snapshot(), "merge");

        const music = data.musicStore.find((it) => it.id === "1");
        assert.ok(music);
        assert.equal(getRefCount(music), 1);
    });

    it("重复导入同一个快照不会产生重复歌单", () => {
        const data = emptyData();
        importSnapshot(data, snapshot(), "merge");
        const second = importSnapshot(data, snapshot(), "merge");

        assert.equal(second.sheetsAdded, 0);
        assert.equal(second.sheetsSkipped, 1);
        assert.equal(data.sheets.length, 1);
    });
});

describe("工具函数", () => {
    it("歌曲唯一键是 platform@id", () => {
        assert.equal(getMusicKey("QQ音乐", "123"), "QQ音乐@123");
    });
});


// ── 导出契约（逐个补齐 pure 模块导出覆盖）──────────────────────
// 这些导出此前只被模块内部函数间接使用、测试里没有直接断言。
// 用动态 import 自包含地取到模块，避免改动上面的 import 列表。
it("导出契约：findSheet / findMusic / isOrphan 与排序键", async () => {
    const m = await import("./pure.ts");
    assert.equal(m.sortIndexKey, "$sortIndex");
    assert.equal(m.timeStampKey, "$timeStamp");
    const data = {
        sheets: [{ id: "s1" }],
        musicStore: [{ platform: "p", id: "1" }],
    } as unknown as Parameters<typeof m.findSheet>[0];
    assert.equal(m.findSheet(data, "s1")?.id, "s1");
    assert.equal(m.findSheet(data, "missing"), undefined);
    assert.equal(m.findMusic(data, "p", "1")?.id, "1");
    assert.equal(m.findMusic(data, "p", "2"), undefined);
    const orphan = {} as unknown as Parameters<typeof m.isOrphan>[0];
    assert.equal(m.isOrphan(orphan), true);
    const kept = { $: "lyric" } as unknown as Parameters<typeof m.isOrphan>[0];
    assert.equal(m.isOrphan(kept), false);
});

describe("批量删除换源映射", () => {
    function withMaps() {
        const data = emptyData();
        data.musicSourceMap = [
            { platform: "QQ音乐", id: "1", toPlatform: "网易云", toId: "2" },
            { platform: "网易云", id: "2", toPlatform: "酷狗", toId: "3" },
            { platform: "酷狗", id: "3", toPlatform: "QQ音乐", toId: "4" },
        ];
        return data;
    }

    it("按引用批量删除，返回实际删掉的条数", () => {
        const data = withMaps();
        const removed = removeSourceMaps(data, [
            { platform: "QQ音乐", id: "1" },
            { platform: "酷狗", id: "3" },
        ]);
        assert.equal(removed, 2);
        assert.equal(data.musicSourceMap.length, 1);
        assert.equal(data.musicSourceMap[0].platform, "网易云");
    });

    it("引用为空 → 什么都不删", () => {
        const data = withMaps();
        const removed = removeSourceMaps(data, []);
        assert.equal(removed, 0);
        assert.equal(data.musicSourceMap.length, 3);
    });

    it("引用不存在的条目 → 不报错，删 0 条", () => {
        const data = withMaps();
        const removed = removeSourceMaps(data, [
            { platform: "不存在的平台", id: "999" },
        ]);
        assert.equal(removed, 0);
        assert.equal(data.musicSourceMap.length, 3);
    });

    it("引用里有重复 → 只删一次", () => {
        const data = withMaps();
        const removed = removeSourceMaps(data, [
            { platform: "QQ音乐", id: "1" },
            { platform: "QQ音乐", id: "1" },
        ]);
        assert.equal(removed, 1);
        assert.equal(data.musicSourceMap.length, 2);
    });

    it("platform 与 id 里带 @ 也不会误匹配", () => {
        const data = emptyData();
        data.musicSourceMap = [
            { platform: "a@b", id: "c", toPlatform: "x", toId: "y" },
            { platform: "a", id: "b@c", toPlatform: "x", toId: "y" },
        ];
        // 只删第一个 —— 第二个的 (platform,id) 是 ('a','b@c')，不该被误删
        const removed = removeSourceMaps(data, [
            { platform: "a@b", id: "c" },
        ]);
        assert.equal(removed, 1);
        assert.equal(data.musicSourceMap.length, 1);
        assert.equal(data.musicSourceMap[0].platform, "a");
        assert.equal(data.musicSourceMap[0].id, "b@c");
    });
});
