/**
 * 均衡器 / crossfade 隔离骨架的装配层（阶段 1）。
 *
 * 硬约束（同目录 README.md §零）：**默认关闭，零行为改动**。
 * - 关闭态：读到开关为 false 就立即返回，不订阅事件、不创建节点、
 *   不写盘、不调用任何播放器命令；代码路径与加这个模块之前逐字一致。
 * - 开启态（阶段 1 占位）：也只做一次纯函数决策并返回，
 *   **不执行任何 DSP 行为** —— 开关打开不等于功能启用。
 *
 * 不 import 音频控制器、播放器、可视化模块（规则 1）；
 * 不挂全局桥、不注册定时器、不写持久化。
 * 阶段 2/3 的接线必须另起独立提交，见 README.md §一 D3 红线。
 */
import { isAudioDspEnabled } from "./config.ts";
import { CONSERVATIVE_PROBE_ENV, createCapabilityProbe } from "./capability.ts";
import { canEnableDsp, type IDspDecision } from "./pure.ts";

/** 顶层只创建一个纯函数闭包，不持有任何外设引用 */
const stage1Probe = createCapabilityProbe(CONSERVATIVE_PROBE_ENV);

export function setupAudioDsp(): IDspDecision {
    if (!isAudioDspEnabled()) {
        return { decision: "passthrough", reason: "feature-disabled" };
    }
    // 阶段 1 到此为止：只读决策，绝不往下接任何音频节点。
    return canEnableDsp(stage1Probe());
}
