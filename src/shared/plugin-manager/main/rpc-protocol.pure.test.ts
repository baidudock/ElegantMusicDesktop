import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    DEFAULT_HOST_REQUEST_TIMEOUT_MS,
    DEFAULT_RPC_TIMEOUT_MS,
    canRegisterResultRescueAcrossProcess,
    checkArgsTransferable,
    checkReturnValueTransferable,
    createIdAllocator,
    decideExecutionMode,
    isStructuredCloneable,
    validateFrame,
} from "./rpc-protocol.pure.ts";

describe("isStructuredCloneable", () => {
    it("基础类型可克隆", () => {
        assert.equal(isStructuredCloneable(null), true);
        assert.equal(isStructuredCloneable("x"), true);
        assert.equal(isStructuredCloneable(1), true);
        assert.equal(isStructuredCloneable(true), true);
        assert.equal(isStructuredCloneable(undefined), true);
    });

    it("NaN 与 Infinity 不可克隆", () => {
        assert.equal(isStructuredCloneable(NaN), false);
        assert.equal(isStructuredCloneable(Infinity), false);
    });

    it("函数与 Symbol 不可克隆", () => {
        assert.equal(isStructuredCloneable(() => 1), false);
        assert.equal(isStructuredCloneable(Symbol("x")), false);
    });

    it("Date / RegExp / TypedArray 可克隆", () => {
        assert.equal(isStructuredCloneable(new Date()), true);
        assert.equal(isStructuredCloneable(/abc/g), true);
        assert.equal(isStructuredCloneable(new Uint8Array([1, 2])), true);
        assert.equal(isStructuredCloneable(new ArrayBuffer(4)), true);
    });

    it("普通对象与数组可克隆", () => {
        assert.equal(isStructuredCloneable({ a: 1, b: "x" }), true);
        assert.equal(isStructuredCloneable([1, "a", { b: 2 }]), true);
        assert.equal(isStructuredCloneable({ a: [1, { b: 2 }] }), true);
    });

    it("类实例不可克隆（方法会丢失）", () => {
        class Storage {
            getItem() {
                return "x";
            }
        }
        assert.equal(isStructuredCloneable(new Storage()), false);
    });

    it("带 Symbol 键的对象不可克隆", () => {
        const sym = Symbol.for("local-file-path");
        const obj: Record<string | symbol, unknown> = { a: 1 };
        obj[sym] = "x";
        assert.equal(isStructuredCloneable(obj), false);
    });

    it("嵌套里的类实例也会被识别", () => {
        class Foo {}
        assert.equal(isStructuredCloneable({ list: [new Foo()] }), false);
    });

    it("循环引用不会栈溢出（深度上限）", () => {
        const a: Record<string, unknown> = { name: "a" };
        a.self = a;
        assert.equal(isStructuredCloneable(a), false);
    });
});

describe("checkReturnValueTransferable", () => {
    it("普通对象放行", () => {
        const r = checkReturnValueTransferable({ isEnd: true, data: [] });
        assert.equal(r.ok, true);
    });

    it("类实例拒绝并说明原因", () => {
        class Storage {}
        const r = checkReturnValueTransferable(new Storage());
        assert.equal(r.ok, false);
        assert.match(r.reason, /类实例/);
    });

    it("含函数的返回值拒绝", () => {
        const r = checkReturnValueTransferable({ fn: () => 1 });
        assert.equal(r.ok, false);
    });
});

describe("checkArgsTransferable", () => {
    it("普通参数放行", () => {
        assert.equal(checkArgsTransferable(["query", 1, true]).ok, true);
    });

    it("非数组拒绝", () => {
        assert.equal(checkArgsTransferable({} as any).ok, false);
    });

    it("含类实例的参数拒绝", () => {
        class Foo {}
        assert.equal(checkArgsTransferable([new Foo()]).ok, false);
    });
});

describe("validateFrame", () => {
    it("接受合法 call 帧", () => {
        const r = validateFrame({ type: "call", id: 1, method: "search", args: [] });
        assert.equal(r.ok, true);
        assert.equal(r.frame?.type, "call");
    });

    it("接受合法 ready 帧", () => {
        const r = validateFrame({ type: "ready", pluginHash: "abc" });
        assert.equal(r.ok, true);
    });

    it("非对象拒绝", () => {
        assert.equal(validateFrame(null).ok, false);
        assert.equal(validateFrame("x").ok, false);
        assert.equal(validateFrame(123).ok, false);
    });

    it("未知帧类型拒绝", () => {
        const r = validateFrame({ type: "evil", id: 1 });
        assert.equal(r.ok, false);
        assert.match(r.reason, /未知帧类型/);
    });

    it("缺 id 的 call 帧拒绝", () => {
        assert.equal(validateFrame({ type: "call", method: "x", args: [] }).ok, false);
    });

    it("缺 method 的 call 帧拒绝", () => {
        assert.equal(validateFrame({ type: "call", id: 1, args: [] }).ok, false);
    });

    it("args 非数组的 call 帧拒绝", () => {
        assert.equal(
            validateFrame({ type: "call", id: 1, method: "x", args: {} }).ok,
            false,
        );
    });

    it("缺 capability 的 host-request 帧拒绝", () => {
        assert.equal(validateFrame({ type: "host-request", id: 1, args: [] }).ok, false);
    });

    it("缺 message 的 error 帧拒绝", () => {
        assert.equal(validateFrame({ type: "error", id: 1 }).ok, false);
    });

    it("level 非法的 log 帧拒绝", () => {
        assert.equal(
            validateFrame({ type: "log", level: "trace", message: "x" }).ok,
            false,
        );
    });

    it("合法的 log 帧放行", () => {
        assert.equal(
            validateFrame({ type: "log", level: "warn", message: "x" }).ok,
            true,
        );
    });
});

describe("decideExecutionMode", () => {
    it("无硬依赖 -> 走子进程", () => {
        const r = decideExecutionMode({
            auditLevel: "clean",
            ready: true,
            blockers: [],
        });
        assert.equal(r.mode, "utility");
    });

    it("有硬依赖 -> 走 legacy", () => {
        const r = decideExecutionMode({
            auditLevel: "critical",
            ready: false,
            blockers: ["process.mainModule", "electron"],
        });
        assert.equal(r.mode, "legacy");
        assert.match(r.reason, /process\.mainModule/);
    });

    it("ready 为 true 但仍有 blockers -> 走 legacy（不信任矛盾输入）", () => {
        const r = decideExecutionMode({
            auditLevel: "warning",
            ready: true,
            blockers: ["require-fs"],
        });
        assert.equal(r.mode, "legacy");
    });

    it("warning 等级但无硬依赖 -> 仍可走子进程", () => {
        const r = decideExecutionMode({
            auditLevel: "warning",
            ready: true,
            blockers: [],
        });
        assert.equal(r.mode, "utility");
    });

    it("宿主不支持 utilityProcess -> 走 legacy（网页版服务端场景）", () => {
        const r = decideExecutionMode({
            auditLevel: "clean",
            ready: true,
            blockers: [],
            hostSupportsUtilityProcess: false,
        });
        assert.equal(r.mode, "legacy");
        assert.match(r.reason, /utilityProcess/);
    });

    it("宿主不支持 utilityProcess 时，硬阻塞插件仍走 legacy", () => {
        const r = decideExecutionMode({
            auditLevel: "critical",
            ready: false,
            blockers: ["process.mainModule"],
            hostSupportsUtilityProcess: false,
        });
        assert.equal(r.mode, "legacy");
    });

    it("宿主支持 utilityProcess 时不受该维度影响", () => {
        const r = decideExecutionMode({
            auditLevel: "clean",
            ready: true,
            blockers: [],
            hostSupportsUtilityProcess: true,
        });
        assert.equal(r.mode, "utility");
    });
});

describe("createIdAllocator", () => {
    it("从 1 开始递增", () => {
        const alloc = createIdAllocator();
        assert.equal(alloc.next(), 1);
        assert.equal(alloc.next(), 2);
        assert.equal(alloc.next(), 3);
    });

    it("可指定起始值", () => {
        const alloc = createIdAllocator(100);
        assert.equal(alloc.next(), 100);
    });

    it("两个分配器互不干扰", () => {
        const a = createIdAllocator();
        const b = createIdAllocator();
        assert.equal(a.next(), 1);
        assert.equal(b.next(), 1);
    });
});

describe("canRegisterResultRescueAcrossProcess", () => {
    it("跨进程不能注册结果补救钩子（handler 是函数，传不过去）", () => {
        assert.equal(canRegisterResultRescueAcrossProcess(), false);
    });
});

describe("超时常量", () => {
    it("默认超时为 30s / 15s", () => {
        assert.equal(DEFAULT_RPC_TIMEOUT_MS, 30000);
        assert.equal(DEFAULT_HOST_REQUEST_TIMEOUT_MS, 15000);
    });
});
