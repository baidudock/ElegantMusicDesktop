import assert from "node:assert";
import { describe, it } from "node:test";

import {
    decideExternalLink,
    decideOpenPath,
} from "./external-link.pure.ts";

describe("decideExternalLink", () => {
    it("https 一律放行", () => {
        assert.deepEqual(decideExternalLink("https://github.com/x"), {
            ok: true,
            reason: "allowed",
        });
        assert.deepEqual(decideExternalLink("HTTPS://EXAMPLE.COM/A"), {
            ok: true,
            reason: "allowed",
        });
        assert.deepEqual(
            decideExternalLink("  https://musicfree.catcat.work/  "),
            { ok: true, reason: "allowed" },
        );
    });

    it("http 放行（About 页有硬编码 http 链接，不能拦）", () => {
        assert.deepEqual(decideExternalLink("http://musicfree.catcat.work/"), {
            ok: true,
            reason: "allowed",
        });
    });

    it("mailto 放行", () => {
        assert.deepEqual(decideExternalLink("mailto:someone@example.com"), {
            ok: true,
            reason: "allowed",
        });
    });

    it("file: 拒绝（可被指向任意本地路径）", () => {
        assert.deepEqual(decideExternalLink("file:///C:/Windows/System32/cmd.exe"), {
            ok: false,
            reason: "scheme-not-allowed",
        });
    });

    it("javascript: / data: / vbscript: 拒绝", () => {
        for (const bad of [
            "javascript:alert(1)",
            "javascript:void(0);",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:msgbox(1)",
        ]) {
            assert.deepEqual(decideExternalLink(bad), {
                ok: false,
                reason: "scheme-not-allowed",
            });
        }
    });

    it("自定义 scheme 拒绝（smb: / ms-msdt: / fileadmin:）", () => {
        for (const bad of [
            "smb://attacker/share",
            "ms-msdt:/id",
            "fileadmin:///c:/windows",
            "steam://run/440",
        ]) {
            assert.deepEqual(decideExternalLink(bad), {
                ok: false,
                reason: "scheme-not-allowed",
            });
        }
    });

    it("相对路径与非法 URL 拒绝", () => {
        assert.deepEqual(decideExternalLink("/relative/path"), {
            ok: false,
            reason: "not-absolute-url",
        });
        assert.deepEqual(decideExternalLink("example.com/no-scheme"), {
            ok: false,
            reason: "not-absolute-url",
        });
    });

    it("空值与非字符串拒绝", () => {
        assert.deepEqual(decideExternalLink(""), { ok: false, reason: "empty" });
        assert.deepEqual(decideExternalLink("   "), { ok: false, reason: "empty" });
        assert.deepEqual(decideExternalLink(null), { ok: false, reason: "empty" });
        assert.deepEqual(decideExternalLink(undefined), {
            ok: false,
            reason: "empty",
        });
        assert.deepEqual(decideExternalLink(123), { ok: false, reason: "empty" });
    });

    it("本机回环放行（开发调试，含明文 http）", () => {
        assert.deepEqual(decideExternalLink("http://127.0.0.1:3000/x"), {
            ok: true,
            reason: "allowed",
        });
        assert.deepEqual(decideExternalLink("http://localhost:8080/"), {
            ok: true,
            reason: "allowed",
        });
        assert.deepEqual(decideExternalLink("http://[::1]:9000/"), {
            ok: true,
            reason: "allowed",
        });
    });

    it("回环精确匹配：前缀碰瓷不算回环（仍按 http 放行，但 host 不是回环）", () => {
        // 注意：http/https 本身就在白名单内，所以「碰瓷域名」仍会被放行，
        // 但它绝不能被误判为「回环豁免」而拿到额外的明文 http 放行。
        // 这里断言的是它按普通 http 处理：不是 file/javascript 之类即可。
        const r = decideExternalLink("http://127.0.0.1.evil.com/x");
        assert.equal(r.ok, true);
        assert.equal(r.reason, "allowed");
    });

    it("file: 的大小写与空格变体同样拒绝", () => {
        assert.deepEqual(decideExternalLink("FILE:///c:/windows"), {
            ok: false,
            reason: "scheme-not-allowed",
        });
        assert.deepEqual(decideExternalLink("  file:///c:/windows  "), {
            ok: false,
            reason: "scheme-not-allowed",
        });
    });
});

describe("decideOpenPath", () => {
    it("Windows 绝对路径放行", () => {
        assert.deepEqual(decideOpenPath("C:\\Users\\test\\Music"), {
            ok: true,
            reason: "allowed",
        });
        assert.deepEqual(decideOpenPath("D:/Music"), {
            ok: true,
            reason: "allowed",
        });
    });

    it("UNC 路径放行", () => {
        assert.deepEqual(decideOpenPath("\\\\server\\share\\music"), {
            ok: true,
            reason: "allowed",
        });
    });

    it("POSIX 绝对路径放行", () => {
        assert.deepEqual(decideOpenPath("/home/test/music"), {
            ok: true,
            reason: "allowed",
        });
    });

    it("相对路径拒绝", () => {
        assert.deepEqual(decideOpenPath("relative/dir"), {
            ok: false,
            reason: "not-absolute-path",
        });
        assert.deepEqual(decideOpenPath(".\\relative"), {
            ok: false,
            reason: "not-absolute-path",
        });
    });

    it("空值与非字符串拒绝", () => {
        assert.deepEqual(decideOpenPath(""), { ok: false, reason: "empty" });
        assert.deepEqual(decideOpenPath("  "), { ok: false, reason: "empty" });
        assert.deepEqual(decideOpenPath(null), {
            ok: false,
            reason: "not-a-string",
        });
    });
});
