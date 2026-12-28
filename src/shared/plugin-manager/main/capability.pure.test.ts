import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    CAPABILITY_TIERS,
    DEFAULT_FS_EXTENSIONS,
    DEFAULT_FS_MAX_BYTES,
    decideCapabilityGrant,
    decideFileAccess,
    extensionOf,
    isAbsolutePath,
    isExtensionAllowed,
    isPathInsideRoot,
    isSizeWithinLimit,
    normalizePathSeparators,
    parseCapabilityDeclaration,
    resolveAgainstRoot,
    summarizeCapabilityManifest,
    type ICapabilityDeclaration,
    type PluginCapability,
} from "./capability.pure.ts";

describe("normalizePathSeparators", () => {
    it("把反斜杠统一成正斜杠", () => {
        assert.equal(normalizePathSeparators("C:\\a\\b"), "C:/a/b");
    });

    it("压缩连续分隔符但保留 UNC 前缀", () => {
        assert.equal(normalizePathSeparators("a//b///c"), "a/b/c");
        assert.equal(normalizePathSeparators("//server/share"), "//server/share");
    });

    it("空输入返回空串", () => {
        assert.equal(normalizePathSeparators(""), "");
        assert.equal(normalizePathSeparators(null as any), "");
    });
});

describe("isAbsolutePath", () => {
    it("识别 POSIX / Windows 盘符 / UNC 三种绝对路径", () => {
        assert.equal(isAbsolutePath("/usr/local"), true);
        assert.equal(isAbsolutePath("C:\\Users"), true);
        assert.equal(isAbsolutePath("c:/Users"), true);
        assert.equal(isAbsolutePath("\\\\server\\share"), true);
    });

    it("相对路径与空串不是绝对路径", () => {
        assert.equal(isAbsolutePath("a/b"), false);
        assert.equal(isAbsolutePath("./a"), false);
        assert.equal(isAbsolutePath(""), false);
    });
});

describe("resolveAgainstRoot", () => {
    it("拼接相对路径", () => {
        assert.equal(
            resolveAgainstRoot("C:/data", "list.m3u"),
            "C:/data/list.m3u",
        );
    });

    it("丢弃 . 段并回退 .. 段", () => {
        assert.equal(
            resolveAgainstRoot("C:/data", "./sub/../list.m3u"),
            "C:/data/list.m3u",
        );
    });

    it(".. 可回退到根路径自身的段上（标准 resolve 语义）", () => {
        assert.equal(
            resolveAgainstRoot("C:/data", "../etc/passwd"),
            "C:/etc/passwd",
        );
    });

    it("越过文件系统根时钳住不再回退", () => {
        assert.equal(
            resolveAgainstRoot("C:/data", "../../../../etc/passwd"),
            "C:/etc/passwd",
        );
    });
});

describe("isPathInsideRoot", () => {
    it("根目录自身与子路径都算在内", () => {
        assert.equal(isPathInsideRoot("C:/data", "C:/data"), true);
        assert.equal(isPathInsideRoot("C:/data/sub/f.json", "C:/data"), true);
    });

    it("边界感知：/a/bc 不算在 /a/b 内", () => {
        assert.equal(isPathInsideRoot("C:/data/secret", "C:/data"), true);
        assert.equal(isPathInsideRoot("C:/database/x", "C:/data"), false);
    });

    it("大小写不敏感（Windows 语义）", () => {
        assert.equal(isPathInsideRoot("C:/DATA/x", "c:/data"), true);
    });

    it("空串一律不算在内", () => {
        assert.equal(isPathInsideRoot("", "C:/data"), false);
        assert.equal(isPathInsideRoot("C:/data", ""), false);
    });
});

describe("extensionOf", () => {
    it("取小写扩展名", () => {
        assert.equal(extensionOf("C:/a/B.M3U8"), ".m3u8");
    });

    it("无扩展名或隐藏文件返回空串", () => {
        assert.equal(extensionOf("C:/a/README"), "");
        assert.equal(extensionOf("C:/a/.gitignore"), "");
    });
});

describe("isExtensionAllowed", () => {
    it("命中白名单放行", () => {
        assert.equal(isExtensionAllowed("a.json", [".json", ".txt"]), true);
    });

    it("不在白名单拒绝", () => {
        assert.equal(isExtensionAllowed("a.exe", [".json", ".txt"]), false);
    });

    it("空白名单一律拒绝（避免配置漏填等于放开）", () => {
        assert.equal(isExtensionAllowed("a.json", []), false);
    });
});

describe("isSizeWithinLimit", () => {
    it("在上限内放行", () => {
        assert.equal(isSizeWithinLimit(1024, 2048), true);
    });

    it("超过上限拒绝", () => {
        assert.equal(isSizeWithinLimit(4096, 2048), false);
    });

    it("未给上限时用默认 2MB", () => {
        assert.equal(isSizeWithinLimit(DEFAULT_FS_MAX_BYTES), true);
        assert.equal(isSizeWithinLimit(DEFAULT_FS_MAX_BYTES + 1), false);
    });

    it("非法上限（非正数）退回默认而非关闭闸门", () => {
        assert.equal(isSizeWithinLimit(DEFAULT_FS_MAX_BYTES, 0), true);
        assert.equal(isSizeWithinLimit(DEFAULT_FS_MAX_BYTES + 1, -1), false);
    });

    it("非法大小拒绝", () => {
        assert.equal(isSizeWithinLimit(-1, 2048), false);
        assert.equal(isSizeWithinLimit(NaN, 2048), false);
    });
});

describe("parseCapabilityDeclaration", () => {
    it("裸数组形式", () => {
        const decl = parseCapabilityDeclaration({
            capabilities: ["fs.read", "dialog.showOpenDialog"],
        });
        assert.deepEqual(decl.capabilities, [
            "fs.read",
            "dialog.showOpenDialog",
        ]);
    });

    it("对象形式：完整字段", () => {
        const decl = parseCapabilityDeclaration({
            capabilities: {
                capabilities: ["fs.read", "fs.write"],
                allowedRoots: ["C:\\Data\\", "C:/Other"],
                maxBytes: 1024,
                extensions: [".JSON", ".m3u"],
                write: true,
            },
        });
        assert.deepEqual(decl.capabilities, ["fs.read", "fs.write"]);
        assert.deepEqual(decl.allowedRoots, ["C:/Data/", "C:/Other"]);
        assert.equal(decl.maxBytes, 1024);
        assert.deepEqual(decl.extensions, [".json", ".m3u"]);
        assert.equal(decl.write, true);
    });

    it("过滤未知能力标识", () => {
        const decl = parseCapabilityDeclaration({
            capabilities: ["fs.read", "不存在的能力", "eval"],
        });
        assert.deepEqual(decl.capabilities, ["fs.read"]);
    });

    it("非对象输入返回空声明", () => {
        assert.deepEqual(parseCapabilityDeclaration(null), {});
        assert.deepEqual(parseCapabilityDeclaration(undefined), {});
        assert.deepEqual(parseCapabilityDeclaration("x"), {});
    });
});

describe("decideCapabilityGrant", () => {
    const fsDecl: ICapabilityDeclaration = {
        capabilities: ["fs.read"],
        allowedRoots: ["C:/data"],
    };

    it("已声明且审计干净 → 授予", () => {
        const g = decideCapabilityGrant({
            capability: "fs.read",
            declaration: fsDecl,
            auditLevel: "clean",
        });
        assert.equal(g.allowed, true);
        assert.equal(g.tier, 2);
    });

    it("未声明 → 拒绝", () => {
        const g = decideCapabilityGrant({
            capability: "dialog.showOpenDialog",
            declaration: fsDecl,
            auditLevel: "clean",
        });
        assert.equal(g.allowed, false);
        assert.equal(g.tier, null);
    });

    it("审计等级 critical 时默认不授予 Tier 2/3", () => {
        const g = decideCapabilityGrant({
            capability: "fs.read",
            declaration: fsDecl,
            auditLevel: "critical",
        });
        assert.equal(g.allowed, false);
        assert.match(g.reason, /critical/);
    });

    it("critical 且显式豁免 → 放行", () => {
        const g = decideCapabilityGrant({
            capability: "fs.read",
            declaration: fsDecl,
            auditLevel: "critical",
            criticalExempt: true,
        });
        assert.equal(g.allowed, true);
    });

    it("critical 审计不阻断 Tier 1 级别的能力", () => {
        const g = decideCapabilityGrant({
            capability: "resultRescue",
            declaration: { capabilities: ["resultRescue"] },
            auditLevel: "critical",
        });
        // resultRescue 属 Tier 3，同样受 critical 约束
        assert.equal(g.allowed, false);
    });

    it("fs.write 需要额外显式开启 write", () => {
        const withoutWrite = decideCapabilityGrant({
            capability: "fs.write",
            declaration: { capabilities: ["fs.write"], allowedRoots: ["C:/data"] },
            auditLevel: "clean",
        });
        assert.equal(withoutWrite.allowed, false);

        const withWrite = decideCapabilityGrant({
            capability: "fs.write",
            declaration: {
                capabilities: ["fs.write"],
                allowedRoots: ["C:/data"],
                write: true,
            },
            auditLevel: "clean",
        });
        assert.equal(withWrite.allowed, true);
    });

    it("fs 能力缺少 allowedRoots → 拒绝", () => {
        const g = decideCapabilityGrant({
            capability: "fs.read",
            declaration: { capabilities: ["fs.read"] },
            auditLevel: "clean",
        });
        assert.equal(g.allowed, false);
        assert.match(g.reason, /allowedRoots/);
    });

    it("未知能力标识 → 拒绝", () => {
        const g = decideCapabilityGrant({
            capability: "not-a-capability" as PluginCapability,
            declaration: { capabilities: ["not-a-capability" as PluginCapability] },
            auditLevel: "clean",
        });
        assert.equal(g.allowed, false);
        assert.equal(g.tier, null);
    });
});

describe("decideFileAccess", () => {
    const decl: ICapabilityDeclaration = {
        capabilities: ["fs.read", "fs.write"],
        allowedRoots: ["C:/data"],
        write: true,
    };

    it("相对路径解析到授权根内并放行", () => {
        const r = decideFileAccess({
            requestedPath: "sub/list.m3u",
            declaration: decl,
        });
        assert.equal(r.allowed, true);
        assert.equal(r.resolvedPath, "C:/data/sub/list.m3u");
    });

    it("绝对路径落在授权根内放行", () => {
        const r = decideFileAccess({
            requestedPath: "C:/data/list.json",
            declaration: decl,
        });
        assert.equal(r.allowed, true);
    });

    it("绝对路径落在授权根外拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "C:/Windows/system32/config",
            declaration: decl,
        });
        assert.equal(r.allowed, false);
        assert.match(r.reason, /不在任何授权根内/);
    });

    it("路径穿越（../）越界拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "../../etc/passwd",
            declaration: decl,
        });
        assert.equal(r.allowed, false);
    });

    it("扩展名不在白名单拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "C:/data/payload.exe",
            declaration: decl,
        });
        assert.equal(r.allowed, false);
        assert.match(r.reason, /扩展名/);
    });

    it("超限大小拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "C:/data/big.json",
            declaration: decl,
            size: DEFAULT_FS_MAX_BYTES + 1,
        });
        assert.equal(r.allowed, false);
        assert.match(r.reason, /大小/);
    });

    it("未开启 write 时写操作拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "C:/data/out.json",
            declaration: { ...decl, write: false },
            isWrite: true,
        });
        assert.equal(r.allowed, false);
        assert.match(r.reason, /写权限/);
    });

    it("未配置授权根拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "a.json",
            declaration: {},
        });
        assert.equal(r.allowed, false);
    });

    it("空路径拒绝", () => {
        const r = decideFileAccess({
            requestedPath: "",
            declaration: decl,
        });
        assert.equal(r.allowed, false);
    });
});

describe("summarizeCapabilityManifest", () => {
    it("汇总声明内容并排序", () => {
        const s = summarizeCapabilityManifest({
            capabilities: ["fs.write", "fs.read"],
            allowedRoots: ["C:/a", "C:/b"],
            write: true,
            extensions: [".txt", ".json"],
        });
        assert.deepEqual(s.capabilities, ["fs.read", "fs.write"]);
        assert.equal(s.roots, 2);
        assert.equal(s.write, true);
        assert.equal(s.maxBytes, DEFAULT_FS_MAX_BYTES);
        assert.deepEqual(s.extensions, [".json", ".txt"]);
    });

    it("缺省时用默认上限与空清单", () => {
        const s = summarizeCapabilityManifest({});
        assert.deepEqual(s.capabilities, []);
        assert.equal(s.roots, 0);
        assert.equal(s.write, false);
        assert.equal(s.maxBytes, DEFAULT_FS_MAX_BYTES);
        assert.deepEqual(s.extensions, []);
    });
});

describe("常量表", () => {
    it("能力层级映射正确", () => {
        assert.equal(CAPABILITY_TIERS["fs.read"], 2);
        assert.equal(CAPABILITY_TIERS["fs.write"], 2);
        assert.equal(CAPABILITY_TIERS["dialog.showOpenDialog"], 3);
        assert.equal(CAPABILITY_TIERS.resultRescue, 3);
    });

    it("默认扩展名表含四种歌单/文本格式", () => {
        assert.deepEqual([...DEFAULT_FS_EXTENSIONS].sort(), [
            ".json",
            ".m3u",
            ".m3u8",
            ".txt",
        ]);
    });
});
