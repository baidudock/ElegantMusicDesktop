/**
 * 换源算法的纯逻辑。
 *
 * 「当前源播不出来时，最快找到下一个能播放的源」这件事里，
 * 跟网络无关的部分全在这儿：探测结果怎么分类、候选怎么排除、怎么排序、
 * 同一首歌怎么认。
 *
 * 零依赖（只依赖同样零依赖的 duration-util），
 * 这样 node:test 能直接加载，不用起浏览器、不用起 Electron。
 */

import { normalizeDuration } from "../../../common/duration-util.ts";
import {
    isPreviewItem,
    MIN_FULL_DURATION,
} from "../music-full-version/pure.ts";
import { verifySameSong } from "../../../common/same-song.ts";

/**
 * 探测一个音源的判定结果。
 *
 * - `ok`：源是好的；
 * - `broken`：源确定坏了（403/404 这类），再试一次也是白试，只能换一条源；
 * - `uncertain`：暂时说不准（5xx、超时、网络抖动），可能自己就好了。
 *
 * 「不确定」和「坏了」必须分开 —— 把 5xx 当成坏了会导致疯狂换源，
 * 用户看到的是「一首歌点开就跳过」。
 */
export type ProbeVerdict = "ok" | "broken" | "uncertain";

/**
 * 换源的层次，从快到慢。
 *
 * - `same-platform`：同平台换音质 / 重新取一次源（1~2 个 RTT）；
 * - `local-sheet`：本地歌单里同一首歌的其它条目（本地查询 + 1 个 RTT）；
 * - `cross-platform`：跨平台搜索（2~5 个 RTT，最慢但最可能成功）。
 */
export type FallbackLayer = "same-platform" | "local-sheet" | "cross-platform";

/** 换源的层次顺序 */
export const fallbackLayers: FallbackLayer[] = [
    "same-platform",
    "local-sheet",
    "cross-platform",
];

/**
 * 音质档位。
 *
 * 与 `common/constant.ts` 的 `qualityKeys` 一致 —— 这里复制一份是为了保持零依赖
 * （constant.ts 引用了别名路径，node:test 加载不了）。
 */
const qualityLevels: IMusic.IQualityKey[] = ["low", "standard", "high", "super"];

/** 候选源最少要有的信息 */
export interface IFallbackItem {
    platform?: string | null;
    id?: string | null;
    title?: string | null;
    artist?: string | null;
    duration?: number | null;
    /** 是不是原唱 */
    isOriginArtist?: boolean | null;
    /**
     * 是不是兜底源。
     *
     * 有些源只是「实在没别的了才用」的救场（B 站用户上传版之类），
     * 有正经音源时不该先选它。
     */
    isFallback?: boolean | null;
}

/** 歌单里的一条歌（只需要用到匹配用的那几个字段） */
export interface ISheetLike<T extends IFallbackItem = IFallbackItem> {
    id?: string;
    musicList?: T[] | null;
}

/** 条目的唯一标识：平台@id */
export function mediaKey(item?: IFallbackItem | null): string {
    if (!item?.platform || !item?.id) {
        return "";
    }
    return `${item.platform}@${item.id}`;
}

/** 音源的唯一标识：平台@id@音质 */
export function sourceKey(
    platform?: string | null,
    id?: string | null,
    quality?: string | null,
): string {
    if (!platform || !id) {
        return "";
    }
    return `${platform}@${id}@${quality ?? ""}`;
}

/**
 * 音质顺序。
 *
 * @param current 当前用的音质，排第一个
 * @param order higher = 优先高音质；lower = 优先低音质
 */
export function buildQualityLadder(
    current: IMusic.IQualityKey,
    order: "higher" | "lower" = "higher",
): IMusic.IQualityKey[] {
    const idx = qualityLevels.indexOf(current);
    if (idx < 0) {
        return [...qualityLevels];
    }
    const left = qualityLevels.slice(0, idx);
    const right = qualityLevels.slice(idx + 1);
    if (order === "higher") {
        return [current, ...right, ...left.reverse()];
    }
    return [current, ...left.reverse(), ...right];
}

/**
 * HTTP 状态码 → 判定。
 *
 * 只有「换源也没用」的状态才算 broken：
 * 401/403 是鉴权或防盗链拦下（VIP 限制），404/410 是资源没了。
 *
 * 其它一律 uncertain：CDN 抖动、自己的服务端正在重启，
 * 都可能自己好起来，不能因为一次 502 就把这条源判死。
 */
export function classifyProbeStatus(status: number): ProbeVerdict {
    if (!isFinite(status)) {
        return "uncertain";
    }
    if (status >= 200 && status < 300) {
        return "ok";
    }
    if (status === 401 || status === 403) {
        return "broken";
    }
    if (status === 404 || status === 410) {
        return "broken";
    }
    return "uncertain";
}

/**
 * 请求本身失败（DNS 解析不了、连接被拒、超时）→ 不确定。
 *
 * 网络层的失败说明不了源的好坏 —— 有可能是本机网络断了。
 */
export function classifyProbeFailure(_error?: unknown): ProbeVerdict {
    return "uncertain";
}

/**
 * 归一化歌名/歌手：去掉空白与标点，转小写。
 *
 * 只做「去掉格式差异」这一件事，不动括号里的内容 ——
 * 《晴天》和《晴天 (Live)》应该当成两首，
 * 把它们混成同一首会挑到用户并不想听的现场版。
 */
export function normalizeSongText(text?: string | null): string {
    if (!text) {
        return "";
    }
    return text
        .replace(/[\s\-_·、,，.。!！?？'"“”‘’()（）【】[\]]/g, "")
        .toLowerCase();
}

/**
 * 是不是同一首歌。
 *
 * 歌名与歌手都要一样，且都得有值 ——
 * 缺歌手时宁可漏掉，也不能把同名不同歌的条目当成同一首。
 */
export function isSameSongEntry(
    a?: IFallbackItem | null,
    b?: IFallbackItem | null,
): boolean {
    if (!a || !b) {
        return false;
    }
    const titleA = normalizeSongText(a.title);
    const titleB = normalizeSongText(b.title);
    if (!titleA || titleA !== titleB) {
        return false;
    }
    const artistA = normalizeSongText(a.artist);
    const artistB = normalizeSongText(b.artist);
    if (!artistA || !artistB || artistA !== artistB) {
        return false;
    }
    return true;
}

/**
 * 从一堆完整条目里挑出「同一首歌的其它条目」。
 *
 * 排除它自己、已经试过的、明显是试听片段的。
 */
export function pickSameSongItems<T extends IFallbackItem>(
    items: (T | undefined | null)[] | null | undefined,
    original: IFallbackItem | null | undefined,
    options: { triedItemKeys?: string[] } = {},
): T[] {
    if (!original) {
        return [];
    }
    const originalKey = mediaKey(original);
    const tried = new Set(options.triedItemKeys ?? []);
    const result: T[] = [];
    const seen = new Set<string>();

    for (const item of items ?? []) {
        if (!item) {
            continue;
        }
        const key = mediaKey(item);
        if (!key || seen.has(key) || key === originalKey) {
            continue;
        }
        if (tried.has(key)) {
            continue;
        }
        if (!isSameSongEntry(item, original)) {
            continue;
        }
        seen.add(key);
        result.push(item);
    }
    return result;
}

/**
 * 在用户的歌单里找同一首歌的其它条目。
 *
 * 这是最便宜的一层：本地数据库查询，微秒级。
 * 很多歌单里本来就存着同一首歌的另一个版本（不同平台、不同 ID），
 * 拿它顶上常常比跨平台搜索快一个数量级。
 *
 * 注意：歌单里的 `musicList` 只存着「平台@id」的引用，
 * 歌名歌手得去歌曲表里取 —— 见 `source-fallback/index.ts`。
 */
export function findSameSongInSheets<T extends IFallbackItem>(
    sheets: ISheetLike<T>[] | null | undefined,
    original: IFallbackItem | null | undefined,
    options: { triedItemKeys?: string[] } = {},
): T[] {
    if (!original || !sheets?.length) {
        return [];
    }
    const all: T[] = [];
    for (const sheet of sheets) {
        all.push(...(sheet?.musicList ?? []));
    }
    return pickSameSongItems(all, original, options);
}

/** 挑选候选时的上下文 */
export interface ICandidateOptions {
    /** 原曲 */
    original?: IFallbackItem | null;
    /** 已经确认播不了的条目（平台@id） */
    brokenItemKeys?: string[];
    /** 已经试过、不要再用的条目（平台@id） */
    triedItemKeys?: string[];
}

/**
 * 过滤并排序候选源。
 *
 * 排除：
 * - 就是它自己（同平台同 ID）；
 * - 已经确认播不了的；
 * - 已经试过的；
 * - 明显是试听片段的（30 秒那种，顶上去也白搭）。
 *
 * 排序：
 * 0. 兜底源排最后 —— 有正经音源就别用救场的；
 * 1. 同平台优先（音质、封面、歌词元数据都对得上）；
 * 2. 原唱优先；
 * 3. 时长最接近原曲声明时长（DJ 版、混音版会明显偏长）；
 * 4. 都差不多就取长的。
 */
export function pickCandidates<T extends IFallbackItem>(
    candidates: T[] | null | undefined,
    options: ICandidateOptions = {},
): T[] {
    const { original, brokenItemKeys = [], triedItemKeys = [] } = options;
    const broken = new Set(brokenItemKeys);
    const tried = new Set(triedItemKeys);
    const originalKey = mediaKey(original);
    const originalDuration = normalizeDuration(original?.duration);

    const usable = (candidates ?? []).filter((it) => {
        const key = mediaKey(it);
        if (!key || key === originalKey) {
            return false;
        }
        if (broken.has(key) || tried.has(key)) {
            return false;
        }
        // 试听片段顶上去也白搭 —— 除非原曲本来就这么短
        if (
            originalDuration !== undefined &&
            originalDuration > 60 &&
            isPreviewItem(it.duration, undefined)
        ) {
            return false;
        }
        /**
         * 2026-12-19：挡掉「不是同一首歌」的候选。
         *
         * 换源成功后，新条目会被写进播放队列、写进**所有歌单**、落盘映射关系，
         * 原歌曲的歌名 / 歌手 / 专辑会被整体替代 —— 已落盘，不可逆。
         *
         * 判定见 `same-song.pure.ts`（歌名相似度为主 + 歌手辅助），
         * 结论分 `accept` / `confirm` / `reject` 三档：
         * **只有 `accept` 允许自动换**；`confirm` 交人工决策，`reject` 不给用户看。
         *
         * 没有原曲可比时（original 缺失）一律放行 —— 那是冷启动的极端情况，
         * 正常流程里 original 一定存在。
         */
        if (original) {
            const verdict = verifySameSong(original, it);
            if (verdict.verdict !== "accept") {
                return false;
            }
        }
        return true;
    });

    const declared = originalDuration ?? 0;
    usable.sort((a, b) => {
        // 0. 兜底源排最后
        const aFallback = a.isFallback ? 1 : 0;
        const bFallback = b.isFallback ? 1 : 0;
        if (aFallback !== bFallback) {
            return aFallback - bFallback;
        }
        // 1. 同平台优先
        const aSame = a.platform === original?.platform ? 0 : 1;
        const bSame = b.platform === original?.platform ? 0 : 1;
        if (aSame !== bSame) {
            return aSame - bSame;
        }
        // 2. 原唱优先
        const aOrigin = a.isOriginArtist ? 0 : 1;
        const bOrigin = b.isOriginArtist ? 0 : 1;
        if (aOrigin !== bOrigin) {
            return aOrigin - bOrigin;
        }
        // 3. 时长越接近原曲越好（DJ 版、混音版会明显偏长）
        if (declared >= MIN_FULL_DURATION) {
            const aDiff = Math.abs((normalizeDuration(a.duration) ?? 0) - declared);
            const bDiff = Math.abs((normalizeDuration(b.duration) ?? 0) - declared);
            if (aDiff !== bDiff) {
                return aDiff - bDiff;
            }
        }
        // 4. 都差不多就取长的
        return (
            (normalizeDuration(b.duration) ?? 0) -
            (normalizeDuration(a.duration) ?? 0)
        );
    });

    return usable;
}

/** 把候选条目展开成「条目 × 音质」尝试，避免固定 standard 漏掉可播音质。 */
export function buildCandidateAttempts<T extends IFallbackItem>(
    items: T[],
    currentQuality: IMusic.IQualityKey = "standard",
    itemLimit = 12,
): Array<{ musicItem: T; quality: IMusic.IQualityKey }> {
    const attempts: Array<{ musicItem: T; quality: IMusic.IQualityKey }> = [];
    const ladder = buildQualityLadder(currentQuality, "lower");
    for (const item of items.slice(0, itemLimit)) {
        // 先标准音质探路，再依次降级；高档位留到用户主动选择时尝试。
        const ordered = ["standard", ...ladder.filter((q) => q !== "standard")] as IMusic.IQualityKey[];
        for (const quality of ordered) {
            attempts.push({ musicItem: item, quality });
        }
    }
    return attempts;
}

/** 插件取链的单次硬超时（毫秒）。插件不实现取消，也必须由调用方收手。 */
export const SOURCE_FETCH_TIMEOUT = 8000;
/** 暂时性失败的重试次数（不含首次）。只重试超时/5xx，不重试 403/404。 */
export const TRANSIENT_RETRY_LIMIT = 2;
/** 重试退避：300ms、600ms，避免网络刚恢复时继续猛打接口。 */
export function retryDelayMs(retryIndex: number): number {
    return 300 * 2 ** Math.max(0, retryIndex);
}

/** 暂时性失败才值得重试；确定坏掉的源直接换下一条。 */
export function canRetryProbe(verdict: ProbeVerdict): boolean {
    return verdict === "uncertain";
}

/** 剩余预算（毫秒），<= 0 表示已经超时 */
export function remainingBudget(deadline: number, now = Date.now()): number {
    return deadline - now;
}

/**
 * 这次请求能给的超时：不能超过剩下的预算。
 *
 * 预算用完了就该收手 —— 不然「换源」会变成「一直转圈」。
 */
export function clampTimeout(perRequestMs: number, remaining: number): number {
    if (remaining <= 0) {
        return 0;
    }
    return Math.min(perRequestMs, remaining);
}
