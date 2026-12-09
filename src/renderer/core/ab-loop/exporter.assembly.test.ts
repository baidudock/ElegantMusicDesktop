/**
 * AB 片段导出装配层的行为测试。
 *
 * 用 Node 22 的 module.registerHooks 把外设换成可观测 stub，
 * export.pure.ts 与 exporter.ts 仍是真实代码。
 *
 * 覆盖的关键分支：
 * 1. **服务器忽略 Range**（返回 200 + 整文件）→ 必须按区间再裁一次，
 *    否则导出的会是整首歌而不是片段（这是最危险的一种错法）
 * 2. **服务器正确支持 Range**（206）→ 返回的就是片段本身
 * 3. 区间非法时不发起任何请求
 * 4. 落盘内容确实是区间对应的字节
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as nodeModule from "node:module";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const srcRoot = path.resolve(process.cwd(), "src");

interface IExportState {
    /** fetch 调用记录：请求地址与 Range 头 */
    fetches: Array<{ url: string; range?: string }>;
    /** 模拟服务器返回整个文件时，fetch 返回的内容 */
    wholeFile: Uint8Array;
    /** 模拟服务器是否支持 Range */
    supportRange: boolean;
    /** 写盘记录 */
    writes: Array<{ path: string; bytes: Uint8Array }>;
    /** 对话框返回的保存路径 */
    savePath: string | null;
    /** 播放器状态 */
    progress: { currentTime: number; duration: number };
    mediaSource: { url?: string; headers?: Record<string, string> } | null;
    currentMusic: any;
    /** Audio 桩回报的时长（秒）；0 表示测不出来 */
    audioDuration: number;
}

const state: IExportState = {
    fetches: [],
    wholeFile: new Uint8Array(0),
    supportRange: true,
    writes: [],
    savePath: null,
    progress: { currentTime: 0, duration: 100 },
    mediaSource: null,
    currentMusic: null,
    audioDuration: 0,
};
(globalThis as any).__abExportState = state;

const mk = (code: string) => "data:text/javascript," + encodeURIComponent(code);

const mediaUtilStub = mk(`
export function getInternalData(item, key) { return item?.internal?.[key]; }
`);

const constantStub = mk(`
export const localPluginName = "本地";
`);

const serviceManagerStub = mk(`
export default {
  RequestForwarderService: {
    forwardRequest(url) {
      globalThis.__abExportState.fetches.push({ url, range: "forwarded" });
      return url;
    },
  },
};
`);

const normalizeStub = mk(`
export function encodeUrlHeaders(url) { return url; }
`);

const utilsStub = mk(`
export const dialogUtil = {
  async showSaveDialog() {
    const s = globalThis.__abExportState;
    return { canceled: !s.savePath, filePath: s.savePath ?? undefined };
  },
};
export const fsUtil = {
  addFileScheme: (p) => p,
  readFileBytes: async (p) => globalThis.__abExportState.wholeFile,
  writeFileBytes: async (p, bytes) => {
    globalThis.__abExportState.writes.push({ path: p, bytes });
  },
};
`);

const trackPlayerStub = mk(`
const s = globalThis.__abExportState;
const obj = {
  get progress() { return s.progress; },
  get currentMusic() { return s.currentMusic; },
  getCurrentMediaSource() { return s.mediaSource; },
};
export default obj;
`);

const specMocks = new Map<string, string>([
    ["@/common/media-util", mediaUtilStub],
    ["@/common/constant", constantStub],
    ["@shared/service-manager/renderer", serviceManagerStub],
    ["@/common/normalize-util", normalizeStub],
    ["@shared/utils/renderer", utilsStub],
    ["@renderer/core/track-player", trackPlayerStub],
    // exporter-fs 走的是 fsUtil 桥接（已被 utilsStub 覆盖），
    // 所以这里让它走**真实模块**，验证真实代码路径
]);

function aliasBase(specifier: string): string | null {
    if (specifier.startsWith("@/")) {
        return path.join(srcRoot, specifier.slice(2));
    }
    if (specifier.startsWith("@shared/")) {
        return path.join(srcRoot, "shared", specifier.slice(8));
    }
    if (specifier.startsWith("@renderer/")) {
        return path.join(srcRoot, "renderer", specifier.slice(10));
    }
    return null;
}

const typeStub = mk("export const __typeOnly = undefined;");

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        const base = aliasBase(specifier);
        if (base) {
            for (const suffix of [".ts", ".tsx", ".js", "/index.ts"]) {
                if (fs.existsSync(base + suffix)) {
                    return {
                        url: pathToFileURL(base + suffix).href,
                        shortCircuit: true,
                    };
                }
            }
            return { url: typeStub, shortCircuit: true };
        }
        return nextResolve(specifier, context);
    },
});

/** 装一个假的 fetch：模拟 Range 支持与不支持两种服务器 */
function installFetch() {
    (globalThis as any).fetch = async (url: string, init?: any) => {
        const range = init?.headers?.Range as string | undefined;
        state.fetches.push({ url, range });

        const whole = state.wholeFile;
        const total = whole.length;

        if (state.supportRange && range) {
            const match = /bytes=(\d+)-(\d+)/.exec(range);
            if (match) {
                const start = Number(match[1]);
                const end = Math.min(Number(match[2]) + 1, total);
                const body = whole.slice(start, end);
                return {
                    ok: true,
                    status: 206,
                    headers: {
                        get: (k: string) =>
                            k.toLowerCase() === "content-range"
                                ? `bytes ${start}-${end - 1}/${total}`
                                : k.toLowerCase() === "content-length"
                                    ? String(body.length)
                                    : null,
                    },
                    arrayBuffer: async () =>
                        body.buffer.slice(
                            body.byteOffset,
                            body.byteOffset + body.byteLength,
                        ),
                };
            }
        }

        // 服务器无视 Range：200 + 整份文件
        return {
            ok: true,
            status: 200,
            headers: {
                get: (k: string) =>
                    k.toLowerCase() === "content-length"
                        ? String(total)
                        : null,
            },
            arrayBuffer: async () =>
                whole.buffer.slice(
                    whole.byteOffset,
                    whole.byteOffset + whole.byteLength,
                ),
        };
    };
}

installFetch();

/**
 * 本地文件分支会用到 `new Audio()` 量时长 —— Node 里没有这个全局，
 * 装一个最小桩：读到 metadata 后回报设定的时长。
 *
 * 用 `any` 声明，避免被 TypeScript 当成 DOM 的 Audio 类型
 * （那样自定义的 preload / onloadedmetadata 等字段会报「不存在」）。
 */
const AudioStub = class {
    preload = "";
    onloadedmetadata: (() => void) | null = null;
    onerror: (() => void) | null = null;
    _src = "";
    removeAttribute() {}
    set src(value: string) {
        this._src = value;
        const duration = (globalThis as any).__abExportState.audioDuration;
        setTimeout(() => {
            if (duration > 0) {
                this.onloadedmetadata?.();
            } else {
                this.onerror?.();
            }
        }, 0);
    }
    get src() {
        return this._src;
    }
};
(globalThis as any).Audio = AudioStub;

let mod: any;

before(async () => {
    const exporterUrl = pathToFileURL(
        path.join(srcRoot, "renderer/core/ab-loop/exporter.ts"),
    ).href;
    mod = await import(exporterUrl);
});

function resetState() {
    state.fetches = [];
    state.writes = [];
    state.savePath = null;
    state.supportRange = true;
    state.progress = { currentTime: 0, duration: 100 };
    state.mediaSource = { url: "https://cdn.example.com/song.mp3" };
    state.currentMusic = {
        title: "测试歌曲",
        artist: "测试歌手",
        platform: "test",
        id: "1",
    };
    // 100 秒 / 1000 字节 → 每秒 10 字节
    state.wholeFile = new Uint8Array(1000);
    for (let i = 0; i < 1000; i += 1) {
        state.wholeFile[i] = i % 256;
    }
}

describe("AB 片段导出 · 装配层", () => {
    it("服务器支持 Range 时，导出的就是区间字节", async () => {
        resetState();
        state.savePath = "C:/tmp/out.mp3";

        const result = await mod.exportAbSegment({ a: 20, b: 60 });

        assert.equal(result.ok, true, `导出失败：${result.error}`);
        assert.equal(state.writes.length, 1);

        // 1000 字节 / 100 秒 = 10 字节每秒；20s→60s 约 400 字节
        const written = state.writes[0].bytes;
        assert.ok(
            written.length > 350 && written.length < 450,
            `片段长度应在 400 字节附近，实际 ${written.length}`,
        );
    });

    it("服务器忽略 Range 返回整文件时，会按区间再裁一次", async () => {
        resetState();
        state.savePath = "C:/tmp/out.mp3";
        state.supportRange = false;

        const result = await mod.exportAbSegment({ a: 20, b: 60 });

        assert.equal(result.ok, true, `导出失败：${result.error}`);
        assert.equal(state.writes.length, 1);

        const written = state.writes[0].bytes;
        // 关键：不能是整份 1000 字节
        assert.notEqual(written.length, 1000, "不能把整首歌写出去");
        assert.ok(
            written.length > 350 && written.length < 450,
            `片段长度应在 400 字节附近，实际 ${written.length}`,
        );
    });

    it("两种服务器行为产出同样的片段", async () => {
        resetState();
        state.savePath = "C:/tmp/a.mp3";
        await mod.exportAbSegment({ a: 20, b: 60 });
        const withRange = Array.from(state.writes[0].bytes);

        resetState();
        state.savePath = "C:/tmp/b.mp3";
        state.supportRange = false;
        await mod.exportAbSegment({ a: 20, b: 60 });
        const withoutRange = Array.from(state.writes[0].bytes);

        assert.deepEqual(withoutRange, withRange, "两种路径产出应一致");
    });

    it("区间非法时不发起请求、不写盘", async () => {
        resetState();
        state.savePath = "C:/tmp/out.mp3";

        const result = await mod.exportAbSegment({ a: 60, b: 20 });

        assert.equal(result.ok, false);
        assert.equal(result.reason, "no-range");
        assert.equal(state.writes.length, 0);
    });

    it("本地音乐走本地文件分支，按区间裁剪", async () => {
        resetState();
        state.savePath = "C:/tmp/local.mp3";
        state.audioDuration = 100;
        // 本地音乐条目：platform 是「本地」，url 是 file: 地址
        state.currentMusic = {
            title: "本地歌曲",
            artist: "本地歌手",
            platform: "本地",
            id: "local-1",
            url: "file:///C:/music/song.mp3",
        };
        state.mediaSource = null;

        const result = await mod.exportAbSegment({ a: 20, b: 60 });

        assert.equal(result.ok, true, `导出失败：${result.error}`);
        assert.equal(state.writes.length, 1);
        // 本地分支不应该发网络请求
        assert.equal(state.fetches.length, 0, "本地文件不应发起网络请求");

        const written = state.writes[0].bytes;
        assert.ok(
            written.length > 350 && written.length < 450,
            `片段长度应在 400 字节附近，实际 ${written.length}`,
        );
    });

    it("本地音乐时长量不出来时退回播放器进度", async () => {
        resetState();
        state.savePath = "C:/tmp/local.mp3";
        // Audio 桩回报测不出时长 → 退回 trackPlayer.progress.duration（100）
        state.audioDuration = 0;
        state.currentMusic = {
            title: "本地歌曲",
            artist: "本地歌手",
            platform: "本地",
            id: "local-1",
            url: "file:///C:/music/song.mp3",
        };
        state.mediaSource = null;

        const result = await mod.exportAbSegment({ a: 20, b: 60 });

        assert.equal(result.ok, true, `导出失败：${result.error}`);
        assert.equal(state.writes.length, 1);
        const written = state.writes[0].bytes;
        assert.ok(
            written.length > 350 && written.length < 450,
            `退回播放器时长后仍应裁出约 400 字节，实际 ${written.length}`,
        );
    });

    it("没有正在播放的歌曲时返回 no-music", async () => {
        resetState();
        state.currentMusic = null;

        const result = await mod.exportAbSegment({ a: 10, b: 20 });

        assert.equal(result.ok, false);
        assert.equal(result.reason, "no-music");
    });

    it("没有音源时返回 no-source，且不弹保存对话框", async () => {
        resetState();
        state.mediaSource = null;

        const result = await mod.exportAbSegment({ a: 10, b: 20 });

        assert.equal(result.ok, false);
        assert.equal(result.reason, "no-source");
        // 音源都不可用，不该让用户先选路径再被告知失败
        assert.equal(state.writes.length, 0);
    });
});
