import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import Base from "../Base";
import { hideModal } from "../..";
import "./index.scss";
import {
    clearAbLoop,
    nudgeAbLoopPoint,
    setAbLoopPoint,
    setAbLoopPointToCurrent,
    useAbLoop,
} from "@renderer/core/ab-loop";
import {
    AB_LOOP_NUDGE_STEPS,
    formatPointPrecise,
    parsePointInput,
    rangeSpan,
    type AbLoopPointKey,
} from "@renderer/core/ab-loop/pure";
import trackPlayer from "@renderer/core/track-player";

/**
 * AB 循环精确微调（首版即支持）。
 *
 * 只调用 core/ab-loop 的 Store 动作，不接触播放器命令、不碰音频链路；
 * 微调 / 精确输入 / 取当前进度最终都只改 Store，跳回仍由装配层的 seekTo 负责。
 */
export default function AbLoopTuner() {
    const { t } = useTranslation();
    const ab = useAbLoop();
    const duration = trackPlayer.progress.duration;

    const [aText, setAText] = useState(formatPointPrecise(ab.a));
    const [bText, setBText] = useState(formatPointPrecise(ab.b));
    const [invalid, setInvalid] = useState<AbLoopPointKey | null>(null);

    // 外部状态变化（微调 / 取当前进度 / 切歌清空）时同步输入框；
    // 用户正在输入不会写 Store，因此不会被这里的同步覆盖。
    useEffect(() => {
        setAText(formatPointPrecise(ab.a));
    }, [ab.a]);
    useEffect(() => {
        setBText(formatPointPrecise(ab.b));
    }, [ab.b]);

    function applyText(which: AbLoopPointKey) {
        const parsed = parsePointInput(which === "a" ? aText : bText);
        if (parsed === null) {
            setInvalid(which);
            return;
        }
        setInvalid(null);
        setAbLoopPoint(which, parsed);
    }

    function stateLabel(): string {
        if (ab.phase === "looping") {
            return t("music_bar.ab_loop_state_looping");
        }
        if (ab.phase === "armedA") {
            return t("music_bar.ab_loop_state_armed");
        }
        return t("music_bar.ab_loop_state_off");
    }

    function renderRow(which: AbLoopPointKey) {
        // 拆成两个静态 t() 调用，让 verify:conventions 能校验 key 存在
        const label =
            which === "a"
                ? t("music_bar.ab_loop_point_a")
                : t("music_bar.ab_loop_point_b");
        const value = which === "a" ? aText : bText;
        const setValue = which === "a" ? setAText : setBText;
        // off 态没有 A 点可微调；armedA 态没有 B 点可微调
        const nudgeEnabled =
            which === "a" ? ab.phase !== "off" : ab.phase === "looping";
        const pickEnabled = which === "a" || ab.phase !== "off";

        return (
            <div className="ab-tuner-row" key={which}>
                <div className="ab-tuner-row-label">{label}</div>
                <input
                    className={invalid === which ? "ab-tuner-invalid" : ""}
                    value={value}
                    placeholder={t("music_bar.ab_loop_input_placeholder")}
                    onChange={(e) => {
                        setValue(e.target.value);
                        if (invalid === which) {
                            setInvalid(null);
                        }
                    }}
                    onBlur={() => applyText(which)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter") {
                            applyText(which);
                            e.currentTarget.blur();
                        }
                    }}
                />
                <div className="ab-tuner-nudges">
                    {AB_LOOP_NUDGE_STEPS.map((step) => (
                        <div
                            key={step}
                            role="button"
                            className="ab-tuner-step opacity-button"
                            title={`${step > 0 ? "+" : ""}${step}s`}
                            data-disabled={!nudgeEnabled}
                            onClick={() => {
                                if (nudgeEnabled) {
                                    nudgeAbLoopPoint(which, step);
                                }
                            }}
                        >
                            {step > 0 ? `+${step}` : `${step}`}
                        </div>
                    ))}
                </div>
                <div
                    role="button"
                    className="ab-tuner-pick opacity-button"
                    data-disabled={!pickEnabled}
                    onClick={() => {
                        if (pickEnabled) {
                            setAbLoopPointToCurrent(which);
                        }
                    }}
                >
                    {t("music_bar.ab_loop_use_current")}
                </div>
            </div>
        );
    }

    return (
        <Base withBlur={false} defaultClose>
            <div className="modal--ab-tuner shadow backdrop-color">
                <Base.Header>{t("music_bar.ab_loop_fine_tune_title")}</Base.Header>

                <div className="ab-tuner-summary">
                    <span>{stateLabel()}</span>
                    <span>
                        {t("music_bar.ab_loop_span")}：{formatPointPrecise(rangeSpan(ab))}s
                    </span>
                    <span>
                        {t("music_bar.ab_loop_duration")}：
                        {formatPointPrecise(duration)}s
                    </span>
                </div>

                <div className="ab-tuner-rows">
                    {renderRow("a")}
                    {renderRow("b")}
                </div>

                <div className="ab-tuner-hint">
                    {t("music_bar.ab_loop_fine_tune_hint")}
                </div>
                {invalid ? (
                    <div className="ab-tuner-error">
                        {t("music_bar.ab_loop_invalid_input")}
                    </div>
                ) : null}

                <div className="ab-tuner-actions">
                    <div
                        role="button"
                        className="ab-tuner-action opacity-button"
                        onClick={() => clearAbLoop()}
                    >
                        {t("common.clear")}
                    </div>
                    <div
                        role="button"
                        className="ab-tuner-action primary opacity-button"
                        onClick={() => hideModal()}
                    >
                        {t("common.close")}
                    </div>
                </div>
            </div>
        </Base>
    );
}
