import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    describeMismatch,
    extractTagFromAssetUrl,
    matchDigest,
    parseDigest,
    resolveVerifyMode,
    shortDigest,
} from "./pure.ts";

/** 真实的 beta.7 portable.zip 摘要（取自 GitHub Release API） */
const REAL_DIGEST =
    "sha256:12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";

describe("digest 解析", () => {
    it("解析 GitHub 的 sha256: 前缀格式", () => {
        const spec = parseDigest(REAL_DIGEST);
        assert.equal(spec?.algorithm, "sha256");
        assert.equal(
            spec?.hex,
            "12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6",
        );
    });

    it("十六进制大写也能解析并归一化为小写", () => {
        const spec = parseDigest("SHA256:" + "ABCDEF01".repeat(8));
        assert.equal(spec?.hex, "abcdef01".repeat(8));
    });

    it("缺少摘要字段时返回 null", () => {
        assert.equal(parseDigest(null), null);
        assert.equal(parseDigest(undefined), null);
        assert.equal(parseDigest(""), null);
        assert.equal(parseDigest("   "), null);
    });

    it("没有算法前缀时返回 null", () => {
        assert.equal(parseDigest("12a44887f31d7203"), null);
    });

    it("未知算法不静默放行", () => {
        // 将来支持 md5/sha512 时要显式改这里，不能「不认识就当 sha256」
        assert.equal(parseDigest("md5:0123456789abcdef"), null);
        assert.equal(parseDigest("sha512:" + "a".repeat(128)), null);
    });

    it("长度不对的十六进制返回 null", () => {
        assert.equal(parseDigest("sha256:abcd"), null);
        assert.equal(parseDigest("sha256:" + "z".repeat(64)), null);
    });
});

describe("校验闸门", () => {
    it("有合法摘要时进入强制校验", () => {
        assert.equal(resolveVerifyMode(REAL_DIGEST), "enforce");
    });

    it("没有摘要时阻断自动安装", () => {
        // 审计报告里明确要求：不能静默跳过校验
        assert.equal(resolveVerifyMode(null), "block");
        assert.equal(resolveVerifyMode(""), "block");
        assert.equal(resolveVerifyMode("sha256:bad"), "block");
    });

    it("裸十六进制摘要（assetDigest 的存储形态）也进入强制校验", () => {
        // 这是 beta.7 引入 P0 完整性校验时漏掉的接口对齐：
        // 候选对象里 assetDigest 存的是剥掉前缀的裸哈希，
        // 若这里只认 "sha256:xxx"，有完整摘要的发布也会被判成没有摘要，
        // 自动更新被无谓降级成「请手动下载」。
        const hex = "12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";
        assert.equal(resolveVerifyMode(hex), "enforce");
        assert.equal(resolveVerifyMode(hex.toUpperCase()), "enforce");
    });

    it("裸十六进制形态下非法值仍阻断", () => {
        assert.equal(resolveVerifyMode("abcd"), "block");
        assert.equal(resolveVerifyMode("z".repeat(64)), "block");
        assert.equal(resolveVerifyMode("   "), "block");
        // 非 sha256 的算法前缀不得放行
        assert.equal(resolveVerifyMode("md5:" + "a".repeat(32)), "block");
    });
});

describe("摘要比对", () => {
    it("完全相同则通过", () => {
        const hex = "12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";
        assert.equal(matchDigest(hex, hex), true);
    });

    it("大小写不同也算相同", () => {
        const hex = "12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";
        assert.equal(matchDigest(hex.toUpperCase(), hex), true);
    });

    it("内容不同则不通过", () => {
        const hex = "12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";
        const other = "ffc44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";
        assert.equal(matchDigest(hex, other), false);
    });

    it("长度不同则不通过", () => {
        assert.equal(matchDigest("abcdef", "abcdef00"), false);
    });

    it("任一侧为空都不通过", () => {
        assert.equal(matchDigest(null, "abcdef"), false);
        assert.equal(matchDigest("abcdef", null), false);
        assert.equal(matchDigest("", ""), false);
    });
});

describe("摘要短显示", () => {
    it("默认展示首 8 位与末 4 位", () => {
        const hex = "12a44887f31d7203aba1e8bdf9b44882a5b6084d6ecca1b5ab51f7db851dafd6";
        assert.equal(shortDigest(hex), "12a44887…afd6");
    });

    it("短串原样返回", () => {
        assert.equal(shortDigest("abcd"), "abcd");
    });

    it("空值返回空串", () => {
        assert.equal(shortDigest(""), "");
        assert.equal(shortDigest(null), "");
    });
});

describe("失败说明", () => {
    it("等长时说明不一致", () => {
        assert.ok(describeMismatch("aaaa", "bbbb").includes("不一致"));
    });

    it("不等长时额外提示可能未下载完整", () => {
        assert.ok(describeMismatch("aaaa", "bb").includes("未下载完整"));
    });
});

describe("资产地址解析 tag", () => {
    it("从 GitHub 资产地址解析出 release tag", () => {
        assert.equal(
            extractTagFromAssetUrl(
                "https://github.com/baidudock/ElegantMusicFreeDesktop/releases/download/mf-v1.0.0-beta.7/MusicFree-1.0.0-beta.7-win32-x64-portable.zip",
            ),
            "mf-v1.0.0-beta.7",
        );
    });

    it("忽略 query 与 hash", () => {
        assert.equal(
            extractTagFromAssetUrl(
                "https://github.com/o/r/releases/download/v1.0.0/a.zip?raw=1#x",
            ),
            "v1.0.0",
        );
    });

    it("不是资产地址时返回 null", () => {
        assert.equal(
            extractTagFromAssetUrl(
                "https://github.com/baidudock/ElegantMusicFreeDesktop/releases/tag/mf-v1.0.0-beta.7",
            ),
            null,
        );
        assert.equal(extractTagFromAssetUrl(""), null);
        assert.equal(extractTagFromAssetUrl("https://example.com/a.zip"), null);
    });

    it("download 后面没有 tag 时返回 null", () => {
        assert.equal(
            extractTagFromAssetUrl(
                "https://github.com/o/r/releases/download/",
            ),
            null,
        );
    });
});
