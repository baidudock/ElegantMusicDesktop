/**
 * 睡眠定时运行时服务。
 *
 * 两种模式：
 * - duration：倒计时 N 分钟，到点暂停；倒计时放内存，重启不续跑。
 * - endOfQueue：当前这一轮播到队列最后一首结束时暂停，
 *   通过 track-player 的自动切歌拦截钩子实现。
 *
 * 到点动作只有 trackPlayer.pause() —— 纯调度，不碰音频路径。
 */

import Store from "@/common/store";
import AppConfig from "@shared/app-config/renderer";
import trackPlayer from "@renderer/core/track-player";
import { PlayerState, RepeatMode } from "@/common/constant";
import {
    clampMinutes,
    DEFAULT_MINUTES,
    formatRemaining,
    isExpired,
    isQueueFinished,
    remainingSeconds,
} from "./pure";
import type { SleepTimerMode } from "./pure";

interface ISleepTimerState {
    mode: SleepTimerMode;
    /** duration 模式的截止时间戳；其他模式为 null */
    endAt: number | null;
    /** 展示用剩余秒数 */
    remaining: number;
}

const initialState: ISleepTimerState = {
    mode: "off",
    endAt: null,
    remaining: 0,
};

const sleepTimerStore = new Store<ISleepTimerState>(initialState);

/** 供 UI 订阅：当前模式与倒计时 */
export function useSleepTimer() {
    return sleepTimerStore.useValue();
}

/** 供 UI 读取标题文案：剩余时间 / 模式 */
export function getSleepTimerTitle(t: (key: string) => string): string {
    const state = sleepTimerStore.getValue();
    if (state.mode === "duration") {
        return `${t("music_bar.sleep_timer")} · ${formatRemaining(state.remaining)}`;
    }
    if (state.mode === "endOfQueue") {
        return `${t("music_bar.sleep_timer")} · ${t("settings.play_music.sleep_timer_end_of_queue")}`;
    }
    return t("music_bar.sleep_timer");
}

let tickTimer: ReturnType<typeof setInterval> | null = null;
let setupDone = false;

function clearTick() {
    if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
    }
}

/** 统一复位到 off，并同步持久化配置 */
function resetToOff() {
    clearTick();
    sleepTimerStore.setValue({ mode: "off", endAt: null, remaining: 0 });
    if (AppConfig.getConfig("sleepTimer.mode") !== "off") {
        AppConfig.setConfig({ "sleepTimer.mode": "off" });
    }
}

function tick() {
    const state = sleepTimerStore.getValue();
    if (state.mode !== "duration" || state.endAt === null) {
        clearTick();
        return;
    }
    const remain = remainingSeconds(state.endAt, Date.now());
    if (isExpired(state.endAt, Date.now())) {
        // 到点：暂停播放，然后复位。pause 只改调度，不动音频链路。
        if (trackPlayer.playerState === PlayerState.Playing) {
            trackPlayer.pause();
        }
        resetToOff();
        return;
    }
    sleepTimerStore.setValue({ ...state, remaining: remain });
}

/** 启动指定时长模式 */
export function startDuration(minutes?: number) {
    const mins = clampMinutes(minutes ?? AppConfig.getConfig("sleepTimer.durationMinutes") ?? DEFAULT_MINUTES);
    const endAt = Date.now() + mins * 60_000;
    clearTick();
    sleepTimerStore.setValue({ mode: "duration", endAt, remaining: mins * 60 });
    if (AppConfig.getConfig("sleepTimer.mode") !== "duration") {
        AppConfig.setConfig({ "sleepTimer.mode": "duration" });
    }
    tickTimer = setInterval(tick, 1000);
}

/** 启动「播完当前歌单」模式 */
export function startEndOfQueue() {
    clearTick();
    sleepTimerStore.setValue({ mode: "endOfQueue", endAt: null, remaining: 0 });
    if (AppConfig.getConfig("sleepTimer.mode") !== "endOfQueue") {
        AppConfig.setConfig({ "sleepTimer.mode": "endOfQueue" });
    }
}

/** 取消定时器 */
export function cancelSleepTimer() {
    resetToOff();
}

/** 供播放栏快捷按钮循环切换：off → duration → endOfQueue → off */
export function cycleSleepTimer() {
    const mode = sleepTimerStore.getValue().mode;
    if (mode === "off") {
        startDuration();
    } else if (mode === "duration") {
        startEndOfQueue();
    } else {
        cancelSleepTimer();
    }
}

/**
 * 自动切歌拦截：仅 endOfQueue 模式且当前是队列最后一首时拦截。
 * 拦截时暂停播放并复位；Loop 模式不触发（见 isQueueFinished）。
 */
function interceptAutoNext(info: {
    currentIndex: number;
    queueLength: number;
    repeatMode: RepeatMode;
}): boolean {
    const state = sleepTimerStore.getValue();
    if (state.mode !== "endOfQueue") {
        return false;
    }
    if (!isQueueFinished(info.currentIndex, info.queueLength, info.repeatMode)) {
        return false;
    }
    // onEnded 时 audio 已 ended 且状态为 Paused，这里 pause() 幂等，
    // 目的是让 playerState 明确落到 Paused 并清掉媒体会话播放态。
    trackPlayer.pause();
    resetToOff();
    return true;
}

/** 在 bootstrap 挂载；只在主窗口渲染进程执行一次 */
export function setupSleepTimer() {
    if (setupDone) {
        return;
    }
    setupDone = true;

    trackPlayer.setAutoNextInterceptor(interceptAutoNext);

    // 配置变化（设置页改动）→ 同步运行时状态
    AppConfig.onConfigUpdate((patch) => {
        if (!("sleepTimer.mode" in patch)) {
            return;
        }
        const mode = patch["sleepTimer.mode"] as SleepTimerMode | null | undefined;
        if (mode === "duration") {
            // 若已是 duration 且计时中，不重启（避免 tick 里 reset 触发的 setConfig 回环重启）
            if (sleepTimerStore.getValue().mode !== "duration") {
                startDuration();
            }
        } else if (mode === "endOfQueue") {
            if (sleepTimerStore.getValue().mode !== "endOfQueue") {
                startEndOfQueue();
            }
        } else {
            if (sleepTimerStore.getValue().mode !== "off") {
                cancelSleepTimer();
            }
        }
    });

    // AppConfig.setup() 在 bootstrap 更早执行并广播过一次全量配置，
    // 那时本模块还没注册监听，会错过它。按设计文档 §「边界与取舍」，
    // 重启后应按持久化的模式偏好重新武装：duration 重新计时、endOfQueue 重新待命。
    // startDuration / startEndOfQueue 内部只在配置不同时才回写，不会触发配置回环。
    const initialMode = AppConfig.getConfig("sleepTimer.mode") as
        | SleepTimerMode
        | null
        | undefined;
    if (initialMode === "duration") {
        startDuration();
    } else if (initialMode === "endOfQueue") {
        startEndOfQueue();
    }
}
