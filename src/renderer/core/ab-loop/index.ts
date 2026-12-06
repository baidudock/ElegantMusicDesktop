/**
 * AB 片段循环的装配层（真实外设）。
 *
 * 只做三件事：
 * - 订阅 trackPlayer.on(ProgressChanged / MusicChanged)；
 * - 循环态进度到 B 时调用公开命令 trackPlayer.seekTo(a)；
 * - Store 把状态暴露给播放栏按钮。
 *
 * 「不碰音频链路」的边界（见设计文档 §2）：
 * 只用 trackPlayer 的公开事件与 seekTo 调度命令，不引用
 * audio / AudioContext / captureStream / crossOrigin / createGain /
 * setLocalGain / audioController，也不改 track-player 一行代码。
 */

import Store from "@/common/store";
import trackPlayer from "@renderer/core/track-player";
import { PlayerEvents } from "@renderer/core/track-player/enum";
import type { CurrentTime } from "@renderer/core/track-player/enum";

import {
    advancePhase,
    emptyAbLoopState,
    markLooped,
    nudgePoint,
    setPoint,
    shouldSeekBack,
    type AbLoopPointKey,
    type IAbLoopState,
} from "./pure.ts";

const abLoopStore = new Store<IAbLoopState>(emptyAbLoopState());

/** 供播放栏按钮订阅当前 AB 循环状态 */
export function useAbLoop(): IAbLoopState {
    return abLoopStore.useValue();
}

/** 供诊断 / 测试读取状态快照 */
export function getAbLoopState(): IAbLoopState {
    return abLoopStore.getValue();
}

let unwire: (() => void) | null = null;

/** 在 bootstrap 挂载一次（幂等） */
export function setupAbLoop() {
    if (unwire) {
        return;
    }

    const onMusicChanged = () => {
        // A/B 是「某一首歌内的时间点」，换歌后立即失效
        abLoopStore.setValue(emptyAbLoopState());
    };

    const onProgressChanged = (progress: CurrentTime) => {
        const state = abLoopStore.getValue();
        const now = Date.now();
        if (!shouldSeekBack(state, progress.currentTime, now)) {
            return;
        }
        // 唯一的播放器动作：公开 seekTo 命令（内部只设 audio.currentTime）
        trackPlayer.seekTo(state.a);
        abLoopStore.setValue(markLooped(state, now));
    };

    trackPlayer.on(PlayerEvents.MusicChanged, onMusicChanged);
    trackPlayer.on(PlayerEvents.ProgressChanged, onProgressChanged);

    unwire = () => {
        trackPlayer.off(PlayerEvents.MusicChanged, onMusicChanged);
        trackPlayer.off(PlayerEvents.ProgressChanged, onProgressChanged);
    };
}

/** 播放栏按钮循环切换：off → 设 A → 设 B 循环 → off */
export function cycleAbLoop() {
    const progress = trackPlayer.progress;
    abLoopStore.setValue(
        advancePhase(
            abLoopStore.getValue(),
            progress.currentTime,
            progress.duration,
        ),
    );
}

/** 精确微调：按步长调整 A 或 B，只改 Store，不调用任何播放器命令 */
export function nudgeAbLoopPoint(which: AbLoopPointKey, delta: number) {
    const progress = trackPlayer.progress;
    abLoopStore.setValue(
        nudgePoint(
            abLoopStore.getValue(),
            which,
            delta,
            progress.duration,
        ),
    );
}

/** 精确设定：把 A 或 B 设为指定秒数，只改 Store */
export function setAbLoopPoint(which: AbLoopPointKey, seconds: number) {
    const progress = trackPlayer.progress;
    abLoopStore.setValue(
        setPoint(
            abLoopStore.getValue(),
            which,
            seconds,
            progress.duration,
        ),
    );
}

/** 把 A 或 B 设为当前播放进度，只改 Store */
export function setAbLoopPointToCurrent(which: AbLoopPointKey) {
    const progress = trackPlayer.progress;
    setAbLoopPoint(which, progress.currentTime);
}

/** 主动清空（切歌会自动清空，这里供其它入口调用） */
export function clearAbLoop() {
    abLoopStore.setValue(emptyAbLoopState());
}

/** 完整卸载（测试 / 将来热卸载用） */
export function teardownAbLoop() {
    unwire?.();
    unwire = null;
    abLoopStore.setValue(emptyAbLoopState());
}
