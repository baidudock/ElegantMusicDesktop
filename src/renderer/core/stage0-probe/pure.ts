/**
 * 阶段 0 只读探针的纯逻辑（零依赖，可被 node:test 直接加载）。
 *
 * 只做「原始只读采样 → 结构化报告 → 可读性判定」，不碰播放器 / DOM /
 * 时间源 / 持久化；所有外部值都由装配层以参数注入，时间也不在这里取。
 *
 * 口径见 docs/superpowers/specs/2026-12-06-stage0-readonly-probe-design.md。
 *
 * 「零依赖」是硬约束：连相对 import 都不用，保证 verify:conventions 与
 * node:test 能直接加载，也让探针逻辑本身不参与任何应用状态。
 */

/** 报告结构版本 */
export const PROBE_VERSION = 1;

/** 判定「播放统计真能读」的最小检查项（顺序即报告输出顺序） */
export const READABILITY_CHECKS = [
    "bridgeMounted",
    "statsSnapshotValid",
    "playerReadonlyReachable",
    "persistenceChannelOk",
    "zeroAudioTouch",
] as const;

export type ReadabilityCheck = (typeof READABILITY_CHECKS)[number];

/** 播放器只读 getter 的采样（全部来自公开 getter，不调用任何命令） */
export interface IProbePlayer {
    reachable: boolean;
    hasCurrentMusic: boolean;
    currentTime: number;
    duration: number;
    playerState: number;
}

/** 环境基线（隔离方案 §六 阶段 0 要求的观测项） */
export interface IProbeEnv {
    /** 只记 origin，绝不记完整音源 URL（隐私） */
    sourceOrigin: string;
    hasAudioElement: boolean;
    crossOrigin: string | null;
    captureStreamSupported: boolean;
    visualizationEnabled: boolean;
    /** CDP WebAudio domain 统计；null 表示该环境不可用 */
    audioContextCount: number | null;
    /** 媒体资源加载时序（ms，相对 navigationStart），切歌时序的近似 */
    mediaResourceTimeline: number[];
}

/** 装配层交给 pure 层的原始只读采样 */
export interface IProbeRaw {
    bridgeMounted: boolean;
    /** getPlayStatsSnapshot() 的原始返回（unknown，容错解析） */
    statsSnapshot: unknown;
    /** IndexedDB 读回的原始值 */
    persisted: unknown;
    /** IndexedDB 通道是否正常（open + get 未抛错） */
    persistenceOk: boolean;
    player: IProbePlayer;
    env: IProbeEnv;
    /** 静态 + 运行时「零音频触碰」断言结果 */
    zeroAudioTouch: boolean;
    /** 采样时刻（由装配层注入，避免 pure 依赖 Date） */
    sampledAt: number;
}

export interface IStatsSummary {
    valid: boolean;
    version: number;
    trackCount: number;
    dayCount: number;
    updatedAt: number;
    totalSeconds: number;
}

export interface IProbeCheck {
    key: ReadabilityCheck;
    ok: boolean;
    detail: string;
}

export interface IProbeReport {
    version: number;
    sampledAt: number;
    stats: IStatsSummary;
    player: IProbePlayer;
    env: IProbeEnv;
    /** IndexedDB 里是否已有真实结算数据（只读观测，不参与必过判定） */
    hasPersistedHistory: boolean;
    checks: IProbeCheck[];
}

export interface IReadabilityVerdict {
    readable: boolean;
    passed: ReadabilityCheck[];
    failed: ReadabilityCheck[];
    /** 有历史播放数据时为 true：真机曾真实播放并结算过 */
    observedRealPlayback: boolean;
    /** 诚实标注的未覆盖项 */
    caveats: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function finiteOrZero(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function countKeys(value: unknown): number {
    return isObject(value) ? Object.keys(value).length : 0;
}

/**
 * 把播放统计快照整理成摘要；坏数据 / null / 老版本一律容错，不让探针拖垮采样。
 * 不修改输入，不 import 播放统计模块（避免把应用状态带进探针）。
 */
export function summarizeStats(raw: unknown): IStatsSummary {
    if (!isObject(raw)) {
        return {
            valid: false,
            version: 0,
            trackCount: 0,
            dayCount: 0,
            updatedAt: 0,
            totalSeconds: 0,
        };
    }
    const tracks = raw.tracks;
    const days = raw.days;
    const valid =
        finiteOrZero(raw.version) === PROBE_VERSION &&
        isObject(tracks) &&
        isObject(days);
    let totalSeconds = 0;
    if (isObject(days)) {
        for (const value of Object.values(days)) {
            if (isObject(value)) {
                totalSeconds += finiteOrZero(value.totalSeconds);
            }
        }
    }
    return {
        valid,
        version: finiteOrZero(raw.version),
        trackCount: countKeys(tracks),
        dayCount: countKeys(days),
        updatedAt: finiteOrZero(raw.updatedAt),
        totalSeconds: Math.round(totalSeconds * 100) / 100,
    };
}

/** 把原始采样整理成结构化报告（含逐项 check，不含结论） */
export function buildProbeReport(raw: IProbeRaw): IProbeReport {
    const stats = summarizeStats(raw.statsSnapshot);
    const persistedStats = summarizeStats(raw.persisted);
    const hasPersistedHistory =
        raw.persisted !== null &&
        raw.persisted !== undefined &&
        (persistedStats.valid || countKeys(raw.persisted) > 0);

    const checks: IProbeCheck[] = [
        {
            key: "bridgeMounted",
            ok: raw.bridgeMounted === true,
            detail: raw.bridgeMounted
                ? "只读诊断桥已挂在真机 window 上，说明 bootstrap 已执行"
                : "桥未挂载：bundle 可能不是本轮产物，或 bootstrap 未执行",
        },
        {
            key: "statsSnapshotValid",
            ok: stats.valid,
            detail: stats.valid
                ? `播放统计运行时快照合法（v${stats.version}，${stats.trackCount} 曲目 / ${stats.dayCount} 天）`
                : `播放统计快照非法或缺失（version=${stats.version}）`,
        },
        {
            // duration 允许 Infinity：真机启动未加载音源元数据时播放器就是 Infinity，
            // 这是「时长未知」而非 getter 不可达；只拒绝 NaN。
            key: "playerReadonlyReachable",
            ok:
                raw.player.reachable === true &&
                Number.isFinite(raw.player.currentTime) &&
                !Number.isNaN(raw.player.duration),
            detail: raw.player.reachable
                ? `播放器只读 getter 可达（currentTime=${raw.player.currentTime}, duration=${raw.player.duration}${Number.isFinite(raw.player.duration) ? "" : "，时长未知"}）`
                : "播放器只读 getter 不可达",
        },
        {
            key: "persistenceChannelOk",
            ok: raw.persistenceOk === true,
            detail: raw.persistenceOk
                ? "IndexedDB userPerferenceDB / playStats 通道可读"
                : "IndexedDB 通道异常（open 或 get 抛错）",
        },
        {
            key: "zeroAudioTouch",
            ok: raw.zeroAudioTouch === true,
            detail: raw.zeroAudioTouch
                ? "探针零音频触碰：未建 AudioContext / 未订阅 / 未写盘 / 未调播放器命令"
                : "零音频触碰断言未通过",
        },
    ];

    return {
        version: PROBE_VERSION,
        sampledAt: raw.sampledAt,
        stats,
        player: raw.player,
        env: raw.env,
        hasPersistedHistory,
        checks,
    };
}

/** 依据逐项 check 给出「播放统计真能读」的机器判定 */
export function judgeReadability(report: IProbeReport): IReadabilityVerdict {
    const passed: ReadabilityCheck[] = [];
    const failed: ReadabilityCheck[] = [];
    for (const check of report.checks) {
        (check.ok ? passed : failed).push(check.key);
    }
    const caveats: string[] = [];
    if (!report.hasPersistedHistory) {
        caveats.push(
            "IndexedDB 暂无历史播放数据：真机未产生过切歌结算，无法观测「数值随真实播放增长」，需在有音源的真机人工复跑",
        );
    }
    if (report.env.audioContextCount === null) {
        caveats.push("当前环境未能统计 AudioContext 数量，该项基线记为不可用");
    }
    if (report.env.mediaResourceTimeline.length === 0) {
        caveats.push("未捕获到媒体资源加载时序，切歌时序基线暂缺（近似指标）");
    }
    if (!Number.isFinite(report.player.duration)) {
        caveats.push(
            "播放器 duration 非有限数（真机启动未加载音源元数据时的正常状态）；读数链路不受影响，但 AB 循环等区间逻辑仍需加载音源后人工复验",
        );
    }
    return {
        readable: failed.length === 0,
        passed,
        failed,
        observedRealPlayback: report.hasPersistedHistory,
        caveats,
    };
}

/** 文本化报告，供 CDP 脚本直接打印（纯函数，不写文件） */
export function formatProbeReport(
    report: IProbeReport,
    verdict: IReadabilityVerdict,
): string {
    const lines: string[] = [];
    lines.push(`阶段 0 只读探针报告（v${report.version}）`);
    lines.push(`  采样时刻           : ${report.sampledAt}`);
    lines.push(
        `  统计快照           : valid=${report.stats.valid} v${report.stats.version} ` +
            `tracks=${report.stats.trackCount} days=${report.stats.dayCount} ` +
            `updatedAt=${report.stats.updatedAt} totalSeconds=${report.stats.totalSeconds}`,
    );
    lines.push(
        `  播放器只读值       : reachable=${report.player.reachable} ` +
            `hasMusic=${report.player.hasCurrentMusic} ` +
            `t=${report.player.currentTime}/${report.player.duration} state=${report.player.playerState}`,
    );
    lines.push(
        `  音源 / 可视化      : origin=${report.env.sourceOrigin || "(none)"} ` +
            `visualization=${report.env.visualizationEnabled} ` +
            `captureStream=${report.env.captureStreamSupported} ` +
            `audioContexts=${report.env.audioContextCount ?? "n/a"}`,
    );
    lines.push(
        `  <audio> 元素       : present=${report.env.hasAudioElement} ` +
            `crossOrigin=${report.env.crossOrigin ?? "(unset)"}`,
    );
    lines.push(`  历史播放数据       : ${report.hasPersistedHistory ? "有" : "无"}`);
    lines.push("  判定项：");
    for (const check of report.checks) {
        lines.push(`    ${check.ok ? "✓" : "✗"} ${check.key} — ${check.detail}`);
    }
    lines.push(
        `  结论               : ${verdict.readable ? "播放统计真能读 ✓" : "读数链路未完全打通 ✗"}`,
    );
    if (verdict.caveats.length) {
        lines.push("  未覆盖 / 提示：");
        for (const caveat of verdict.caveats) {
            lines.push(`    · ${caveat}`);
        }
    }
    return lines.join("\n");
}
