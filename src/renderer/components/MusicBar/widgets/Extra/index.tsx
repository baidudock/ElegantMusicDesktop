import SvgAsset from "@/renderer/components/SvgAsset";
import "./index.scss";
import SwitchCase from "@/renderer/components/SwitchCase";
import trackPlayer from "@renderer/core/track-player";
import { useRef, useState } from "react";
import Condition from "@/renderer/components/Condition";
import Slider from "rc-slider";
import { showModal } from "@/renderer/components/Modal";
import classNames from "@/renderer/utils/classnames";
import { getCurrentPanel, hidePanel, showPanel } from "@/renderer/components/Panel";
import { showContextMenu } from "@/renderer/components/ContextMenu";
import { useTranslation } from "react-i18next";
import AppConfig from "@shared/app-config/renderer";
import { isCN } from "@/shared/i18n/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import { RepeatMode } from "@/common/constant";
import { useQuality, useRepeatMode, useSpeed, useVolume } from "@renderer/core/track-player/hooks";
import { appWindowUtil } from "@shared/utils/renderer";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import { isWeb } from "@/renderer/utils/is-web";
import { setVisualizationOverlayVisible } from "@renderer/core/visualization/overlay-store";
import { audioAnalyzer } from "@renderer/core/visualization";
import {
    cycleSleepTimer,
    getSleepTimerTitle,
    useSleepTimer,
} from "@renderer/core/sleep-timer";
import { cycleAbLoop, useAbLoop } from "@renderer/core/ab-loop";
import { formatPoint } from "@renderer/core/ab-loop/pure";

export default function Extra() {
    const repeatMode = useRepeatMode();
    const { t } = useTranslation();
    // 桌面歌词与可视化都是**独立的桌面窗口**，浏览器里没有
    const showWindowBtns = !isWeb();

    return (
        <div className="music-extra">
            <QualityBtn></QualityBtn>
            <SpeedBtn></SpeedBtn>
            <VolumeBtn></VolumeBtn>
            {showWindowBtns ? <LyricBtn></LyricBtn> : null}
            <KaraokeBtn></KaraokeBtn>
            {/**
             * 可视化：桌面版是独立窗口，网页版是页内浮层，
             * 两种形态都由这个按钮控制，所以两端都显示。
             */}
            <VisualizationBtn></VisualizationBtn>
            <SleepTimerBtn></SleepTimerBtn>
            <AbLoopBtn></AbLoopBtn>
            <div
                className="extra-btn"
                data-role="repeat"
                onClick={() => {
                    trackPlayer.toggleRepeatMode();
                }}
                title={
                    repeatMode === RepeatMode.Loop
                        ? t("media.music_repeat_mode_loop")
                        : repeatMode === RepeatMode.Queue
                            ? t("media.music_repeat_mode_queue")
                            : t("media.music_repeat_mode_shuffle")
                }
            >
                <SwitchCase.Switch switch={repeatMode}>
                    <SwitchCase.Case case={RepeatMode.Loop}>
                        <SvgAsset iconName="repeat-song"></SvgAsset>
                    </SwitchCase.Case>
                    <SwitchCase.Case case={RepeatMode.Queue}>
                        <SvgAsset iconName="repeat-song-1"></SvgAsset>
                    </SwitchCase.Case>
                    <SwitchCase.Case case={RepeatMode.Shuffle}>
                        <SvgAsset iconName="shuffle"></SvgAsset>
                    </SwitchCase.Case>
                </SwitchCase.Switch>
            </div>
            <div
                className="extra-btn"
                data-role="playlist"
                title={t("media.playlist")}
                role="button"
                onClick={() => {
                    if (getCurrentPanel()?.type === "PlayList") {
                        hidePanel();
                    } else {
                        showPanel("PlayList", {
                            coverHeader: musicDetailShownStore.getValue(),
                        });
                    }
                }}
            >
                <SvgAsset iconName="playlist"></SvgAsset>
            </div>
        </div>
    );
}

function VolumeBtn() {
    const volume = useVolume();
    const tmpVolumeRef = useRef<number | null>(null);
    const [showVolumeBubble, setShowVolumeBubble] = useState(false);
    const { t } = useTranslation();

    return (
        <div
            className="extra-btn"
            data-role="volume"
            role="button"
            onMouseOver={() => {
                setShowVolumeBubble(true);
            }}
            onMouseOut={() => {
                setShowVolumeBubble(false);
            }}
            onClick={(e) => {
                if (tmpVolumeRef.current === null) {
                    tmpVolumeRef.current = 0;
                }
                tmpVolumeRef.current =
          tmpVolumeRef.current === volume
              ? volume === 0
                  ? 1
                  : 0
              : tmpVolumeRef.current;
                trackPlayer.setVolume(tmpVolumeRef.current);
                tmpVolumeRef.current = volume;
            }}
        >
            <Condition condition={showVolumeBubble}>
                <div
                    className="volume-bubble-container shadow backdrop-color"
                    onClick={(e) => {
                        e.stopPropagation();
                    }}
                >
                    <div className="volume-slider-container">
                        <Slider
                            vertical
                            min={0}
                            max={1}
                            step={0.01}
                            onChange={(val) => {
                                trackPlayer.setVolume(val as number);
                            }}
                            value={volume}
                            styles={{
                                track: {
                                    background: "var(--primaryColor)",
                                },
                                handle: {
                                    height: 12,
                                    width: 12,
                                    marginLeft: -4,
                                    borderColor: "var(--primaryColor)",
                                },
                                rail: {
                                    background: "#d8d8d8",
                                },
                            }}
                        ></Slider>
                    </div>
                    <div className="volume-slider-tag">{(volume * 100).toFixed(0)}%</div>
                </div>
            </Condition>
            <SvgAsset
                title={volume === 0 ? t("music_bar.unmute") : t("music_bar.mute")}
                iconName={volume === 0 ? "speaker-x-mark" : "speaker-wave"}
            ></SvgAsset>
        </div>
    );
}

function SpeedBtn() {
    const speed = useSpeed();
    const [showSpeedBubble, setShowSpeedBubble] = useState(false);
    const tmpSpeedRef = useRef<number | null>(null);
    const { t } = useTranslation();

    return (
        <div
            className="extra-btn"
            data-role="speed"
            role="button"
            onMouseOver={() => {
                setShowSpeedBubble(true);
            }}
            onMouseOut={() => {
                setShowSpeedBubble(false);
            }}
            onClick={() => {
                if (tmpSpeedRef.current === null || tmpSpeedRef.current === speed) {
                    tmpSpeedRef.current = 1;
                }

                trackPlayer.setSpeed(tmpSpeedRef.current);
                tmpSpeedRef.current = speed;
            }}
        >
            <Condition condition={showSpeedBubble}>
                <div
                    className="volume-bubble-container shadow backdrop-color"
                    onClick={(e) => {
                        e.stopPropagation();
                    }}
                >
                    <div className="volume-slider-container">
                        <Slider
                            vertical
                            min={0.25}
                            max={2}
                            step={0.05}
                            onChange={(val) => {
                                trackPlayer.setSpeed(val as number);
                            }}
                            value={speed}
                            trackStyle={{
                                background: "var(--primaryColor)",
                            }}
                            handleStyle={{
                                height: 12,
                                width: 12,
                                marginLeft: -4,
                                borderColor: "var(--primaryColor)",
                            }}
                            railStyle={{
                                background: "#d8d8d8",
                            }}
                        ></Slider>
                    </div>
                    <div className="volume-slider-tag">{speed.toFixed(2)}x</div>
                </div>
            </Condition>
            <SvgAsset
                title={t("music_bar.playback_speed")}
                iconName={"dashboard-speed"}
            ></SvgAsset>
        </div>
    );
}

function QualityBtn() {
    const quality = useQuality();
    const { t } = useTranslation();

    return (
        <div
            className="extra-btn"
            data-role="quality"
            role="button"
            onClick={() => {
                showModal("SelectOne", {
                    title: t("music_bar.choose_music_quality"),
                    defaultValue: quality,
                    defaultExtra: true,
                    extra: t("music_bar.only_set_for_current_music"),
                    choices: [
                        {
                            value: "low",
                            label: t("media.music_quality_low"),
                        },
                        {
                            value: "standard",
                            label: t("media.music_quality_standard"),
                        },
                        {
                            value: "high",
                            label: t("media.music_quality_high"),
                        },
                        {
                            value: "super",
                            label: t("media.music_quality_super"),
                        },
                    ],
                    onOk(value, extra) {
                        trackPlayer.setQuality(value as IMusic.IQualityKey);
                        if (!extra) {
                            AppConfig.setConfig({
                                "playMusic.defaultQuality": value,
                            });
                        }
                    },
                });
            }}
        >
            <SwitchCase.Switch switch={quality}>
                <SwitchCase.Case case={"low"}>
                    <SvgAsset
                        title={t("media.music_quality_low")}
                        iconName={"lq"}
                    ></SvgAsset>
                </SwitchCase.Case>
                <SwitchCase.Case case={"standard"}>
                    <SvgAsset
                        title={t("media.music_quality_standard")}
                        iconName={"sd"}
                    ></SvgAsset>
                </SwitchCase.Case>
                <SwitchCase.Case case={"high"}>
                    <SvgAsset
                        title={t("media.music_quality_high")}
                        iconName={"hq"}
                    ></SvgAsset>
                </SwitchCase.Case>
                <SwitchCase.Case case={"super"}>
                    <SvgAsset title={t("media.music_quality_super")} iconName={"sq"}></SvgAsset>
                </SwitchCase.Case>
            </SwitchCase.Switch>
        </div>
    );
}

function LyricBtn() {
    const enableDesktopLyric = useAppConfig("lyric.enableDesktopLyric");
    const { t } = useTranslation();

    return (
        <div
            className={classNames({
                "extra-btn": true,
                highlight: enableDesktopLyric,
            })}
            data-role="lyric"
            role="button"
            onClick={async () => {
                appWindowUtil.setLyricWindow(!enableDesktopLyric);
            }}
        >
            <SvgAsset
                iconName={isCN() ? "lyric" : "lyric-en"}
                title={t("music_bar.desktop_lyric")}
            ></SvgAsset>
        </div>
    );
}

function VisualizationBtn() {
    const enabled = useAppConfig("visualization.enabled");
    const { t } = useTranslation();

    return (
        <div
            className={classNames({
                "extra-btn": true,
                highlight: enabled,
            })}
            data-role="visualization"
            role="button"
            title={t("music_bar.visualization")}
            onClick={() => {
                if (isWeb()) {
                    // 网页版：没有独立窗口，改成切页内浮层
                    const next = !enabled;
                    setVisualizationOverlayVisible(next);
                    // 浏览器的自动播放策略要求 AudioContext 在用户手势里恢复，
                    // 这次点击正是那个手势
                    audioAnalyzer.resume();
                    return;
                }
                appWindowUtil.setVisualizationWindow(!enabled);
            }}
        >
            <SvgAsset iconName="visualizer"></SvgAsset>
        </div>
    );
}

function KaraokeBtn() {
    const { t } = useTranslation();

    return (
        <div
            className="extra-btn"
            data-role="karaoke"
            role="button"
            title={t("music_bar.karaoke")}
            onClick={() => {
                showModal("Karaoke");
            }}
        >
            <SvgAsset iconName="microphone" title={t("music_bar.karaoke")}></SvgAsset>
        </div>
    );
}

function SleepTimerBtn() {
    const { t } = useTranslation();
    const timer = useSleepTimer();
    const enabled = timer.mode !== "off";

    return (
        <div
            className={classNames({
                "extra-btn": true,
                highlight: enabled,
            })}
            data-role="sleep-timer"
            role="button"
            title={getSleepTimerTitle(t)}
            onClick={() => {
                cycleSleepTimer();
            }}
        >
            <SvgAsset iconName="clock" title={t("music_bar.sleep_timer")}></SvgAsset>
        </div>
    );
}

/**
 * AB 片段循环：左键单击依次 off → 设 A → 设 B 循环 → off；
 * 右键打开上下文菜单（精确微调 / 导出片段）。
 * 只用播放器公开 seekTo，不碰音频链路（见 core/ab-loop 设计文档）。
 */
function AbLoopBtn() {
    const { t } = useTranslation();
    const ab = useAbLoop();
    const active = ab.phase === "looping";

    let title: string;
    if (ab.phase === "looping") {
        title = t("music_bar.ab_loop_on", {
            a: formatPoint(ab.a),
            b: formatPoint(ab.b),
        });
    } else if (ab.phase === "armedA") {
        title = t("music_bar.ab_loop_armed", { a: formatPoint(ab.a) });
    } else {
        title = `${t("music_bar.ab_loop")} · ${t("music_bar.ab_loop_hint")}`;
    }
    title = `${title} · ${t("music_bar.ab_loop_ctx_entry")}`;

    return (
        <div
            className={classNames({
                "extra-btn": true,
                highlight: active || ab.phase === "armedA",
            })}
            data-role="ab-loop"
            role="button"
            title={title}
            onClick={() => {
                cycleAbLoop();
            }}
            onContextMenu={(e) => {
                e.preventDefault();
                showContextMenu({
                    x: e.clientX,
                    y: e.clientY,
                    menuItems: [
                        {
                            title: t("music_bar.ab_loop_fine_tune_title"),
                            icon: "pencil-square",
                            onClick() {
                                showModal("AbLoopTuner");
                            },
                        },
                        {
                            title: t("music_bar.ab_export_action"),
                            icon: "array-download-tray",
                            onClick() {
                                showModal("AbLoopExport");
                            },
                        },
                    ],
                });
            }}
        >
            <SvgAsset iconName="ab-loop" title={title}></SvgAsset>
        </div>
    );
}
