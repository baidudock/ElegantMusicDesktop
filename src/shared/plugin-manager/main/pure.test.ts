import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildPluginIdentity,
    classifyPluginSource,
    compareVersion,
    decideInstallAcceptance,
    decideRemoteInstallUrl,
    extractManifestPluginUrls,
    findPluginByHashOrPlatform,
    isInstalledVersionNewer,
    isParsableVersion,
    isParseFailed,
    isPluginScriptFile,
    resolveReusableHash,
    shouldIncludePlugin,
} from "./pure.ts";

describe("插件解析状态", () => {
    it("hash 为空即视为解析失败", () => {
        assert.equal(isParseFailed({ hash: "", name: "netease" }), true);
        assert.equal(isParseFailed({ hash: undefined }), true);
        assert.equal(isParseFailed({}), true);
    });

    it("有 hash 即为解析成功", () => {
        assert.equal(isParseFailed({ hash: "abc123", name: "netease" }), false);
    });
});

describe("插件身份构建", () => {
    it("正常插件返回身份", () => {
        const identity = buildPluginIdentity("netease", "hash1");
        assert.equal(identity?.name, "netease");
        assert.equal(identity?.hash, "hash1");
    });

    it("插件名为空返回 null", () => {
        assert.equal(buildPluginIdentity("", "hash1"), null);
        assert.equal(buildPluginIdentity(undefined, "hash1"), null);
        assert.equal(buildPluginIdentity(null, "hash1"), null);
    });
});

describe("安装准入", () => {
    it("解析失败的插件拒绝安装", () => {
        const reason = decideInstallAcceptance(
            { name: "netease", hash: "" },
            null,
        );
        assert.ok(reason);
        assert.ok(reason.includes("解析"));
    });

    it("正常插件允许安装", () => {
        assert.equal(
            decideInstallAcceptance({ name: "netease", hash: "h1" }, null),
            null,
        );
    });

    it("相同 hash 的重复安装是静默忽略而非拒绝", () => {
        assert.equal(
            decideInstallAcceptance(
                { name: "netease", hash: "h1" },
                { name: "netease", hash: "h1" },
            ),
            null,
        );
    });
});

describe("版本号可解析性", () => {
    it("标准版本号可解析", () => {
        assert.equal(isParsableVersion("1.0.0"), true);
        assert.equal(isParsableVersion("1.0"), true);
        assert.equal(isParsableVersion("1"), true);
        assert.equal(isParsableVersion("1.0.0-beta.1"), true);
    });

    it("非数字段不可解析", () => {
        assert.equal(isParsableVersion("abc"), false);
        assert.equal(isParsableVersion("1.x.0"), false);
        assert.equal(isParsableVersion("v1.0.0"), false);
    });

    it("预发布后缀允许非数字", () => {
        assert.equal(isParsableVersion("1.0.0-rc"), true);
        assert.equal(isParsableVersion("1.0.0-beta.1"), true);
    });

    it("空版本号不可解析", () => {
        assert.equal(isParsableVersion(""), false);
        assert.equal(isParsableVersion("   "), false);
    });
});

describe("版本比较", () => {
    it("补丁版本大的更新", () => {
        assert.equal(compareVersion("1.0.1", "1.0.0"), 1);
        assert.equal(compareVersion("1.0.0", "1.0.1"), -1);
        assert.equal(compareVersion("1.0.0", "1.0.0"), 0);
    });

    it("预发布版小于同版本正式版", () => {
        assert.equal(compareVersion("1.0.0-beta.1", "1.0.0"), -1);
        assert.equal(compareVersion("1.0.0", "1.0.0-beta.1"), 1);
    });

    it("缺省段按 0 处理", () => {
        assert.equal(compareVersion("1.0", "1.0.0"), 0);
        assert.equal(compareVersion("1.0.1", "1.0"), 1);
    });

    it("不可解析的版本号抛错", () => {
        assert.throws(() => compareVersion("1.x.0", "1.0.0"));
        assert.throws(() => compareVersion("abc", "1.0.0"));
    });
});

describe("是否拒绝安装（已装版本更新时）", () => {
    it("已装版本更新时拒绝", () => {
        assert.equal(isInstalledVersionNewer("1.0.1", "1.0.0"), true);
    });

    it("待装版本更新时不拒绝", () => {
        assert.equal(isInstalledVersionNewer("1.0.0", "1.0.1"), false);
    });

    it("版本相同时不拒绝", () => {
        assert.equal(isInstalledVersionNewer("1.0.0", "1.0.0"), false);
    });

    it("缺版本号时不拒绝", () => {
        assert.equal(isInstalledVersionNewer("", "1.0.0"), false);
        assert.equal(isInstalledVersionNewer("1.0.0", ""), false);
        assert.equal(isInstalledVersionNewer(undefined, undefined), false);
    });

    it("版本号格式怪异时不拒绝（宁可放行也不挡住更新）", () => {
        assert.equal(isInstalledVersionNewer("abc", "1.0.0"), false);
        assert.equal(isInstalledVersionNewer("1.0.0", "abc"), false);
    });
});

describe("插件文件识别", () => {
    it(".js 普通文件算插件", () => {
        assert.equal(isPluginScriptFile("netease.js", true), true);
        assert.equal(isPluginScriptFile("NETEASE.JS", true), true);
    });

    it("目录不算插件", () => {
        assert.equal(isPluginScriptFile("subdir.js", false), false);
    });

    it("其它扩展名不算插件", () => {
        assert.equal(isPluginScriptFile("readme.md", true), false);
        assert.equal(isPluginScriptFile("plugin.json", true), false);
    });
});

describe("加载时的去重", () => {
    it("正常插件收录并登记 hash", () => {
        const seen = new Set<string>();
        assert.equal(
            shouldIncludePlugin({ name: "a", hash: "h1" }, seen),
            true,
        );
        assert.equal(seen.has("h1"), true);
    });

    it("hash 重复的不收录", () => {
        const seen = new Set<string>();
        shouldIncludePlugin({ name: "a", hash: "h1" }, seen);
        assert.equal(
            shouldIncludePlugin({ name: "b", hash: "h1" }, seen),
            false,
        );
        assert.equal(seen.size, 1);
    });

    it("解析失败的插件不收录", () => {
        const seen = new Set<string>();
        assert.equal(
            shouldIncludePlugin({ name: "a", hash: "" }, seen),
            false,
        );
        assert.equal(seen.size, 0);
    });
});

describe("沿用旧 hash", () => {
    it("同路径同插件名沿用旧 hash", () => {
        const old = { name: "netease", hash: "old-hash", path: "/p/a.js" };
        assert.equal(resolveReusableHash("/p/a.js", "netease", old), "old-hash");
    });

    it("路径不同不沿用", () => {
        const old = { name: "netease", hash: "old-hash", path: "/p/a.js" };
        assert.equal(resolveReusableHash("/p/b.js", "netease", old), null);
    });

    it("插件名不同不沿用", () => {
        const old = { name: "netease", hash: "old-hash", path: "/p/a.js" };
        assert.equal(resolveReusableHash("/p/a.js", "kuwo", old), null);
    });

    it("没有旧插件时不沿用", () => {
        assert.equal(resolveReusableHash("/p/a.js", "netease", null), null);
        assert.equal(resolveReusableHash("/p/a.js", "netease", undefined), null);
    });
});

describe("安装源识别", () => {
    it(".js 是单文件插件", () => {
        assert.equal(classifyPluginSource("https://x.com/a.js"), "script");
        assert.equal(classifyPluginSource("  https://x.com/a.js  "), "script");
    });

    it(".json 是插件清单", () => {
        assert.equal(classifyPluginSource("https://x.com/a.json"), "manifest");
    });

    it("无法识别时返回 null", () => {
        assert.equal(classifyPluginSource("https://x.com/a.txt"), null);
        assert.equal(classifyPluginSource(""), null);
        assert.equal(classifyPluginSource("   "), null);
    });
});

describe("清单内容解析", () => {
    it("取出插件 URL 列表", () => {
        const urls = extractManifestPluginUrls({
            plugins: [{ url: "https://x.com/a.js" }, { url: "https://x.com/b.js" }],
        });
        assert.deepEqual(urls, ["https://x.com/a.js", "https://x.com/b.js"]);
    });

    it("缺 url 的条目被跳过", () => {
        const urls = extractManifestPluginUrls({
            plugins: [{ url: "https://x.com/a.js" }, {}, { url: 123 }],
        });
        assert.deepEqual(urls, ["https://x.com/a.js"]);
    });

    it("结构不对时返回空数组", () => {
        assert.deepEqual(extractManifestPluginUrls(null), []);
        assert.deepEqual(extractManifestPluginUrls({}), []);
        assert.deepEqual(extractManifestPluginUrls({ plugins: "nope" }), []);
        assert.deepEqual(extractManifestPluginUrls("nope"), []);
    });

    it("URL 首尾空白被去掉", () => {
        const urls = extractManifestPluginUrls({
            plugins: [{ url: "  https://x.com/a.js  " }],
        });
        assert.deepEqual(urls, ["https://x.com/a.js"]);
    });
});


// ── 导出契约（逐个补齐 pure 模块导出覆盖）──────────────────────
// 这些导出此前只被模块内部函数间接使用、测试里没有直接断言。
// 用动态 import 自包含地取到模块，避免改动上面的 import 列表。
it("导出契约：PluginStateCode 与 plugin.ts 枚举一致", async () => {
    const m = await import("./pure.ts");
    assert.deepEqual(m.PluginStateCode, {
        VersionNotMatch: "VERSION NOT MATCH",
        CannotParse: "CANNOT PARSE",
    });
});

// ── 远程安装源准入（decideRemoteInstallUrl，2026-12-17 供应链加固）────
describe("decideRemoteInstallUrl", () => {
    it("https 一律放行", () => {
        assert.deepEqual(decideRemoteInstallUrl("https://x.com/a.js"), { ok: true });
        assert.deepEqual(decideRemoteInstallUrl("HTTPS://X.COM/A.JSON"), { ok: true });
        assert.deepEqual(
            decideRemoteInstallUrl("  https://cdn.jsdelivr.net/gh/x/y@a/p.js  "),
            { ok: true },
        );
    });

    it("本机回环放行（http/https 都可以，开发调试用）", () => {
        assert.deepEqual(decideRemoteInstallUrl("http://127.0.0.1:8795/p.js"), { ok: true });
        assert.deepEqual(decideRemoteInstallUrl("http://localhost:3000/p.json"), { ok: true });
        assert.deepEqual(decideRemoteInstallUrl("https://localhost/p.js"), { ok: true });
        assert.deepEqual(decideRemoteInstallUrl("http://[::1]:9000/p.js"), { ok: true });
    });

    it("明文 http 拒绝（reason=insecure）", () => {
        assert.deepEqual(decideRemoteInstallUrl("http://x.com/a.js"), {
            ok: false,
            reason: "insecure",
        });
        assert.deepEqual(decideRemoteInstallUrl("HTTP://EXAMPLE.COM/P.JSON"), {
            ok: false,
            reason: "insecure",
        });
    });

    it("回环精确匹配： http://127.0.0.1.evil.com 不算回环", () => {
        // 前缀碰瓷：evil.com 把自己解析到 127.0.0.1 域名下骗放行
        assert.deepEqual(decideRemoteInstallUrl("http://127.0.0.1.evil.com/p.js"), {
            ok: false,
            reason: "insecure",
        });
        assert.deepEqual(decideRemoteInstallUrl("http://localhost.evil.com/p.js"), {
            ok: false,
            reason: "insecure",
        });
    });

    it("空与非远程 URL 拒绝", () => {
        assert.deepEqual(decideRemoteInstallUrl(""), { ok: false, reason: "empty" });
        assert.deepEqual(decideRemoteInstallUrl("   "), { ok: false, reason: "empty" });
        assert.deepEqual(decideRemoteInstallUrl("C://plugins//a.js"), {
            ok: false,
            reason: "not-remote-url",
        });
        assert.deepEqual(decideRemoteInstallUrl("ftp://x.com/a.js"), {
            ok: false,
            reason: "not-remote-url",
        });
    });
});

// ── 调用定位（findPluginByHashOrPlatform，2026-12-31 空名兜底修复）────
describe("findPluginByHashOrPlatform", () => {
    const plugins = [
        { hash: "h1", name: "netease" },
        { hash: "h2", name: "kugou" },
        // D 阶段 M1 的空壳插件：子进程没起来时插件名就是空串
        { hash: "h3", name: "" },
    ];

    it("hash 精确命中", () => {
        assert.equal(
            findPluginByHashOrPlatform(plugins, "h2", "随便")?.name,
            "kugou",
        );
    });

    it("hash 失效时按 platform 名兜底", () => {
        assert.equal(
            findPluginByHashOrPlatform(plugins, "已失效的hash", "netease")?.name,
            "netease",
        );
    });

    it("无 hash 时按 platform 名匹配", () => {
        assert.equal(
            findPluginByHashOrPlatform(plugins, "", "netease")?.name,
            "netease",
        );
    });

    it("空 platform 不得命中空名空壳插件（本次修复的核心）", () => {
        // hash 失效 + platform 为空 —— 不能退化成「按空名找」而命中空壳
        assert.equal(
            findPluginByHashOrPlatform(plugins, "已失效的hash", ""),
            undefined,
        );
        // 完全无参 —— 找不到
        assert.equal(findPluginByHashOrPlatform(plugins, "", ""), undefined);
        assert.equal(findPluginByHashOrPlatform(plugins), undefined);
    });

    it("hash 精确命中优先于 platform 兜底（哪怕 platform 为空）", () => {
        // hash 是源码指纹，唯一且确定 —— 命中它没有任何歧义
        assert.equal(findPluginByHashOrPlatform(plugins, "h1", "")?.hash, "h1");
    });

    it("platform 名匹配不受 hash 是否存在影响", () => {
        assert.equal(
            findPluginByHashOrPlatform(plugins, undefined, "kugou")?.hash,
            "h2",
        );
    });
});
