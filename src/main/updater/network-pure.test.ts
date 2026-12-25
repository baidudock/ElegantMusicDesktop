import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseProxyEndpoint } from "./network-pure.ts";

describe("更新通道代理地址解析", () => {
    it("解析 host:port", () => {
        const endpoint = parseProxyEndpoint("127.0.0.1:15236");
        assert.deepEqual(endpoint, {
            host: "127.0.0.1",
            port: 15236,
            protocol: "http",
        });
    });

    it("缺端口时按 80 处理", () => {
        const endpoint = parseProxyEndpoint("proxy.local");
        assert.deepEqual(endpoint, {
            host: "proxy.local",
            port: 80,
            protocol: "http",
        });
    });

    it("解析带认证的地址", () => {
        const endpoint = parseProxyEndpoint("alice:s3cret@10.0.0.9:8888");
        assert.equal(endpoint?.host, "10.0.0.9");
        assert.equal(endpoint?.port, 8888);
        assert.deepEqual(endpoint?.auth, {
            username: "alice",
            password: "s3cret",
        });
    });

    it("只有用户名没有密码也能解析", () => {
        const endpoint = parseProxyEndpoint("bob@10.0.0.9:8888");
        assert.equal(endpoint?.host, "10.0.0.9");
        assert.deepEqual(endpoint?.auth, { username: "bob", password: "" });
    });

    it("密码里含冒号时只按第一个冒号切分", () => {
        const endpoint = parseProxyEndpoint("bob:pa:ss@10.0.0.9:8888");
        assert.deepEqual(endpoint?.auth, { username: "bob", password: "pa:ss" });
    });

    it("空地址返回 null", () => {
        assert.equal(parseProxyEndpoint(""), null);
    });

    it("只有 @ 没有主机名返回 null", () => {
        assert.equal(parseProxyEndpoint("@"), null);
    });
});
