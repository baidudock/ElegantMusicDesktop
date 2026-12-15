/**
 * 「通过声音识别歌手」装配层。
 *
 * 右键菜单是显式动作：逐首取音源 → audd.io 识别 → 纯模块决策 →
 * 一次批量写进 music-meta 覆盖层。列表、播放栏、播放统计立刻统一，
 * 原始条目、插件数据、歌单文件一字不改，可在「编辑歌曲信息」里恢复。
 *
 * 与「自动矫正」的区别：矫正靠歌单语料库/标题规则猜歌手，
 * 这里靠音频本身认歌，能补上语料库里完全没有的歌手。
 * 识别结果只有歌名对得上、当前歌手为空或噪声时才写入（见 pure 模块契约）。
 */

import AppConfig from "@shared/app-config/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import { i18n } from "@/shared/i18n/renderer";
import { getMediaPrimaryKey } from "@/common/media-util";
import trackPlayer from "@renderer/core/track-player";
import {
    captureFromUrl,
    recognizeAudio,
} from "@renderer/core/audio-recognition";
import { getMusicMeta, setMusicMetaBatch } from "@renderer/core/music-meta";
import { getTitleCorpus } from "@renderer/core/track-title";
import { resolveEffectiveMusic } from "@renderer/core/track-title/pure.ts";
import isLocalMusic from "@/renderer/utils/is-local-music";

import {
    decideArtistRecognition,
    summarizeArtistRecognition,
    type IArtistRecognitionDecision,
    type IArtistRecognitionSummary,
    type ICorrectionOverride,
} from "./artist-recognition.pure.ts";

/** 并发识别上限：audd.io 有额度限制，逐首串行又太慢 */
const MAX_CONCURRENCY = 2;

/** 取源时的音质顺序，与播放器一致 */
const QUALITY_ORDER: IMusic.IQualityKey[] = ["standard", "low", "high", "super"];

export interface IRecognizedArtist {
    title: string;
    artist: string;
}

export interface IArtistRecognitionOptions {
    /**
     * 注入识别结果（key 为 platform@id），供 CDP 真机验收绕过网络；
     * 不传时走真实的取源 + 识别链路。
     */
    results?: Record<string, IRecognizedArtist | null>;
    /** 覆盖 token（验收用） */
    token?: string;
    onProgress?: (done: number, total: number) => void;
}

export interface IArtistRecognitionExample {
    title: string;
    artist: string;
    from: string;
}

export interface IArtistRecognitionResult extends IArtistRecognitionSummary {
    /** 取源 / 网络识别失败的条目数 */
    failed: number;
    /** 最多 3 条写入样例，供验收脚本核对 */
    examples: IArtistRecognitionExample[];
    /** 缺少识别服务 token 时置位，UI 引导去设置页 */
    error?: "missing_token";
}

export interface IArtistRecognitionDecisionInput {
    rawTitle?: unknown;
    rawArtist?: unknown;
    effectiveTitle?: unknown;
    recognizedTitle?: unknown;
    recognizedArtist?: unknown;
    existing?: ICorrectionOverride | null;
}

const BRIDGE = "__elegantMusicArtistRecognition";

function emptyResult(): IArtistRecognitionResult {
    return {
        ...summarizeArtistRecognition([]),
        failed: 0,
        examples: [],
    };
}

/** 取一首歌的可播放音源：当前播放优先，否则问插件逐个音质要 */
async function resolveSourceUrl(musicItem: IMusic.IMusicItem): Promise<string> {
    if (trackPlayer.isCurrentMusic(musicItem) && trackPlayer.currentSourceUrl) {
        return trackPlayer.currentSourceUrl;
    }
    for (const quality of QUALITY_ORDER) {
        try {
            const source = await PluginManager.callPluginDelegateMethod(
                { platform: musicItem.platform },
                "getMediaSource",
                musicItem,
                quality,
            );
            if (source?.url) {
                return source.url;
            }
        } catch {
            // 单个音质失败继续试下一个
        }
    }
    throw new Error("无法获取音源");
}

/** 真实识别：抓音源开头一段 → 识别服务 */
async function recognizeOne(
    musicItem: IMusic.IMusicItem,
    token: string,
): Promise<IRecognizedArtist> {
    const url = await resolveSourceUrl(musicItem);
    const clip = await captureFromUrl(url);
    const result = await recognizeAudio(clip, token);
    return { title: result.title, artist: result.artist };
}

/** 与自动矫正同一口径：显式动作强制开启智能歌名提取，meta 优先级最高 */
function effectiveTitleOf(
    musicItem: IMusic.IMusicItem,
    meta: IMusic.IMusicMetaItem | null,
): string {
    const effective = resolveEffectiveMusic(musicItem.title, musicItem.artist, {
        enabled: true,
        metaTitle: meta?.title,
        metaArtist: meta?.artist,
        corpus: getTitleCorpus(),
    });
    return String(effective.title || musicItem.title || "");
}

function existingOf(meta: IMusic.IMusicMetaItem | null): ICorrectionOverride | null {
    if (!meta) {
        return null;
    }
    return { title: meta.title, artist: meta.artist, album: meta.album };
}

/**
 * 批量识别歌手：决策 → 一次写盘 → 一次通知。
 * 单首失败/无结果都不影响其它条目；本地音乐与无效条目直接跳过。
 */
export async function recognizeArtistForItems(
    musicItems: IMusic.IMusicItem[],
    options?: IArtistRecognitionOptions,
): Promise<IArtistRecognitionResult> {
    const items = (musicItems ?? []).filter(
        (item) => item?.platform && item?.id && !isLocalMusic(item),
    );
    const seeded = options?.results;
    const token = String(options?.token ?? AppConfig.getConfig("lyric.recognition.token") ?? "").trim();
    if (!seeded && !token) {
        return { ...emptyResult(), error: "missing_token" };
    }

    const reasonEntries: Array<{ reason?: string }> = [];
    const entries: Array<{
        musicItem: IMusic.IMusicItem;
        override: ICorrectionOverride;
    }> = [];
    const examples: IArtistRecognitionExample[] = [];
    let failed = 0;
    let done = 0;

    const runOne = async (musicItem: IMusic.IMusicItem) => {
        try {
            let recognized: IRecognizedArtist | null = null;
            if (seeded) {
                recognized = seeded[getMediaPrimaryKey(musicItem)] ?? null;
                if (!recognized) {
                    failed++;
                    return;
                }
            } else {
                recognized = await recognizeOne(musicItem, token);
            }
            const meta = getMusicMeta(musicItem);
            const decision = decideArtistRecognition({
                rawTitle: musicItem.title,
                rawArtist: musicItem.artist,
                effectiveTitle: effectiveTitleOf(musicItem, meta),
                recognizedTitle: recognized.title,
                recognizedArtist: recognized.artist,
                existing: existingOf(meta),
            });
            reasonEntries.push({ reason: decision.reason });
            if (decision.override) {
                entries.push({ musicItem, override: decision.override });
                if (examples.length < 3) {
                    examples.push({
                        title: String(musicItem.title ?? ""),
                        artist: decision.artist,
                        from: String(musicItem.artist ?? ""),
                    });
                }
            }
        } catch (e) {
            console.log("[artist-recognition] 识别失败", getMediaPrimaryKey(musicItem), e);
            failed++;
        } finally {
            done++;
            options?.onProgress?.(done, items.length);
        }
    };

    // 固定大小的并发池，避免一次多选打满识别额度
    let cursor = 0;
    const workers = Array.from(
        { length: Math.min(MAX_CONCURRENCY, Math.max(1, items.length)) },
        () => (async () => {
            while (cursor < items.length) {
                const index = cursor++;
                await runOne(items[index]);
            }
        })(),
    );
    await Promise.all(workers);

    if (entries.length) {
        await setMusicMetaBatch(entries);
    }
    const summary = summarizeArtistRecognition(reasonEntries);
    return {
        ...summary,
        // total 以实际处理的条目数为准（含识别失败的那些），
        // skipped 是「处理了但既没写入也不算失败」的条目数。
        total: items.length,
        skipped: Math.max(0, items.length - summary.applied - failed),
        failed,
        examples,
    };
}

export interface IArtistRecognitionBridge {
    /** 只读：预演识别决策 */
    decide(input: IArtistRecognitionDecisionInput): IArtistRecognitionDecision;
    /**
     * 仅供 CDP 真机验收：对给定条目跑完整装配链路（写当前实例 userData）。
     * results 注入识别结果，绕过取源与网络，决策/写盘/汇总都走产品同一出口。
     */
    run(
        items: Array<{ platform: string; id: string; title?: string; artist?: string }>,
        results?: Record<string, IRecognizedArtist | null>,
    ): Promise<IArtistRecognitionResult>;
    /** 读回某首歌的覆盖信息 */
    metaOf(item: { platform: string; id: string }): ICorrectionOverride | null;
    /** 右键菜单项文案，用于核对三语资源落地 */
    menuLabel(): string;
}

export function installArtistRecognitionBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[BRIDGE]) {
        return false;
    }
    const api: IArtistRecognitionBridge = {
        decide: (input) => decideArtistRecognition(input),
        run: (items, results) =>
            recognizeArtistForItems(items as IMusic.IMusicItem[], {
                results: results ?? {},
                token: "verify-bridge",
            }),
        metaOf(item) {
            return existingOf(getMusicMeta(item as IMusic.IMusicItem));
        },
        menuLabel: () =>
            i18n.t("music_list_context_menu.recognize_artist") as string,
    };
    Object.defineProperty(root, BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}
