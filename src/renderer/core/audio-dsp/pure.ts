/**
 * 均衡器 / crossfade 隔离骨架（阶段 1）的纯逻辑。
 *
 * 零依赖：不 import 别名 / electron / react / 浏览器全局，连相对 import 都不用，
 * 以便 node:test 直接加载并让 verify:conventions 做静态检查。
 *
 * 本阶段只做「只读事实 → 准入决策 → 增益复算」，**不产生任何运行时副作用**：
 * 不创建音频节点、不订阅事件、不写持久化、不调用播放器命令。
 * 所有外部事实都由装配层以参数注入，时间源也不在这里取。
 *
 * 口径见同目录 README.md 与
 * docs/superpowers/specs/2026-12-06-audio-dsp-isolation-plan.md §五。
 */

/** 骨架结构版本；阶段 2/3 接线时如需变更决策口径应递增 */
export const DSP_VERSION = 1;

/** 特性开关的兜底值：配置缺失 / 类型异常时一律按关闭处理 */
export const DSP_DEFAULT_ENABLED = false;

/** 隔离方案 §五 的七条硬规则，作为可断言的常量契约留存 */
export const DSP_GUARDRAILS = [
    "独立目录，不碰 audio-controller 私有字段",
    "特性开关默认关闭，关闭时立即返回",
    "能力探测四条全真才允许",
    "接管登记单一所有权，后来者降级直通",
    "跨域音源一律直通，绝不设置 crossOrigin",
    "音量只复算不改写主元素",
    "均衡器启用期间与可视化互斥",
] as const;

/** 音源分类。unknown 表示无法判定，一律按最坏情况直通 */
export type DspSourceClass = "local" | "same-origin" | "cross-origin" | "unknown";

export type DspDecisionKind = "allow" | "passthrough";

/** 只读能力探测的输入。全部是布尔位 / 枚举，不含音源 URL 与凭据 */
export interface ICapabilityInput {
    sourceClass: DspSourceClass;
    featureEnabled: boolean;
    /** 可视化窗口是否活跃（规则 7 / C1 互斥） */
    visualizationActive: boolean;
    /** Web Audio 是否可用（只读探测，不代表已创建节点） */
    audioContextAvailable: boolean;
    /** 主元素是否已被其它模块接管（规则 4 / C4） */
    elementOwned: boolean;
    /** 是否桌面主窗口（D4：仅桌面） */
    desktopOnly: boolean;
}

export interface IDspDecision {
    decision: DspDecisionKind;
    /** 稳定短码，供 dev 日志与单测使用；不含音源 URL */
    reason: string;
}

/** 交叉淡化时两路元素的增益。只复算，绝不写回主元素 */
export interface IGainEnvelope {
    primary: number;
    secondary: number;
}

function normalizeOrigin(raw: string): string {
    if (typeof raw !== "string") {
        return "";
    }
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "" || trimmed === "null" || trimmed === "about:blank") {
        return "";
    }
    return trimmed.replace(/\/+$/, "");
}

/**
 * 把 origin 事实归类。只做字符串比较，不解析 URL、不访问全局。
 * - isLocalFile 优先判为 local（调用方从公开元数据注入，不读元素属性）；
 * - 任一 origin 缺失 / 不透明 → unknown（最坏情况，直通）；
 * - 与页面 origin 一致 → same-origin；否则 cross-origin。
 *
 * 注意：跨域结论只用于「是否降级」，绝不会触发给元素设置跨域属性。
 */
export function classifySource(
    rawOrigin: string,
    pageOrigin: string,
    isLocalFile: boolean,
): DspSourceClass {
    if (isLocalFile === true) {
        return "local";
    }
    const source = normalizeOrigin(rawOrigin);
    const page = normalizeOrigin(pageOrigin);
    if (source === "" || page === "") {
        return "unknown";
    }
    return source === page ? "same-origin" : "cross-origin";
}

/** 钳制增益到 [0, 1]；非有限数、负数、空值一律归 0 */
export function clampGain(raw: unknown): number {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n) || n <= 0) {
        return 0;
    }
    return Math.min(1, n);
}

/**
 * 准入决策：规则 3 + D4 + D5 的合成。
 * 任一条件不满足就返回 passthrough 并给出稳定短码，顺序即优先级。
 * 阶段 1 用保守输入调用它，因此恒为 passthrough —— 这是有意的占位语义。
 */
export function canEnableDsp(input: ICapabilityInput): IDspDecision {
    if (input.featureEnabled !== true) {
        return { decision: "passthrough", reason: "feature-disabled" };
    }
    if (input.desktopOnly !== true) {
        return { decision: "passthrough", reason: "non-desktop" };
    }
    if (input.sourceClass === "unknown") {
        return { decision: "passthrough", reason: "source-unknown" };
    }
    // 规则 5 / C2：跨域音源经 Web Audio 图会被静音，一律直通
    if (input.sourceClass === "cross-origin") {
        return { decision: "passthrough", reason: "cross-origin" };
    }
    if (input.visualizationActive !== false) {
        return { decision: "passthrough", reason: "visualization-active" };
    }
    if (input.audioContextAvailable !== true) {
        return { decision: "passthrough", reason: "audio-context-unavailable" };
    }
    if (input.elementOwned !== false) {
        return { decision: "passthrough", reason: "element-owned" };
    }
    return { decision: "allow", reason: "allowed" };
}

/**
 * crossfade 增益包络（阶段 2 才会使用，阶段 1 只保留契约）。
 * 公式复制 F1 的「全局音量 × 本地增益」，**只复算不改写**：
 * 返回值交给调用方用于第二元素，主元素音量始终由 audio-controller 独占。
 *
 * progress 为交叉点内已过秒数，fadeSeconds 为总时长；
 * fadeSeconds 非法时视作已完成，避免除零 / NaN。
 */
export function decideGainEnvelope(
    userVolume: number,
    localGain: number,
    progress: number,
    fadeSeconds: number,
): IGainEnvelope {
    const base = clampGain(userVolume) * clampGain(localGain);
    const p = Number(progress);
    const f = Number(fadeSeconds);
    const t =
        Number.isFinite(p) && Number.isFinite(f) && f > 0
            ? clampGain(p / f)
            : 1;
    return {
        primary: Math.round(base * (1 - t) * 1000) / 1000,
        secondary: Math.round(base * t * 1000) / 1000,
    };
}

/** dev 日志文本；prod 只记降级计数，不记音源信息 */
export function formatDspDecision(decision: IDspDecision): string {
    return `[audio-dsp] v${DSP_VERSION} ${decision.decision} (${decision.reason})`;
}
