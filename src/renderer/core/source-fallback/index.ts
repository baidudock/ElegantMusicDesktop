/**
 * 换源：当前源播不出来时，最快地找到下一个能播的源。
 *
 * 降级阶梯（从快到慢）：
 *
 * | 层 | 来源 | 成本 |
 * | --- | --- | --- |
 * | 1 | 同平台：换音质 / 重新取一次源 | 1~2 个 RTT |
 * | 2 | 本地歌单里同一首歌的其它条目 | 本地查询 + 1 个 RTT |
 * | 3 | 跨平台搜索（`getMusicAlternatives`） | 2~5 个 RTT |
 *
 * 每一层内部并行，层与层之间串行 —— 便宜的层先试，
 * 实在不行才花几秒去跨平台搜。
 *
 * 关键点：**拿到 URL 先探测**（1 个 RTT），不要直接交给播放器试播（3~10 秒）。
 * 详见 `docs/superpowers/specs/2026-12-01-next-playable-source-design.md`。
 */

import { getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import PluginManager from "@shared/plugin-manager/renderer";
import { isWeb } from "@/renderer/utils/is-web";
import MusicSheet from "@renderer/core/music-sheet";
import songStore from "@renderer/core/db/song-store";
import { searchAlternativeItems } from "@renderer/core/music-full-version";
import { delay } from "@/common/time-util";
import { probeMediaSource } from "./probe";
import { isSourceKnownFailed, markSourceFailed } from "./cache";
import {
    collectDecidableCandidates,
    DECISION_TIMEOUT,
    filterDecidedCandidate,
    hasDeclinedSourceDecision,
    requestSourceDecision,
} from "./same-song-guard";
import {
    buildCandidateAttempts,
    buildQualityLadder,
    clampTimeout,
    FallbackLayer,
    mediaKey,
    pickCandidates,
    pickSameSongItems,
    remainingBudget,
    retryDelayMs,
    SOURCE_FETCH_TIMEOUT,
    sourceKey,
    TRANSIENT_RETRY_LIMIT,
} from "./pure.ts";
import { withHardTimeout } from "./timeout.ts";

/** 桌面版的整体预算（毫秒） */
export const FALLBACK_BUDGET_DESKTOP = 45000;
/** 网页版的整体预算（毫秒）：要多绕一跳服务端，还可能赶上冷启动 */
export const FALLBACK_BUDGET_WEB = 15000;
/** 桌面版单次探测超时（毫秒） */
export const PROBE_TIMEOUT_DESKTOP = 1500;
/** 网页版单次探测超时（毫秒） */
export const PROBE_TIMEOUT_WEB = 3000;

/**
 * 同一层里，下一个候选隔多久发出去（毫秒）。
 *
 * 这是「错峰发起」（hedged request）：先发最可能成功的那个，
 * 它 400ms 内没成就把下一个也发出去 ——
 * 比「一个一个来」快得多，又不会像「全丢出去」那样把插件和网络打满。
 */
const STAGGER_MS = 400;

/** 换源的结果 */
export interface IFallbackResult {
    /** 换到的条目（同平台换音质时还是原来那个） */
    musicItem: IMusic.IMusicItem;
    /** 用的音质 */
    quality: IMusic.IQualityKey;
    /** 取到的源 */
    mediaSource: IPlugin.IMediaSourceResult;
    /** 是从哪一层找到的 */
    layer: FallbackLayer;
}

export interface IFallbackOptions {
    /** 已经试过、不要再用的条目（平台@id） */
    triedItemKeys?: string[];
    /** 整体预算（毫秒），默认按运行环境 */
    budgetMs?: number;
    /** 当前用的音质，换音质时从这里排顺序 */
    currentQuality?: IMusic.IQualityKey;
    /**
     * 自动候选被同曲校验挡光时，是否弹窗请用户决定（2026-12-19）。
     *
     * **默认 false** —— 换源链路还有别的调用方，它们不该突然弹窗打断用户。
     * 只有播放器的源救援链路传 true。
     *
     * 开启后：
     * - 外层硬超时把用户决策时间算进去（见 `findPlayableSource`）；
     * - 用户拍板后重新计算预算 —— 决策可能等几分钟，
     *   沿用旧 deadline 会让探测直接超时（用户选了也播不出来）。
     */
    allowUserDecision?: boolean;
}

/** 当前环境该给多少预算与探测超时 */
function getBudgets() {
    return isWeb()
        ? {
            budget: FALLBACK_BUDGET_WEB,
            probe: PROBE_TIMEOUT_WEB,
        }
        : {
            budget: FALLBACK_BUDGET_DESKTOP,
            probe: PROBE_TIMEOUT_DESKTOP,
        };
}

/**
 * 取某个音质下的源。
 *
 * 插件抛错或不给地址都算这个音质不可用。
 */
async function getSourceForQuality(
    musicItem: IMusic.IMusicItem,
    quality: IMusic.IQualityKey,
): Promise<IPlugin.IMediaSourceResult | null> {
    try {
        const source = await PluginManager.callPluginDelegateMethod(
            { platform: musicItem.platform },
            "getMediaSource",
            musicItem,
            quality,
        );
        return source?.url ? source : null;
    } catch {
        return null;
    }
}

/**
 * 取源 + 探测。
 *
 * 确认坏了就记进负缓存，下次不用再试这个源。
 */
async function trySource(
    musicItem: IMusic.IMusicItem,
    quality: IMusic.IQualityKey,
    deadline: number,
    probeTimeout: number,
): Promise<IFallbackResult | null> {
    const remaining = remainingBudget(deadline);
    if (remaining <= 0) {
        return null;
    }

    const key = sourceKey(musicItem.platform, musicItem.id, quality);
    if (isSourceKnownFailed(key)) {
        return null;
    }

    let source: IPlugin.IMediaSourceResult | null = null;
    for (let attempt = 0; attempt <= TRANSIENT_RETRY_LIMIT; attempt++) {
        const available = remainingBudget(deadline);
        if (available <= 0) {
            break;
        }
        source = await withHardTimeout(
            getSourceForQuality(musicItem, quality),
            clampTimeout(SOURCE_FETCH_TIMEOUT, available),
        );
        if (source || attempt === TRANSIENT_RETRY_LIMIT) {
            break;
        }
        // 取链超时或插件暂时报错：稍等重试一次；403/404 会在探测阶段直接淘汰。
        const wait = retryDelayMs(attempt);
        if (remainingBudget(deadline) <= wait) {
            break;
        }
        await delay(wait);
    }
    if (!source || remainingBudget(deadline) <= 0) {
        return null;
    }

    const result = await probeMediaSource(
        source,
        clampTimeout(probeTimeout, remainingBudget(deadline)),
    );
    if (result.verdict === "ok") {
        return {
            musicItem,
            quality,
            mediaSource: source,
            layer: "same-platform",
        };
    }
    if (result.verdict === "broken") {
        markSourceFailed(key, String(result.status ?? "broken"));
    }
    return null;
}

/**
 * 错峰发起，谁先成功用谁。
 *
 * 每个候选自己跑「取源 + 探测」；前一个候选在窗口期内没成，
 * 就把下一个也发出去（并行），而不是干等。
 */
async function raceCandidates(
    candidates: Array<{
        musicItem: IMusic.IMusicItem;
        quality: IMusic.IQualityKey;
    }>,
    deadline: number,
    probeTimeout: number,
): Promise<IFallbackResult | null> {
    const inflight: Array<Promise<IFallbackResult | null>> = [];
    let winner: IFallbackResult | null = null;

    for (const candidate of candidates) {
        if (remainingBudget(deadline) <= 0) {
            break;
        }
        const promise = trySource(
            candidate.musicItem,
            candidate.quality,
            deadline,
            probeTimeout,
        );
        inflight.push(promise);

        // 第一个立刻等；后面的只等一个窗口期，超时就并行发下一个
        const settled = await Promise.race([
            promise,
            delay(STAGGER_MS).then(() => undefined),
        ]);
        if (settled) {
            winner = settled;
            break;
        }
    }

    if (winner) {
        return winner;
    }

    // 前面的候选可能慢一点就成功了 —— 都等完（每个都有超时，不会无限等）
    const results = await Promise.all(inflight);
    return results.find((it) => !!it) ?? null;
}

/**
 * 层 1：同平台 —— 换音质 / 重新取一次源。
 *
 * 平台自己的低音质常常是通的（VIP 音质 403、标准音质 200 的情况很常见），
 * 这一层最便宜，1~2 个 RTT 就能出结果。
 */
async function trySamePlatform(
    musicItem: IMusic.IMusicItem,
    deadline: number,
    probeTimeout: number,
    currentQuality: IMusic.IQualityKey,
): Promise<IFallbackResult | null> {
    const ladder = buildQualityLadder(currentQuality);
    const candidates = ladder.map((quality) => ({ musicItem, quality }));
    const result = await raceCandidates(candidates, deadline, probeTimeout);
    if (result) {
        result.layer = "same-platform";
    }
    return result;
}

/**
 * 在用户自己的歌单库里找同一首歌的其它条目。
 *
 * 歌单里的 `musicList` 只存着「平台@id」的引用（省空间），
 * 歌名歌手得去歌曲表里取 —— 一次 `bulkGet` 全取回来，
 * 本地 IndexedDB 是微秒级，网页版是一次请求。
 *
 * 这一层几乎不要钱，却常常能救命：很多歌单里本来就存着
 * 同一首歌的另一个版本（不同平台、不同 ID）。
 */
async function findSameSongInLibrary(
    original: IMusic.IMusicItem,
    triedItemKeys?: string[],
): Promise<IMusic.IMusicItem[]> {
    const sheets = MusicSheet.frontend.getAllSheets() ?? [];
    const refs: { platform: string; id: string }[] = [];
    const seen = new Set<string>();
    for (const sheet of sheets) {
        for (const ref of sheet?.musicList ?? []) {
            if (!ref?.platform || !ref?.id) {
                continue;
            }
            const key = getMediaPrimaryKey(ref);
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            refs.push({ platform: ref.platform, id: ref.id });
        }
    }
    if (!refs.length) {
        return [];
    }

    let items: (IMusic.IMusicItem | undefined)[] = [];
    try {
        items = await songStore.music.getMany(refs);
    } catch {
        return [];
    }

    return pickSameSongItems(items, original, { triedItemKeys });
}

/**
 * 层 2：本地歌单里同一首歌的其它条目。
 *
 * 纯本地查询（微秒级），命中之后只要 1 次取源 + 1 次探测。
 * 很多歌单里本来就存着同一首歌的另一个版本。
 */
async function tryLocalSheet(
    musicItem: IMusic.IMusicItem,
    deadline: number,
    probeTimeout: number,
    options: IFallbackOptions,
): Promise<IFallbackResult | null> {
    const sameSongs = await withHardTimeout(
        findSameSongInLibrary(musicItem, options.triedItemKeys),
        remainingBudget(deadline),
    );
    if (!sameSongs) {
        return null;
    }
    if (!sameSongs.length) {
        return null;
    }

    const candidates = pickCandidates(sameSongs, {
        original: musicItem,
        triedItemKeys: options.triedItemKeys,
    });
    if (!candidates.length) {
        return null;
    }

    const result = await raceCandidates(
        buildCandidateAttempts(candidates, options.currentQuality ?? "standard", 8),
        deadline,
        probeTimeout,
    );
    if (result) {
        result.layer = "local-sheet";
    }
    return result;
}

/**
 * 层 3：跨平台搜索。
 *
 * 最慢（2~5 个 RTT），但最可能成功 —— 别的平台上多半有同一首歌。
 */
async function tryCrossPlatform(
    musicItem: IMusic.IMusicItem,
    deadline: number,
    probeTimeout: number,
    options: IFallbackOptions,
): Promise<IFallbackResult | null> {
    const searched = await withHardTimeout(
        searchAlternativeItems(musicItem),
        remainingBudget(deadline),
    );
    if (!searched) {
        return null;
    }
    const { items } = searched;
    if (!items.length) {
        return null;
    }

    const candidates = pickCandidates(items, {
        original: musicItem,
        triedItemKeys: options.triedItemKeys,
    });
    if (!candidates.length) {
        /**
         * 2026-12-19：自动候选被同曲校验挡光时，请用户决定。
         *
         * 跨平台搜索很可能搜到**不是同一首**的歌（同名歌、翻唱、改编）。
         * 自动换会把原曲的歌名/歌手整体替换掉且不可逆，所以这里不自动换，
         * 而是把「像但不确定」的候选交给用户挑。
         *
         * 用户不选就返回 null —— 宁可播不出来，也不能悄悄换成另一首歌。
         *
         * 只有 `allowUserDecision` 的调用方（播放器源救援）才会弹窗；
         * 其它调用方直接返回 null，保持既有行为。
         */
        if (!options.allowUserDecision) {
            return null;
        }
        /**
         * 用户已经对这首歌说过「不替换」—— 两轮重试不再弹第二次。
         * 切歌时播放器会清空这个记录。
         */
        if (hasDeclinedSourceDecision(musicItem)) {
            return null;
        }
        const decidable = collectDecidableCandidates(musicItem, items);
        if (!decidable.length) {
            return null;
        }
        const decision = await requestSourceDecision(musicItem, decidable);
        if (!decision.selected) {
            return null;
        }
        /**
         * 用户已经亲自确认过了 —— 这里不再走同曲校验。
         *
         * `pickCandidates` 只放行 `accept`，而用户选的可能正是 `confirm` 档
         * （「像但不确定」）。用户的选择就是最终裁决，
         * 但试听片段 / 已试过的条目仍要排除，所以只过一遍基础过滤。
         */
        const chosen = filterDecidedCandidate(decision.selected, {
            original: musicItem,
            triedItemKeys: options.triedItemKeys,
        });
        if (!chosen) {
            return null;
        }
        /**
         * **必须重算 deadline**（本轮修复）。
         *
         * 用户决策可能等几分钟（DECISION_TIMEOUT = 5 分钟），
         * 而传入的 deadline 是按自动救援的预算算的，早就过期了。
         * 沿用旧值会让 `raceCandidates` 在第一行就退出 ——
         * 用户选了也播不出来。
         */
        const { budget: freshBudget } = getBudgets();
        const userDeadline = Date.now() + Math.min(freshBudget, 20000);
        const userResult = await raceCandidates(
            buildCandidateAttempts(
                [chosen],
                options.currentQuality ?? "standard",
                8,
            ),
            userDeadline,
            probeTimeout,
        );
        if (userResult) {
            userResult.layer = "cross-platform";
        }
        return userResult;
    }

    const result = await raceCandidates(
        buildCandidateAttempts(candidates, options.currentQuality ?? "standard", 8),
        deadline,
        probeTimeout,
    );
    if (result) {
        result.layer = "cross-platform";
    }
    return result;
}

/**
 * 供 CDP 真机验收注入可控结果：注入后 findPlayableSource 直接返回这些条目，
 * 不再走插件/网络（隔离实例里没有可用插件，无法产生真实换源）。
 * 只改内存，不写盘。
 */
let seededFallbackResult: IFallbackResult | null = null;

export function seedFallbackResult(result: IFallbackResult | null): void {
    seededFallbackResult = result
        ? {
            musicItem: result.musicItem,
            quality: result.quality,
            mediaSource: result.mediaSource,
            layer: result.layer,
        }
        : null;
}

/**
 * 找一个能播的源。
 *
 * @param musicItem 现在播不出来的歌
 * @returns 找到就返回能播的源；都试过了还不行就返回 null
 */
async function runFallback(
    musicItem: IMusic.IMusicItem,
    options: IFallbackOptions,
): Promise<IFallbackResult | null> {
    if (!musicItem?.platform) {
        return null;
    }

    const { budget, probe } = getBudgets();
    const deadline = Date.now() + (options.budgetMs ?? budget);
    const currentQuality = options.currentQuality ?? "standard";

    // 各层独立限额，避免慢插件耗尽总预算后，最有价值的跨平台搜索根本没机会执行。
    const samePlatformDeadline = Math.min(deadline, Date.now() + 8000);
    const localSheetDeadline = Math.min(deadline, Date.now() + 5000);

    // 层 1：同平台
    const samePlatform = await trySamePlatform(
        musicItem,
        samePlatformDeadline,
        probe,
        currentQuality,
    );
    if (samePlatform) {
        return samePlatform;
    }
    if (remainingBudget(deadline) <= 0) {
        return null;
    }

    // 层 2：本地歌单里的同名条目
    const localSheet = await tryLocalSheet(
        musicItem,
        localSheetDeadline,
        probe,
        options,
    );
    if (localSheet) {
        return localSheet;
    }
    if (remainingBudget(deadline) <= 0) {
        return null;
    }

    // 层 3：跨平台
    const crossPlatform = await tryCrossPlatform(
        musicItem,
        deadline,
        probe,
        options,
    );
    if (crossPlatform) {
        return crossPlatform;
    }

    return null;
}

/**
 * 救援总入口的最终看门狗。
 *
 * 各网络步骤已有独立超时，但插件、数据库或 IPC 仍可能在 race 之外挂住。
 * 这里保证调用方一定会在预算加少量宽限后拿到结果，永远不把播放队列卡死。
 */
export async function findPlayableSource(
    musicItem: IMusic.IMusicItem,
    options: IFallbackOptions = {},
): Promise<IFallbackResult | null> {
    if (!musicItem?.platform) {
        return null;
    }
    // 真机验收注入：直接采用可控结果，不走插件/网络
    if (seededFallbackResult) {
        return { ...seededFallbackResult };
    }
    const { budget } = getBudgets();
    const budgetMs = options.budgetMs ?? budget;
    /**
     * 2026-12-19 修复：开启人工决策后，外层硬超时必须把等待用户的时间算进去。
     *
     * 原先固定 `budgetMs + 500`（桌面版约 20.5 秒），
     * 而弹窗最长要等 5 分钟 —— 用户在 20 秒后作出选择时，
     * 整个 runFallback 已被 Promise.race 判成超时返回 null，
     * 用户的选择根本没机会被处理。
     */
    const timeoutMs = options.allowUserDecision
        ? budgetMs + DECISION_TIMEOUT + 500
        : budgetMs + 500;
    return withHardTimeout(runFallback(musicItem, options), timeoutMs);
}

/**
 * 换到另一个源之后，队列里的条目要不要一起换。
 *
 * 跨平台换源时必须换 —— 否则队列里留着一个播不了的条目，
 * 用户点「下一首」还会撞上它。同平台换音质不用换（条目没变）。
 */
export function shouldReplaceQueueItem(
    oldItem: IMusic.IMusicItem | null | undefined,
    newItem: IMusic.IMusicItem | null | undefined,
): boolean {
    if (!oldItem || !newItem) {
        return false;
    }
    return !isSameMedia(oldItem, newItem);
}

/** 当前条目的标识（给「试过的条目」用） */
export function currentItemKey(musicItem?: IMusic.IMusicItem | null): string {
    return musicItem ? getMediaPrimaryKey(musicItem) : "";
}

/** 当前条目的标识（纯逻辑版本，与 mediaKey 语义一致） */
export { mediaKey };
