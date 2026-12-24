import assert from "node:assert/strict";
import test from "node:test";
import {
    CLIENT_IP_HEADERS,
    mergeClientIpHeaders,
    pickClientIpHeaders,
} from "./client-context.pure.ts";

test("提取 Cloudflare / Render 注入的客户端 IP 头", () => {
    const picked = pickClientIpHeaders({
        host: "musicfree-web.onrender.com",
        "cf-connecting-ip": "39.182.6.135",
        "x-forwarded-for": "39.182.6.135, 162.158.216.218",
        "cf-ipcountry": "CN",
        cookie: "secret=1",
    });
    assert.deepEqual(picked, {
        "cf-connecting-ip": "39.182.6.135",
        "x-forwarded-for": "39.182.6.135, 162.158.216.218",
        "cf-ipcountry": "CN",
    });
});

test("数组形式的头取第一项，空白值忽略", () => {
    const picked = pickClientIpHeaders({
        "cf-connecting-ip": [" 1.2.3.4 ", "5.6.7.8"],
        "true-client-ip": "   ",
    });
    assert.deepEqual(picked, { "cf-connecting-ip": "1.2.3.4" });
});

test("只提取白名单内的头，不泄露 Cookie / Authorization", () => {
    const picked = pickClientIpHeaders({
        cookie: "session=abc",
        authorization: "Bearer xyz",
        "x-api-key": "k",
    });
    assert.deepEqual(picked, {});
    assert.equal(CLIENT_IP_HEADERS.includes("cookie" as never), false);
});

test("合并时插件头优先，客户端 IP 头补齐", () => {
    const merged = mergeClientIpHeaders(
        { "user-agent": "Mozilla/5.0", referer: "https://www.kugou.com/" },
        { "cf-connecting-ip": "39.182.6.135", "x-forwarded-for": "39.182.6.135" },
    );
    assert.equal(merged["user-agent"], "Mozilla/5.0");
    assert.equal(merged.referer, "https://www.kugou.com/");
    assert.equal(merged["cf-connecting-ip"], "39.182.6.135");
    assert.equal(merged["x-forwarded-for"], "39.182.6.135");
});

test("客户端 IP 头不覆盖插件显式指定的同名头", () => {
    const merged = mergeClientIpHeaders(
        { "cf-connecting-ip": "override" },
        { "cf-connecting-ip": "39.182.6.135" },
    );
    assert.equal(merged["cf-connecting-ip"], "override");
});
