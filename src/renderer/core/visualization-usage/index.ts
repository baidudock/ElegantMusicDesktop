/**
 * 可视化使用强度统计的装配层（真实外设）。
 *
 * 目的：回答 G4 —— **「用户是否常用可视化」**。
 * 这是阶段 3 均衡器开工准入的唯一卡点（C1 互斥的代价取决于使用强度）。
 *
 * 数据来源：**主进程**的窗口生命周期。
 * 主进程是窗口创建 / 关闭的权威来源，它在事件发生的当口下发 command，
 * 本模块只负责接、算、存。不用配置项推断 —— 配置会被回写、有延迟、还会被手改。
 *
 * 隐私口径：只记「什么时候开的、开了多久」，不记窗口位置 / 尺寸 / 效果名 /
 * 频谱数据，也不记任何歌名。统计结果只有会话数、累计时长、活跃天数。
 *
 * 不碰音频链路：不引用 audio / AudioContext / captureStream / crossOrigin，
 * 不订阅播放器事件，不读播放状态 —— 可视化开没开与在播什么无关。
 */

import Store from "@/common/store";
import messageBus from "@shared/message-bus/renderer/main";
import {
    getUserPreferenceIDB,
    setUserPreferenceIDB,
} from "@renderer/utils/user-perference";

import {
    emptyVisualizationUsage,
    summarizeUsage,
    type IVisualizationUsageData,
    type IVisualizationUsageSummary,
} from "./pure.ts";
import {
    createVisualizationUsageRuntime,
    type IVisualizationUsageRuntime,
} from "./runtime.ts";

const usageStore = new Store<IVisualizationUsageData>(emptyVisualizationUsage());

/** 供设置页 / 探针订阅：聚合后的统计数据 */
export function useVisualizationUsage(): IVisualizationUsageData {
    return usageStore.useValue();
}

/** 供诊断读取当前快照 */
export function getVisualizationUsageSnapshot(): IVisualizationUsageData {
    return usageStore.getValue();
}

/** 供诊断读取强度分档（G4 的判据口径） */
export function getVisualizationUsageSummary(): IVisualizationUsageSummary {
    return summarizeUsage(usageStore.getValue(), Date.now());
}

let runtime: IVisualizationUsageRuntime | null = null;

/** 在 bootstrap 挂载一次（幂等） */
export function setupVisualizationUsage(): IVisualizationUsageRuntime {
    if (runtime) {
        return runtime;
    }

    runtime = createVisualizationUsageRuntime({
        onOpened(cb) {
            const handler = (startedAt: number) => cb(startedAt);
            messageBus.onCommand("VisualizationWindowOpened", handler);
            return () =>
                messageBus.offCommand("VisualizationWindowOpened", handler);
        },
        onClosed(cb) {
            const handler = (endedAt: number) => cb(endedAt);
            messageBus.onCommand("VisualizationWindowClosed", handler);
            return () =>
                messageBus.offCommand("VisualizationWindowClosed", handler);
        },
        load: () => getUserPreferenceIDB("visualizationUsage"),
        persist(data) {
            // fire-and-forget：关闭事件与退出结算都会调，失败由底层静默处理
            void setUserPreferenceIDB("visualizationUsage", data);
        },
        now: () => Date.now(),
        onChange(data) {
            usageStore.setValue(data);
        },
    });

    void runtime.start();
    return runtime;
}

/** 完整卸载（测试 / 将来热卸载用） */
export function teardownVisualizationUsage() {
    runtime?.stop();
    runtime = null;
}
