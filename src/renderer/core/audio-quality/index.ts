/**
 * 音质分析运行时：切歌后异步抓取当前音源的头部字节，判定编码与等级并缓存。
 *
 * 硬约束：
 * - 只读抓取，不碰 <audio> 的 src / crossOrigin / volume（AGENTS.md 红线 4）；
 * - 抓取走 Range 只取头部少量字节，本地文件读全文后截取，失败静默落 unknown；
 * - 同一首歌只分析一次，结果按 platform@id 缓存，避免反复抓字节。
 *
 * 纯判定逻辑在 ./pure.ts，本文件只负责“取字节 + 缓存 + 订阅”。
 */

import Store from "@/common/store";
import { getMediaPrimaryKey } from "@/common/media-util";
import { fsUtil } from "@shared/utils/renderer";
import trackPlayer from "@renderer/core/track-player";
import {
    evaluateAudioQuality,
    type IQualityAssessment,
} from "./pure";

/** 头部最多读多少字节：覆盖 ID3 标签 + 若干 MP3 帧 / FLAC STREAMINFO 足够 */
const HEADER_BYTES = 256 * 1024;
/** 在线抓取超时 */
const FETCH_TIMEOUT_MS = 10_000;

/** 缓存：platform@id → 分析结果 */
const qualityMap = new Map<string, IQualityAssessment>();
/** 正在进行的分析，避免同一首并发重复抓 */
const inFlight = new Map<string, Promise<IQualityAssessment>>();
/** 供 React 订阅 */
const qualityStore = new Store<Record<string, IQualityAssessment>>({});

function notify() {
    const obj: Record<string, IQualityAssessment> = {};
    qualityMap.forEach((value, key) => {
        obj[key] = value;
    });
    qualityStore.setValue(obj);
}

/** 订阅所有音质分析结果 */
export function useAudioQuality() {
    return qualityStore.useValue();
}

/** 取某首歌的音质分析结果（可能还没分析，返回 null） */
export function getAudioQuality(
    musicItem?: IMedia.IMediaBase | null,
): IQualityAssessment | null {
    if (!musicItem) {
        return null;
    }
    return qualityMap.get(getMediaPrimaryKey(musicItem)) ?? null;
}

/** file:// URL 转本地路径 */
function fileUrlToPath(fileUrl: string): string {
    let result = decodeURIComponent(fileUrl.replace(/^file:\/\//, ""));
    if (/^\/[a-zA-Z]:/.test(result)) {
        result = result.slice(1);
    }
    return result;
}

/** 从在线音源抓头部字节（Range 请求） */
async function fetchRemoteHeader(url: string): Promise<Uint8Array> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const response = await fetch(url, {
            headers: { Range: `bytes=0-${HEADER_BYTES - 1}` },
            signal: controller.signal,
        });
        if (!response.ok && response.status !== 206) {
            throw new Error(`HTTP ${response.status}`);
        }
        const buffer = await response.arrayBuffer();
        return new Uint8Array(buffer);
    } finally {
        clearTimeout(timer);
    }
}

/** 从本地音频抓头部字节（读全文后截取，只做一次并缓存） */
async function fetchLocalHeader(url: string): Promise<Uint8Array> {
    const raw = (await fsUtil.readFileBytes(fileUrlToPath(url))) as Uint8Array;
    return raw.subarray(0, HEADER_BYTES);
}

/** 判断 URL 是否本地音源 */
export function isLocalSourceUrl(url: string): boolean {
    return url.startsWith("file://");
}

/**
 * 分析指定音源地址，返回音质评估。抓字节失败时按插件档位给出低置信度结果。
 */
export async function analyzeSourceUrl(
    url: string,
    pluginQuality?: string,
): Promise<IQualityAssessment> {
    let bytes: Uint8Array | null = null;
    try {
        bytes = isLocalSourceUrl(url)
            ? await fetchLocalHeader(url)
            : await fetchRemoteHeader(url);
    } catch {
        // 抓取失败是常态（跨域/分片/加密音源），静默按插件档位兜底即可
    }
    return evaluateAudioQuality(bytes, pluginQuality);
}

/**
 * 分析当前播放的歌曲。返回缓存结果或触发一次异步分析。
 * 未播放 / 音源地址还没就绪时返回 null —— 不缓存过早的 unknown，
 * 让界面在音源 resolve 后重试（首次播放/切歌时 currentSourceUrl 会晚于 musicItem 就绪）。
 */
export function analyzeCurrentTrack(): Promise<IQualityAssessment> | null {
    const musicItem = trackPlayer.currentMusic;
    if (!musicItem) {
        return null;
    }
    const sourceUrl = trackPlayer.currentSourceUrl;
    // 音源还没 resolve（首播/切歌瞬间）：返回 null，不落 unknown 缓存
    if (!sourceUrl) {
        return null;
    }
    const key = getMediaPrimaryKey(musicItem);
    const cached = qualityMap.get(key);
    if (cached) {
        return Promise.resolve(cached);
    }
    const running = inFlight.get(key);
    if (running) {
        return running;
    }
    const pluginQuality = trackPlayer.currentMediaSource?.quality;
    const task = analyzeSourceUrl(sourceUrl, pluginQuality)
        .then((result) => {
            qualityMap.set(key, result);
            inFlight.delete(key);
            notify();
            return result;
        })
        .catch((): IQualityAssessment => {
            inFlight.delete(key);
            const fallback = evaluateAudioQuality(null, pluginQuality);
            qualityMap.set(key, fallback);
            notify();
            return fallback;
        });
    inFlight.set(key, task);
    return task;
}

/** 只读诊断桥的 key（供 CDP 真机验收直接检查当前播放音源与分析结果） */
const AUDIO_QUALITY_BRIDGE = "__elegantMusicAudioQuality";

interface IAudioQualityBridge {
    currentSourceUrl(): string | null;
    currentAssessment(): IQualityAssessment | null;
    analyzeNow(): Promise<IQualityAssessment> | null;
}

/**
 * 挂一个只读诊断桥到 globalThis。只暴露查询与“触发一次分析”，
 * 不订阅播放器、不写 IndexedDB、不碰音频节点。幂等。
 */
export function installAudioQualityBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[AUDIO_QUALITY_BRIDGE]) {
        return false;
    }
    const api: IAudioQualityBridge = {
        currentSourceUrl: () => trackPlayer.currentSourceUrl,
        currentAssessment: () => getAudioQuality(trackPlayer.currentMusic),
        analyzeNow: analyzeCurrentTrack,
    };
    Object.defineProperty(root, AUDIO_QUALITY_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}

/** 清空缓存（换库/清数据时调用） */
export function clearAudioQualityCache() {
    qualityMap.clear();
    inFlight.clear();
    notify();
}
