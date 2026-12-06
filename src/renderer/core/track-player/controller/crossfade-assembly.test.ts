/**
 * 阶段 2 crossfade 受控方法的装配层机器防线。
 *
 * 用 Node 22 module.registerHooks 把 audio-controller 的重依赖全部换成可观测 stub，
 * 并注入最小可用的 Audio / document / window 全局，从而能用 node:test 直接实例化
 * AudioController，验证设计文档 §六第 4 项的四条防线：
 * 1. 关闭态（未调用 startCrossfade）不创建第二元素、不改任何音量；
 * 2. 非 file: URL / 非法参数永不创建第二元素；
 * 3. 交叉结束音量精确恢复基准值（userVolume × localGain），onvolumechange 不写回偏好；
 * 4. 失败（onerror / play 被拒）静默取消，恢复正常音量，不弹提示。
 *
 * 不验证听感（那是人工真机项），只验证可自动化的状态与副作用契约。
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import * as nodeModule from "node:module";

const registerHooks = (nodeModule as any).registerHooks as (hooks: any) => void;
const mk = (code: string) => "data:text/javascript," + encodeURIComponent(code);

// ---- 最小 audio 元素 stub ----
class FakeAudio {
    src = "";
    volume = 1;
    paused = true;
    ended = false;
    preload = "";
    controls = false;
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    parentNode: any = null;
    onerror: (() => void) | null = null;
    onplaying: (() => void) | null = null;
    onpause: (() => void) | null = null;
    onended: (() => void) | null = null;
    onvolumechange: (() => void) | null = null;
    ontimeupdate: (() => void) | null = null;
    ondurationchange: (() => void) | null = null;
    onloadedmetadata: (() => void) | null = null;
    onratechange: (() => void) | null = null;
    playResult: Promise<void> = Promise.resolve();
    playCalls = 0;
    setAttribute(k: string, v: string) {
        this.attributes.set(k, v);
    }
    removeAttribute(k: string) {
        this.attributes.delete(k);
    }
    play(): Promise<void> {
        this.playCalls += 1;
        this.paused = false;
        return this.playResult;
    }
    pause() {
        this.paused = true;
    }
    load() {
        /* noop */
    }
    appendChild() {
        /* noop */
    }
}

interface IGlobalState {
    created: FakeAudio[];
    bodyChildren: FakeAudio[];
    volumePreferenceWrites: number[];
}
const g: IGlobalState = {
    created: [],
    bodyChildren: [],
    volumePreferenceWrites: [],
};
(globalThis as any).__cfState = g;

const fakeBody = {
    appendChild(el: FakeAudio) {
        g.bodyChildren.push(el);
        el.parentNode = this;
    },
    removeChild(el: FakeAudio) {
        const i = g.bodyChildren.indexOf(el);
        if (i >= 0) {
            g.bodyChildren.splice(i, 1);
        }
        el.parentNode = null;
    },
};
const fakeDocument = { body: fakeBody };
(globalThis as any).document = fakeDocument;
(globalThis as any).window = (globalThis as any).window ?? {};

const hlsStub = mk(`
export const Events = { ERROR: "error" };
export const HlsConfig = undefined;
export default class Hls {
  static isSupported() { return false; }
  attachMedia() {} detachMedia() {} on() {} off() {} destroy() {} loadSource() {}
}
`);
const mediaSessionStub = mk(`
export function setMediaSessionMetadata() {}
export function clearMediaSessionMetadata() {}
export function setMediaSessionPlaybackState() {}
`);
const constantStub = mk(`
export const PlayerState = { None: 0, Paused: 1, Playing: 2, Buffering: 3 };
`);

const specMocks = new Map<string, string>([
    ["hls.js", hlsStub],
    ["@/common/constant", constantStub],
    ["@/types/audio-controller", mk("export const IAudioController = undefined;")],
    ["@renderer/core/track-player/enum", mk("export const ErrorReason = {};")],
    ["@renderer/core/track-player/media-session", mediaSessionStub],
    ["@renderer/core/track-player/controller/controller-base", mk("export default class {}")],
    ["@/common/media-util", mk("export function isSameMedia() { return false; }")],
    ["@/renderer/utils/get-url-ext", mk("export default function() { return \"\"; }")],
    ["@renderer/utils/media-url", mk("export function resolveMediaUrl(url) { return { url, headers: null }; }")],
    ["@/assets/imgs/album-cover.jpg", mk("export default \"\";")],
]);

registerHooks({
    resolve(specifier: string, context: any, nextResolve: any) {
        if (specMocks.has(specifier)) {
            return { url: specMocks.get(specifier), shortCircuit: true };
        }
        // 源码里的相对导入省略了 .ts（webpack 解析）；node:test 需要补上
        if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
            return nextResolve(specifier + ".ts", context);
        }
        return nextResolve(specifier, context);
    },
});

// 拦截全局 Audio 构造
const OriginalAudio = (globalThis as any).Audio;
(globalThis as any).Audio = class extends FakeAudio {
    constructor() {
        super();
        g.created.push(this);
    }
};

let AudioController: any;
const activeControllers: any[] = [];
before(async () => {
    // setInterval 在构造里启动；测试结束 destroy 清掉
    const mod = await import("./audio-controller.ts");
    AudioController = mod.default;
});

beforeEach(() => {
    // 每个测试开始前统一重置，避免某测试断言失败后污染后续
    g.created.length = 0;
    g.bodyChildren.length = 0;
    g.volumePreferenceWrites.length = 0;
    while (activeControllers.length) {
        activeControllers.pop().destroy();
    }
});

after(() => {
    while (activeControllers.length) {
        activeControllers.pop().destroy();
    }
    (globalThis as any).Audio = OriginalAudio;
});

function newController() {
    const c = new AudioController();
    activeControllers.push(c);
    // 设置音量偏好写入探针
    c.onVolumeChange = (v: number) => g.volumePreferenceWrites.push(v);
    return c;
}

describe("阶段 2 crossfade 受控方法装配防线", () => {
    it("关闭态：未调用 startCrossfade 时不创建第二元素、不写音量偏好", () => {
        const c = newController();
        assert.equal(c.isCrossfading, false);
        // 构造只创建 1 个主 audio
        assert.equal(g.created.length, 1);
        assert.deepEqual(g.volumePreferenceWrites, []);
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
    });

    it("非 file: URL / 非法时长 永不创建第二元素", () => {
        const c = newController();
        assert.equal(c.startCrossfade("https://cdn.test/a.mp3", 3), false);
        assert.equal(c.startCrossfade("blob:http://x/uuid", 3), false);
        assert.equal(c.startCrossfade("file:///a.mp3", 0), false);
        assert.equal(c.startCrossfade("", 3), false);
        // 只有主元素
        assert.equal(g.created.length, 1);
        assert.equal(c.isCrossfading, false);
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
    });

    it("启动交叉：第二元素存在、无 crossOrigin、音量从 0 开始", () => {
        const c = newController();
        c.setVolume(0.6);
        c.setLocalGain(0.5); // base = 0.3
        assert.equal(c.startCrossfade("file:///next.mp3", 3), true);
        assert.equal(c.isCrossfading, true);
        assert.equal(g.created.length, 2);
        const second = g.created[1];
        assert.equal(second.attributes.has("crossorigin"), false);
        assert.equal(second.volume, 0);
        assert.equal(second.src, "file:///next.mp3");
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
        g.volumePreferenceWrites.length = 0;
    });

    it("包络推进只写元素音量，不触发 onvolumechange 写回用户偏好", () => {
        const c = newController();
        c.setVolume(0.6);
        c.setLocalGain(0.5); // base = 0.3
        g.volumePreferenceWrites.length = 0; // 清掉 setVolume 的自上报
        c.startCrossfade("file:///next.mp3", 3);
        const primary = (c as any).audio;
        const second = (c as any).crossfadeAudio;
        c.updateCrossfade(0.5, 0.5);
        assert.equal(primary.volume, 0.15); // 0.3 × 0.5
        assert.equal(second.volume, 0.15);
        // 手动触发 volumechange，交叉态必须跳过写回
        primary.volume = 0.02;
        primary.onvolumechange?.();
        assert.deepEqual(g.volumePreferenceWrites, []);
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
    });

    it("交叉结束：音量精确恢复基准、第二元素被清理、交叉态清除", () => {
        const c = newController();
        c.setVolume(0.7);
        c.setLocalGain(0.8); // base = 0.56
        c.startCrossfade("file:///next.mp3", 3);
        const primary = (c as any).audio;
        c.updateCrossfade(0, 1);
        assert.equal(primary.volume, 0);
        c.finishCrossfade(3);
        assert.equal(c.isCrossfading, false);
        // 精确恢复到交叉开始时的基准（0.7×0.8 的浮点值），容差与 onvolumechange 一致
        assert.ok(Math.abs(primary.volume - 0.56) < 0.001);
        // 第二元素已从 body 摘除
        assert.equal(g.bodyChildren.some((el) => el.src === "file:///next.mp3"), false);
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
        g.volumePreferenceWrites.length = 0;
    });

    it("失败降级：play 被拒时静默取消，恢复正常音量，不弹提示", () => {
        const c = newController();
        c.setVolume(0.9);
        c.setLocalGain(1);
        const primary = (c as any).audio;
        c.startCrossfade("file:///next.mp3", 3);
        assert.equal(c.isCrossfading, true);
        // 触发 play 失败（startCrossfade 内部已捕获并 cancel）
        // 这里用 onerror 路径验证静默取消
        const second = g.created[1];
        second.onerror?.();
        assert.equal(c.isCrossfading, false);
        assert.equal(primary.volume, 0.9);
        g.volumePreferenceWrites.length = 0;
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
    });

    it("cancelCrossfade 在非交叉态是 no-op，不产生副作用", () => {
        const c = newController();
        c.setVolume(0.5);
        g.volumePreferenceWrites.length = 0;
        c.cancelCrossfade();
        assert.deepEqual(g.volumePreferenceWrites, []);
        assert.equal(c.isCrossfading, false);
        assert.equal(g.created.length, 1);
        c.destroy();
        g.created.length = 0;
        g.bodyChildren.length = 0;
    });
});
