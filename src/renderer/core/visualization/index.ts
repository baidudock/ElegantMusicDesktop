import trackPlayer from "@renderer/core/track-player";
import messageBus from "@shared/message-bus/renderer/main";
import { audioAnalyzer } from "./analyzer.ts";
import { observeThemeChanges } from "./theme-colors.ts";

let started = false;

/**
 * 启动可视化服务（主窗口侧）。
 *
 * 负责把音频元素和分析器绑在一起：
 * - 元素开始出声（playing）时采集——此刻元素上才有资源；
 * - 元素换源（loadstart）时解绑——旧的 capture track 会随旧源结束，
 *   不重新绑定会残留上一首的频谱。
 *
 * **不跟播放器事件走**：`PlayerEvents.MusicChanged` 是在 `setCurrentMusic()`
 * 里发的，早于 `setTrack()` 给元素赋新 src，那一刻元素上还没有资源，
 * capture 不到东西。
 */
export function startVisualizationService(): void {
    if (started) {
        return;
    }
    started = true;

    const element = trackPlayer.mediaElement;
    if (!element) {
        return;
    }

    let needsAttach = false;
    /**
     * 懒启动门槛（2026-12-17）：只有可视化窗口真的来拉过帧才允许 attach。
     *
     * 分析链路（AudioContext + AnalyserNode + captureStream 轨道）此前在
     * 「playing」时无条件建立，12-07 真机实测 AudioContext 恒为 1 ——
     * 用户从未开过可视化窗口，常驻开销也已经发生。
     * 改为 pull 驱动：可视化窗口每帧发请求，首次请求即标志「用户真的在看」；
     * 从未开过窗口 → 永不 attach → AudioContext 永不创建（目标达成）。
     *
     * attach 的时机语义保持不变：仍以「元素开始出声」为抓流时机
     * （captureStream 此刻才有音频轨道），只是多了一道「有人在看」的门槛。
     * attach 失败（如元素还没 src）会进 unsupported，后续 playing 事件
     * 会经 `!audioAnalyzer.isAvailable` 分支自动重试，闭环不变。
     */
    let hasFrameRequests = false;

    element.addEventListener("loadstart", () => {
        // 换源：旧流随旧源结束，先解绑避免残留上一首的数据
        audioAnalyzer.detach();
        needsAttach = true;
    });

    element.addEventListener("playing", () => {
        if (
            hasFrameRequests &&
            (needsAttach || !audioAnalyzer.isAvailable)
        ) {
            audioAnalyzer.attach(element);
            needsAttach = false;
        }
    });

    // 应答可视化窗口的取帧请求（pull 模型）
    //
    // renderer 的 webpack target 是 web，不能 import electron，所以主世界
    // 把取帧回调注册进 preload（contextBridge 传函数），由 preload 在收到
    // 请求时调用。IPC 回调不受窗口隐藏时的 rAF 节流影响——这正是
    // 「可见窗口拉、隐藏窗口应」成立的前提。
    messageBus.setFrameProvider((from) => {
        if (!hasFrameRequests) {
            hasFrameRequests = true;
            // 「正在播放中才打开可视化窗口」场景：窗口打开后不会再有
            // playing 事件，首次请求时元素已在出声就必须立刻抓流，
            // 否则频谱要等到下次切歌才有数据（旧逻辑的
            // 「服务启动时可能已经在播了」分支的等价物）。
            if (element.src && !element.paused) {
                audioAnalyzer.attach(element);
                needsAttach = false;
            }
        }
        const frame = audioAnalyzer.readFrame();
        messageBus.pushVisualizationFrame(frame, from);
    });

    // 主题色同步：主题包切换时变化，重读并同步给可视化窗口
    observeThemeChanges((colors) => {
        messageBus.syncAppState({ themeColors: colors });
    });
}

export { audioAnalyzer };
