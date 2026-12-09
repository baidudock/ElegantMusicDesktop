/**
 * AB 片段导出纯逻辑的边界测试。
 *
 * 重点覆盖：
 * - 时间 → 字节映射在非法参数下不崩、不越界
 * - 区间裁剪的起止关系（必须 start < end，且都在文件长度内）
 * - 文件名安全化（Windows 非法字符、保留设备名、空值）
 * - 可导出判定的四类结果
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    AB_EXPORT_MAX_SPAN,
    AB_EXPORT_MIN_SPAN,
    buildExportFileName,
    canExportRange,
    computeByteRange,
    exportSpan,
    formatBytes,
    isByteTrimmableSource,
    timeToByteOffset,
} from "./export.pure.ts";

describe("AB 片段导出 · 区间跨度", () => {
    it("正常区间返回跨度", () => {
        assert.equal(exportSpan({ a: 12, b: 45.5 }), 33.5);
    });

    it("空区间返回 0", () => {
        assert.equal(exportSpan(null), 0);
        assert.equal(exportSpan(undefined), 0);
    });

    it("B 小于 A 时返回 0（不返回负数）", () => {
        assert.equal(exportSpan({ a: 45, b: 12 }), 0);
    });

    it("非法数值返回 0", () => {
        assert.equal(exportSpan({ a: NaN, b: 10 }), 0);
        assert.equal(exportSpan({ a: 0, b: Infinity }), 0);
    });
});

describe("AB 片段导出 · 可导出判定", () => {
    it("正常区间可导出", () => {
        assert.deepEqual(canExportRange({ a: 10, b: 40 }), { ok: true });
    });

    it("没有区间时给出 no-range", () => {
        assert.deepEqual(canExportRange(null), {
            ok: false,
            reason: "no-range",
        });
        assert.deepEqual(canExportRange({ a: 10, b: 10 }), {
            ok: false,
            reason: "no-range",
        });
    });

    it("区间过短时给出 too-short", () => {
        const r = canExportRange({ a: 10, b: 10 + AB_EXPORT_MIN_SPAN / 2 });
        assert.equal(r.ok, false);
        assert.equal(r.reason, "too-short");
    });

    it("区间过长时给出 too-long", () => {
        const r = canExportRange({ a: 0, b: AB_EXPORT_MAX_SPAN + 10 });
        assert.equal(r.ok, false);
        assert.equal(r.reason, "too-long");
    });
});

describe("AB 片段导出 · 时间转字节", () => {
    const totalBytes = 1000000;
    const duration = 100;

    it("按比例映射", () => {
        // 1000000 字节 / 100 秒 = 10000 字节每秒；50 秒 ≈ 500000
        const offset = timeToByteOffset(50, totalBytes, duration);
        assert.ok(offset > 480000 && offset < 510000, `实际 ${offset}`);
    });

    it("负数时间钳制到 0 附近", () => {
        const offset = timeToByteOffset(-10, totalBytes, duration);
        assert.ok(offset >= 0);
        assert.ok(offset < 10000);
    });

    it("超过时长的时间钳制到文件末尾附近", () => {
        const offset = timeToByteOffset(9999, totalBytes, duration);
        assert.ok(offset <= totalBytes);
        assert.ok(offset > totalBytes * 0.99);
    });

    it("非法参数返回 0，不抛错", () => {
        assert.equal(timeToByteOffset(NaN, totalBytes, duration), 0);
        assert.equal(timeToByteOffset(10, 0, duration), 0);
        assert.equal(timeToByteOffset(10, totalBytes, 0), 0);
        assert.equal(timeToByteOffset(10, -1, duration), 0);
    });

    it("映射是单调不减的", () => {
        let prev = -1;
        for (const t of [0, 1, 5, 20, 50, 80, 100]) {
            const offset = timeToByteOffset(t, totalBytes, duration);
            assert.ok(offset >= prev, `t=${t} 时出现回退`);
            prev = offset;
        }
    });
});

describe("AB 片段导出 · 字节区间计算", () => {
    it("起止关系正确且不越界", () => {
        const range = computeByteRange({ a: 20, b: 60 }, 1000000, 100);
        assert.ok(range);
        assert.ok(range!.start < range!.end);
        assert.ok(range!.start >= 0);
        assert.ok(range!.end <= 1000000);
    });

    it("区间越短裁出来的字节也越短", () => {
        const short = computeByteRange({ a: 20, b: 30 }, 1000000, 100);
        const long = computeByteRange({ a: 20, b: 60 }, 1000000, 100);
        assert.ok(short && long);
        assert.ok(short!.end - short!.start < long!.end - long!.start);
    });

    it("防切帧余量：起点前移、终点后移各 0.05s，双向合计约 0.1s", () => {
        // 端到端实测（scripts/verify-ab-export.js）证明偏差全部来自这里，
        // 把这个契约写死，防止余量被误改回 0.25s（会让「选 10s 导出 10.5s」）。
        const ratio = 1000000 / 100; // 10000 字节/秒
        const margin = Math.floor(ratio * 0.05);
        const range = computeByteRange({ a: 20, b: 60 }, 1000000, 100);
        assert.ok(range);
        assert.equal(range!.start, 20 * ratio - margin);
        assert.equal(range!.end, Math.ceil(60 * ratio + ratio * 0.05));
        assert.equal(range!.end - range!.start, 40 * ratio + 2 * margin);
    });

    it("非法输入返回 null", () => {
        assert.equal(computeByteRange({ a: 20, b: 60 }, 0, 100), null);
        assert.equal(computeByteRange({ a: 20, b: 60 }, 1000000, 0), null);
        assert.equal(computeByteRange(null, 1000000, 100), null);
        assert.equal(computeByteRange({ a: 60, b: 20 }, 1000000, 100), null);
    });

    it("裁剪出的长度不超过原文件", () => {
        const range = computeByteRange({ a: 0, b: 100 }, 1000000, 100);
        assert.ok(range);
        assert.ok(range!.end - range!.start <= 1000000);
    });
});

describe("AB 片段导出 · 文件名", () => {
    it("包含歌名、歌手与区间", () => {
        const name = buildExportFileName("夜曲", "周杰伦", { a: 12.3, b: 45.6 });
        assert.ok(name.includes("夜曲"));
        assert.ok(name.includes("周杰伦"));
        assert.ok(name.includes("12.3s"));
        assert.ok(name.includes("45.6s"));
    });

    it("Windows 非法字符被替换", () => {
        const name = buildExportFileName("a/b\\c?d*e\"f<g>h:i", "x", null);
        assert.equal(/[/\\?*"<>|:]/.test(name), false, `实际 ${name}`);
    });

    it("空歌名歌手有兜底", () => {
        const name = buildExportFileName(null, undefined, null);
        assert.ok(name.length > 0);
        assert.ok(name.includes("unknown"));
    });

    it("结尾的点与空格被去掉", () => {
        const name = buildExportFileName("歌名.", "歌手 ", null);
        assert.equal(name.endsWith("."), false);
        assert.equal(name.endsWith(" "), false);
    });
});

describe("AB 片段导出 · 音源可裁剪判定", () => {
    it("普通音频可以裁剪", () => {
        assert.equal(isByteTrimmableSource("https://x.com/a.mp3"), true);
        assert.equal(isByteTrimmableSource("https://x.com/a.m4a"), true);
        assert.equal(isByteTrimmableSource("https://x.com/a", "audio/mpeg"), true);
    });

    it("HLS 流不能按字节裁剪", () => {
        assert.equal(isByteTrimmableSource("https://x.com/a.m3u8"), false);
        assert.equal(isByteTrimmableSource("https://x.com/a", "application/x-mpegurl"), false);
    });
});

describe("AB 片段导出 · 体积格式化", () => {
    it("常见量级", () => {
        assert.equal(formatBytes(0), "0 B");
        assert.equal(formatBytes(512), "512 B");
        assert.equal(formatBytes(2048), "2.0 KB");
        assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
    });

    it("非法输入返回 0 B", () => {
        assert.equal(formatBytes(NaN), "0 B");
        assert.equal(formatBytes(-1), "0 B");
    });
});
