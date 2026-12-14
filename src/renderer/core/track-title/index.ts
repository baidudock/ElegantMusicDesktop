/**
 * 歌名 / 歌手统一解析的装配层（真实外设）。
 *
 * - 启动时从**已入库的歌单详情**构建一次内存语料索引，零体积增长、零网络请求、
 *   离线可用；同一首歌在不同音源下的 (title, artist) 互为标准答案。
 * - 所有判定逻辑在 pure.ts，本文件只负责取数、缓存、开关读取与 UI 通知。
 * - 不碰音频链路：只读歌单数据，不调任何播放器命令。
 *
 * 语料构建是异步且不阻塞启动的；未就绪时解析自动退化为启发式提取，
 * 就绪后通过 corpusVersionStore 通知界面重渲染。
 */

import Store from "@/common/store";
import AppConfig from "@shared/app-config/renderer";
import { exportAllSheetDetails } from "@renderer/core/music-sheet/frontend";
import { getMusicMeta } from "@renderer/core/music-meta";

import {
    buildTitleCorpus,
    extractTrackTitle,
    resolveEffectiveMusic,
    resolveTitleCorpus,
    type ICorpusEntry,
    type IEffectiveMusic,
    type ITitleCorpus,
} from "./pure.ts";

/**
 * 只读取证：语料库能否为这首歌给出可信歌手（不含 meta、不含开关）。
 * 供自动矫正判断「歌手是噪声且语料确实没有候选」使用——resolveEffectiveMusic
 * 在 meta 命中时不再查语料，无法回答这个问题，故单独查一次。
 */
export function corpusArtistFor(title: unknown): string {
    const extracted = extractTrackTitle(String(title ?? ""));
    const hit = resolveTitleCorpus(corpus, extracted.title);
    return hit?.artist ?? "";
}

/** 语料版本号：每次重建 +1，供界面订阅 */
const corpusVersionStore = new Store<number>(0);

let corpus: ITitleCorpus | null = null;
let building: Promise<void> | null = null;

/** 供展示层订阅，语料就绪 / 刷新后重算标题 */
export function useTitleCorpusVersion(): number {
    return corpusVersionStore.useValue();
}

export function getTitleCorpus(): ITitleCorpus | null {
    return corpus;
}

/** 把歌单详情摊平成语料条目；同一首歌出现多次会自然形成投票权重 */
function collectEntries(sheets: unknown): ICorpusEntry[] {
    const entries: ICorpusEntry[] = [];
    if (!Array.isArray(sheets)) {
        return entries;
    }
    for (const sheet of sheets) {
        const list = (sheet as { musicList?: unknown })?.musicList;
        if (!Array.isArray(list)) {
            continue;
        }
        for (const item of list) {
            if (!item || typeof item !== "object") {
                continue;
            }
            const music = item as { title?: unknown; artist?: unknown };
            const title = typeof music.title === "string" ? music.title : "";
            if (!title.trim()) {
                continue;
            }
            entries.push({
                title,
                artist: typeof music.artist === "string" ? music.artist : "",
            });
        }
    }
    return entries;
}

/**
 * 构建 / 刷新语料索引。可重复调用：并发时复用同一个 Promise，
 * 失败时保留旧语料（或安全退化到启发式），不抛到启动链上。
 */
export function refreshTitleCorpus(): Promise<void> {
    if (building) {
        return building;
    }
    building = (async () => {
        try {
            const sheets = await exportAllSheetDetails();
            corpus = buildTitleCorpus(collectEntries(sheets));
            corpusVersionStore.setValue((v) => v + 1);
        } catch (e) {
            // 歌单读取失败不影响应用启动，解析会退化到启发式提取
            console.log("[track-title] 语料库构建失败，退化到启发式提取", e);
        } finally {
            building = null;
        }
    })();
    return building;
}

/** bootstrap 挂载一次（不阻塞启动） */
export function setupTitleCorpus() {
    void refreshTitleCorpus();
}

const TRACK_TITLE_BRIDGE = "__elegantMusicTrackTitle";

export interface ITrackTitleBridge {
    /** 用当前语料与开关解析一段标题 / 歌手（只读，不写盘） */
    resolve(
        title: string,
        artist?: string,
        platform?: string,
        id?: string,
    ): IEffectiveMusic;
    /** 当前语料分组数，0 表示尚未就绪 */
    corpusSize(): number;
    enabled(): boolean;
    /** 触发一次语料重建（只读歌单，不写盘） */
    refresh(): Promise<void>;
    /**
     * 仅供验收：用给定条目重建内存索引，不写盘、不影响歌单数据。
     * 隔离实例的 userData 为空，需要注入可控语料才能验证歌手投票。
     */
    seedCorpus(entries: ICorpusEntry[]): number;
}

/**
 * 挂一个只读诊断桥到 globalThis，供 CDP 真机验收检查解析结果。
 * 不订阅播放器、不写 IndexedDB、不碰音频链路。幂等。
 */
export function installTrackTitleBridge(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[TRACK_TITLE_BRIDGE]) {
        return false;
    }
    const api: ITrackTitleBridge = {
        resolve(title, artist = "", platform = "__probe__", id = "__probe__") {
            return resolveMusicItem({
                platform,
                id,
                title,
                artist,
            } as IMusic.IMusicItem);
        },
        corpusSize: () => corpus?.groups.size ?? 0,
        enabled: () => AppConfig.getConfig("playMusic.smartTrackTitle") !== false,
        refresh: () => refreshTitleCorpus(),
        seedCorpus(entries: ICorpusEntry[]) {
            corpus = buildTitleCorpus(entries);
            corpusVersionStore.setValue((v) => v + 1);
            return corpus.groups.size;
        },
    };
    Object.defineProperty(root, TRACK_TITLE_BRIDGE, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}

/**
 * 统一解析出口：展示层与播放统计共用。
 * 尊重用户手动改过的信息（applyMusicMeta 语义）与设置页开关。
 */
export function resolveMusicItem(
    musicItem?: IMusic.IMusicItem | null,
): IEffectiveMusic {
    if (!musicItem) {
        return resolveEffectiveMusic("", "");
    }
    const meta = getMusicMeta(musicItem);
    return resolveEffectiveMusic(musicItem.title, musicItem.artist, {
        enabled: AppConfig.getConfig("playMusic.smartTrackTitle") !== false,
        metaTitle: meta?.title,
        metaArtist: meta?.artist,
        corpus,
    });
}
