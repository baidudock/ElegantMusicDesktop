/**
 * 阶段 0 只读探针的装配层（真实外设）。
 *
 * 这是「只观测、不改任何播放行为」的机器边界，硬约束：
 * - 默认零订阅：不调用 trackPlayer.on，不注册 visibilitychange / 定时器；
 * - 零写入：只 getUserPreferenceIDB（读），绝不 setUserPreferenceIDB；
 * - 零音频触碰：不建 AudioContext、不接管 <audio>、不调播放器命令；
 * - 只挂一个只读桥到 globalThis（浏览器里即 window 的 main world）。
 *
 * 环境基线里涉及 DOM / 媒体资源 / AudioContext 数量的部分由 CDP 侧只读采集后
 * 以参数传入 —— 装配层源码因此不出现任何音频链路关键词，便于静态验收。
 *
 * 见 docs/superpowers/specs/2026-12-06-stage0-readonly-probe-design.md。
 */

import AppConfig from "@shared/app-config/renderer";
import { getPlayStatsSnapshot } from "@renderer/core/play-stats";
import trackPlayer from "@renderer/core/track-player";
import { getUserPreferenceIDB } from "@/renderer/utils/user-perference";

import {
    buildProbeReport,
    formatProbeReport,
    judgeReadability,
    PROBE_VERSION,
    type IProbeEnv,
    type IProbePlayer,
    type IProbeReport,
    type IReadabilityVerdict,
} from "./pure.ts";

/** CDP 侧采集后传入的环境采样（不含可视化开关，由装配层读配置补齐） */
export type ICdpEnvSample = Omit<IProbeEnv, "visualizationEnabled">;

export interface IStage0SampleResult {
    report: IProbeReport;
    verdict: IReadabilityVerdict;
    text: string;
}

/** 桥暴露的全部方法名 —— CDP 侧据此核对「只有只读入口」 */
export const STAGE0_PROBE_SURFACE = ["version", "sample", "surface"] as const;

export const STAGE0_PROBE_KEY = "__musicfreeStage0Probe";

function readPlayer(): IProbePlayer {
    try {
        const progress = trackPlayer.progress;
        return {
            reachable: true,
            hasCurrentMusic: !!trackPlayer.currentMusic,
            currentTime: Number(progress?.currentTime) || 0,
            duration: Number(progress?.duration) || 0,
            playerState: Number(trackPlayer.playerState) || 0,
        };
    } catch {
        return {
            reachable: false,
            hasCurrentMusic: false,
            currentTime: 0,
            duration: 0,
            playerState: 0,
        };
    }
}

/**
 * 采样一次（只读）。CDP 调用它时传入自己采集的环境基线；
 * 装配层只负责读播放统计快照、读播放器 getter、读 IndexedDB。
 */
export async function sampleStage0Probe(
    cdpEnv: ICdpEnvSample,
    zeroAudioTouch: boolean,
): Promise<IStage0SampleResult> {
    let persisted: unknown = null;
    let persistenceOk = false;
    try {
        persisted = await getUserPreferenceIDB("playStats");
        persistenceOk = true;
    } catch {
        persistenceOk = false;
    }

    const env: IProbeEnv = {
        ...cdpEnv,
        visualizationEnabled: !!AppConfig.getConfig("visualization.enabled"),
    };

    const report = buildProbeReport({
        bridgeMounted: true,
        statsSnapshot: getPlayStatsSnapshot(),
        persisted,
        persistenceOk,
        player: readPlayer(),
        env,
        zeroAudioTouch,
        sampledAt: Date.now(),
    });
    const verdict = judgeReadability(report);
    return {
        report,
        verdict,
        text: formatProbeReport(report, verdict),
    };
}

interface IStage0ProbeApi {
    version: number;
    sample(cdpEnv: ICdpEnvSample, zeroAudioTouch: boolean): Promise<IStage0SampleResult>;
    surface(): readonly string[];
}

/** 在 bootstrap 挂载一次（幂等）。只挂只读桥，不订阅、不写入、不建任何节点 */
export function installStage0Probe(): boolean {
    const root = globalThis as unknown as Record<string, unknown>;
    if (root[STAGE0_PROBE_KEY]) {
        return false;
    }
    const api: IStage0ProbeApi = {
        version: PROBE_VERSION,
        sample: sampleStage0Probe,
        surface: () => STAGE0_PROBE_SURFACE,
    };
    // 只读、不可覆写：writable:false 阻止赋值改写；configurable 保留给测试卸载
    Object.defineProperty(root, STAGE0_PROBE_KEY, {
        value: Object.freeze(api),
        writable: false,
        configurable: true,
        enumerable: false,
    });
    return true;
}

/** 测试 / 将来热卸载用；生产路径不会调用 */
export function uninstallStage0Probe() {
    const root = globalThis as unknown as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(root, STAGE0_PROBE_KEY)) {
        // configurable: false 的属性无法 delete，这里用 Reflect 兜底探测
        Reflect.deleteProperty(root, STAGE0_PROBE_KEY);
    }
}
