import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import Base from "../Base";
import "./index.scss";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import {
    analyzeCurrentTrack,
    getAudioQuality,
    useAudioQuality,
} from "@renderer/core/audio-quality";
import { getMediaPrimaryKey } from "@/common/media-util";
import type {
    Confidence,
    IQualityAssessment,
    QualityGrade,
} from "@renderer/core/audio-quality/pure";

/** 等级对应的配色 class，仅作视觉区分，文案仍走 i18n */
const GRADE_CLASS: Record<QualityGrade, string> = {
    lossless: "grade-lossless",
    high: "grade-high",
    medium: "grade-medium",
    low: "grade-low",
    unknown: "grade-unknown",
};

/**
 * 音质信息卡：展示当前播放歌曲的编码格式、码率与音质等级。
 *
 * 只读展示，不提供任何会改变播放/音量的操作。分析逻辑在 core/audio-quality，
 * 本组件订阅缓存并在打开时触发一次异步分析。
 */
export default function AudioQuality() {
    const { t } = useTranslation();
    const musicItem = useCurrentMusic();
    const qualityMap = useAudioQuality();
    const [analyzing, setAnalyzing] = useState(false);

    const key = musicItem ? getMediaPrimaryKey(musicItem) : "";
    const result: IQualityAssessment | null = qualityMap[key] ?? getAudioQuality(musicItem);

    useEffect(() => {
        if (!musicItem) {
            return;
        }
        setAnalyzing(true);
        const task = analyzeCurrentTrack();
        if (task) {
            void task.finally(() => setAnalyzing(false));
        } else {
            setAnalyzing(false);
        }
    }, [musicItem, key]);

    const gradeText = (grade: QualityGrade) =>
        t(`music_bar.audio_quality.grade.${grade}`);
    const confidenceText = (confidence: Confidence) =>
        t(`music_bar.audio_quality.confidence.${confidence}`);

    const format = result?.format;
    const rows: { label: string; value: string }[] = [];
    if (format) {
        rows.push({
            label: t("music_bar.audio_quality.field.container"),
            value: format.container,
        });
        if (format.codec) {
            rows.push({
                label: t("music_bar.audio_quality.field.codec"),
                value: format.codec,
            });
        }
        if (format.sampleRate) {
            rows.push({
                label: t("music_bar.audio_quality.field.sample_rate"),
                value: `${format.sampleRate} ${t("music_bar.audio_quality.unit_hz")}`,
            });
        }
        if (format.channels) {
            rows.push({
                label: t("music_bar.audio_quality.field.channels"),
                value:
                    format.channels === 1
                        ? t("music_bar.audio_quality.channel_mono")
                        : format.channels === 2
                            ? t("music_bar.audio_quality.channel_stereo")
                            : `${format.channels}`,
            });
        }
        if (format.bitsPerSample) {
            rows.push({
                label: t("music_bar.audio_quality.field.bits"),
                value: `${format.bitsPerSample} ${t("music_bar.audio_quality.unit_bit")}`,
            });
        }
        if (format.bitrateKbps) {
            rows.push({
                label: t("music_bar.audio_quality.field.bitrate"),
                value: `${format.bitrateKbps} ${t("music_bar.audio_quality.unit_kbps")}`,
            });
        }
    }

    return (
        <Base>
            <div className="modal--audio-quality">
                <Base.Header>{t("music_bar.audio_quality.panel_title")}</Base.Header>
                <div className="audio-quality-body">
                    {analyzing && !result ? (
                        <div className="audio-quality-analyzing">
                            {t("music_bar.audio_quality.analyzing")}
                        </div>
                    ) : result ? (
                        <>
                            <div className="audio-quality-hero">
                                <div
                                    className={`audio-quality-grade ${GRADE_CLASS[result.grade]}`}
                                >
                                    {gradeText(result.grade)}
                                </div>
                                <div className="audio-quality-confidence">
                                    {confidenceText(result.confidence)}
                                </div>
                            </div>
                            <ul className="audio-quality-basis">
                                {result.basis.map((basis, index) => (
                                    <li key={`${basis.kind}-${index}`}>
                                        {t(
                                            `music_bar.audio_quality.basis.${basis.kind}`,
                                            basis.value !== undefined
                                                ? { value: basis.value }
                                                : undefined,
                                        )}
                                    </li>
                                ))}
                            </ul>
                            {rows.length > 0 ? (
                                <div className="audio-quality-fields">
                                    {rows.map((row) => (
                                        <div
                                            className="audio-quality-field"
                                            key={row.label}
                                        >
                                            <span className="field-label">{row.label}</span>
                                            <span className="field-value">{row.value}</span>
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                        </>
                    ) : (
                        <div className="audio-quality-analyzing">
                            {t("music_bar.audio_quality.basis.no_data")}
                        </div>
                    )}
                    <div className="audio-quality-disclaimer">
                        {t("music_bar.audio_quality.disclaimer")}
                    </div>
                </div>
            </div>
        </Base>
    );
}
