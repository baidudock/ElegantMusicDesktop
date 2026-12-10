import assert from "node:assert/strict";
import test from "node:test";
import {
    appendToQueue,
    getQueueIdentityKey,
} from "./queue-append.ts";

interface ITestSong {
    platform: string;
    id: string;
    title?: string;
}

function song(id: string, platform = "local"): ITestSong {
    return { platform, id };
}

test("getQueueIdentityKey：platform + id 唯一标识一首歌", () => {
    assert.equal(
        getQueueIdentityKey({ platform: "local", id: "a" }),
        "local::a",
    );
});

test("getQueueIdentityKey：不同平台同名歌算不同歌", () => {
    assert.notEqual(
        getQueueIdentityKey({ platform: "local", id: "a" }),
        getQueueIdentityKey({ platform: "netease", id: "a" }),
    );
});

test("appendToQueue：空批次什么都不做", () => {
    const oldQueue = [song("a"), song("b")];
    const result = appendToQueue(oldQueue, []);
    assert.deepEqual(result.appended, []);
    assert.deepEqual(result.skipped, []);
});

test("appendToQueue：整批追加到队尾", () => {
    const oldQueue = [song("a"), song("b")];
    const result = appendToQueue(oldQueue, [song("c"), song("d")]);
    assert.equal(result.appended.length, 2);
    assert.equal(result.skipped.length, 0);
    assert.deepEqual(
        [...oldQueue, ...result.appended].map((it) => it.id),
        ["a", "b", "c", "d"],
    );
});

test("appendToQueue：已在队列里的歌被跳过", () => {
    const oldQueue = [song("a"), song("b")];
    const result = appendToQueue(oldQueue, [song("b"), song("c")]);
    assert.deepEqual(
        result.appended.map((it) => it.id),
        ["c"],
    );
    assert.deepEqual(
        result.skipped.map((it) => it.id),
        ["b"],
    );
});

test("appendToQueue：本批内部重复只入队一次", () => {
    const result = appendToQueue([], [song("a"), song("a"), song("b")]);
    assert.deepEqual(
        result.appended.map((it) => it.id),
        ["a", "b"],
    );
    assert.equal(result.skipped.length, 1);
});

test("appendToQueue：同 id 不同平台视为不同歌，各自入队", () => {
    const result = appendToQueue(
        [song("a", "local")],
        [song("a", "netease")],
    );
    assert.equal(result.appended.length, 1);
    assert.equal(result.skipped.length, 0);
});

test("appendToQueue：跨平台重复被正确识别", () => {
    const result = appendToQueue(
        [song("a", "netease")],
        [song("a", "netease")],
    );
    assert.equal(result.appended.length, 0);
    assert.equal(result.skipped.length, 1);
});

test("appendToQueue：空项被忽略", () => {
    const result = appendToQueue([], [
        song("a"),
        null as unknown as ITestSong,
        song("b"),
    ]);
    assert.deepEqual(
        result.appended.map((it) => it.id),
        ["a", "b"],
    );
});

test("appendToQueue：不改动旧队列本身", () => {
    const oldQueue = [song("a")];
    appendToQueue(oldQueue, [song("b")]);
    assert.equal(oldQueue.length, 1);
    assert.equal(oldQueue[0].id, "a");
});
