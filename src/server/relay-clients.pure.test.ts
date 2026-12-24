import assert from "node:assert/strict";
import test from "node:test";
import {
    countOnlineClients,
    hasOnlineClients,
    makeClientId,
    normalizeClientId,
    pruneExpiredClients,
    registerClient,
    touchClient,
    RELAY_CLIENT_TTL,
    type IRelayClientMap,
} from "./relay-clients.pure.ts";

const TTL = RELAY_CLIENT_TTL;

test("默认 TTL 是 90 秒（与服务端 CLIENT_TTL 一致）", () => {
    assert.equal(RELAY_CLIENT_TTL, 90 * 1000);
});

test("注册后在线数为 1", () => {
    const clients: IRelayClientMap = new Map();
    assert.equal(registerClient(clients, "abc", 1000), 1);
    assert.equal(hasOnlineClients(clients, 1000), true);
});

test("重复注册不重复计数", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "abc", 1000);
    assert.equal(registerClient(clients, "abc", 2000), 1);
    assert.equal(clients.size, 1);
});

test("多个客户端各自计数", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "a", 1000);
    registerClient(clients, "b", 1000);
    assert.equal(countOnlineClients(clients, 1000), 2);
});

test("未注册过的客户端 poll 不算在线（外部探测污染的修复点）", () => {
    const clients: IRelayClientMap = new Map();
    // 外部探测直接 poll，没注册过
    touchClient(clients, "external-crawler", 1000);
    assert.equal(countOnlineClients(clients, 1000), 0);
    assert.equal(hasOnlineClients(clients, 1000), false);
    // 且不留下记录
    assert.equal(clients.size, 0);
});

test("注册过的客户端 poll 续期", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "abc", 1000);
    // 过了 80 秒后心跳
    assert.equal(touchClient(clients, "abc", 1000 + 80_000), 1);
    // 到 80+TTL 时刻仍然在线（因为刚续过）
    assert.equal(hasOnlineClients(clients, 1000 + 80_000 + TTL - 1), true);
});

test("心跳过期后离线，计数归零", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "abc", 1000);
    assert.equal(hasOnlineClients(clients, 1000 + TTL), false);
    assert.equal(countOnlineClients(clients, 1000 + TTL), 0);
});

test("过期条目会被顺手清掉，计数不单调增长", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "a", 1000);
    registerClient(clients, "b", 1000);
    assert.equal(clients.size, 2);
    countOnlineClients(clients, 1000 + TTL + 1);
    assert.equal(clients.size, 0);
});

test("一个客户端过期、另一个仍在线", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "a", 1000);
    registerClient(clients, "b", 1000);
    touchClient(clients, "b", 1000 + 80_000);
    // a 过期、b 仍新鲜
    assert.equal(countOnlineClients(clients, 1000 + 100_000), 1);
    assert.equal(clients.size, 1);
});

test("空客户端标识归一到固定 key", () => {
    assert.equal(normalizeClientId(""), "__anonymous__");
    assert.equal(normalizeClientId("   "), "__anonymous__");
    assert.equal(normalizeClientId(undefined), "__anonymous__");
    assert.equal(normalizeClientId(" x "), "x");
});

test("匿名 poll 不会把在线数抬上去", () => {
    const clients: IRelayClientMap = new Map();
    touchClient(clients, "", 1000);
    touchClient(clients, undefined, 2000);
    assert.equal(countOnlineClients(clients, 2000), 0);
});

test("pruneExpiredClients 清掉过期项并返回清理数", () => {
    const clients: IRelayClientMap = new Map();
    registerClient(clients, "a", 1000);
    registerClient(clients, "b", 1000);
    assert.equal(pruneExpiredClients(clients, 1000 + TTL + 1), 2);
    assert.equal(clients.size, 0);
});

test("makeClientId 稳定且可区分", () => {
    const id1 = makeClientId(() => 0.5, 1000);
    const id2 = makeClientId(() => 0.9, 1000);
    assert.notEqual(id1, id2);
    assert.ok(id1.length > 0);
    // 同一个输入产生同一个 id
    assert.equal(makeClientId(() => 0.5, 1000), id1);
});
