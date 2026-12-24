/**
 * 装配层（真实 index.ts）的歌词探测缓存单测。
 *
 * 验证早停探测（hasGoodCandidate）、候选复查（checkCandidateLyrics）与
 * 正式采用对同一候选只发一次插件 getLyric，不因阶段切换重复请求。
 *
 * 用 Node 22 module.registerHooks 把外设换成可观测 stub；
 * src/common/lyric-util.ts 等纯模块仍走真实代码。
 */
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import * as nodeModule from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const srcRoot = path.resolve(process.cwd(), "src");

interface IAssemblyState {
    getLyricCalls: Array<{ pluginHash: string; id: string }>;
    lyricById: Map<string, ILyric.ILyricSource | null>;
}

const state: IAssemblyState = {
    getLyricCalls: [],
    lyricById: new Map(),
};
(globalThis as any).__smartLyricAssemblyState = state;

const mk = (code: string) =>
    "data:text/javascript," + encodeURIComponent(code);

const pluginManagerStub = mk(`
const s = globalThis.__smartLyricAssemblyState;
const plugin = {
  hash: "p1",
  platform: "网易云音乐",
  supportedSearchType: ["music"],
  defaultSearchType: "music",
};
export default {
  getSearchablePlugins() { return [plugin]; },
  getPluginByHash(hash) { return hash === plugin.hash ? plugin : null; },
  async callPluginDelegateMethod(target, method, ...args) {
    if (method === "search") {
      const query = args[0];
      return {
        data: query.includes("晴天")
          ? [{ id: "1", platform: "网易云音乐", title: "晴天", artist: "周杰伦" }]
          : [],
      };
    }
    if (method === "getLyric") {
      const item = args[0];
      s.getLyricCalls.push({ pluginHash: target.hash, id: item.id });
      return s.lyricById.get(item.id) ?? null;
    }
    return null;
  },
};
`);

const specMocks = new Map<string, string>([
    ["@shared/plugin-manager/renderer", pluginManagerStub],
    ["@/common/media-util", mk(`
export function getMediaPrimaryKey(item) { return item.title + "|" + item.artist; }
`)],
    ["@renderer/core/link-lyric", mk(`
export async function linkLyric() {}
`)],
    ["@renderer/core/search-key", mk(`
export function getSearchKeyForTarget(target) {
  return { keyword: (target.title ?? "") + " " + (target.artist ?? ""), title: target.title };
}
`)],
    ["@/common/store", mk(`
export default class Store {
  constructor(init) { this.value = init; }
  getValue() { return this.value; }
  setValue(v) { this.value = v; }
}
`)],
    // store.ts 里 `import { ICandidateScore }` 是纯类型导入，
    // Node ESM 静态检查会要求运行期具名导出；本组用例不读写 store 状态，直接 stub。
    ["./store", mk(`
export const ISmartLyricCandidate = undefined;
export default class Store {
  constructor(init) { this.value = init; }
  getValue() { return this.value; }
  setValue(v) { this.value = v; }
}
`)],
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

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        if (specifier.startsWith(".")) {
            const parentFile = context?.parentURL;
            if (parentFile) {
                const basePath = path.dirname(fileURLToPath(parentFile));
                const candidate = path.resolve(basePath, specifier);
                for (const suffix of ["", ".ts", ".tsx", "/index.ts"]) {
                    const target = candidate + suffix;
                    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
                        return {
                            url: pathToFileURL(target).href,
                            shortCircuit: true,
                        };
                    }
                }
            }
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
        }
        return nextResolve(specifier, context);
    },
});

let mod: typeof import("./index.ts");

before(async () => {
    const indexUrl = pathToFileURL(
        path.join(srcRoot, "renderer/core/smart-lyric/index.ts"),
    ).href;
    mod = await import(indexUrl);
});

const bilingualSource: ILyric.ILyricSource = {
    rawLrc: "[00:01.00]晴天\n[00:03.00]故事的小黄花",
    translation: "[00:01.00]Sunny Day\n[00:03.00]The little yellow flower",
};

function makeCandidate(id: string, overrides: Record<string, unknown> = {}) {
    return {
        item: { id, platform: "网易云音乐", title: "晴天", artist: "周杰伦" },
        platform: "网易云音乐",
        pluginHash: "p1",
        score: 0.95,
        detail: {},
        ...overrides,
    } as any;
}

describe("smart-lyric 探测缓存复用", () => {
    it("同一候选连续复查只发一次 getLyric", async () => {
        state.getLyricCalls.length = 0;
        state.lyricById.clear();
        state.lyricById.set("1", bilingualSource);

        const candidate = makeCandidate("1");
        const first = await mod.checkCandidateLyrics([candidate], 8);
        const second = await mod.checkCandidateLyrics([candidate], 8);

        assert.equal(first.get("网易云音乐@1"), true);
        assert.equal(second.get("网易云音乐@1"), true);
        assert.equal(state.getLyricCalls.length, 1);
        assert.equal(candidate.bilingual, true);
        assert.equal(candidate.lyricSource, bilingualSource);
    });

    it("早停探测与后续复查共用缓存", async () => {
        state.getLyricCalls.length = 0;
        state.lyricById.clear();
        state.lyricById.set("1", bilingualSource);

        const candidates = await mod.searchLyricCandidates(
            { title: "晴天", artist: "周杰伦" },
            { stopWhenScore: 0.8, requireBilingual: true },
        );
        assert.equal(candidates.length, 1);
        assert.equal(state.getLyricCalls.length, 1);

        const usable = await mod.checkCandidateLyrics(candidates, 8);
        assert.equal(usable.get("网易云音乐@1"), true);
        assert.equal(state.getLyricCalls.length, 1);
    });

    it("备选来源提供歌词时只请求一次且返回原备选", async () => {
        state.getLyricCalls.length = 0;
        state.lyricById.clear();
        state.lyricById.set("2", bilingualSource);

        const alternate = makeCandidate("2");
        const candidate = makeCandidate("3", { alternates: [alternate] });
        const first = await mod.checkCandidateLyrics([candidate], 8);
        const second = await mod.checkCandidateLyrics([candidate], 8);

        assert.equal(first.get("网易云音乐@3"), true);
        assert.equal(second.get("网易云音乐@3"), true);
        assert.deepEqual(
            state.getLyricCalls.map((c) => c.id),
            ["3", "2"],
        );
        assert.equal(candidate.bilingual, true);
        assert.equal(alternate.bilingual, true);
        assert.equal(candidate.lyricSource, bilingualSource);
        assert.equal(alternate.lyricSource, bilingualSource);
    });

    it("无歌词候选的负结果也被缓存，复查不重发", async () => {
        state.getLyricCalls.length = 0;
        state.lyricById.clear();

        const alternate = makeCandidate("5");
        const candidate = makeCandidate("4", { alternates: [alternate] });
        const first = await mod.checkCandidateLyrics([candidate], 8);
        const second = await mod.checkCandidateLyrics([candidate], 8);

        assert.equal(first.get("网易云音乐@4"), false);
        assert.equal(second.get("网易云音乐@4"), false);
        assert.deepEqual(
            state.getLyricCalls.map((c) => c.id),
            ["4", "5"],
        );
    });
});
