import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import "./index.scss";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import {
    analyzeCurrentTrack,
    useAudioQuality,
} from "@renderer/core/audio-quality";
import { getMediaPrimaryKey } from "@/common/media-util";
import { showModal } from "@renderer/components/Modal";
import type { QualityGrade } from "@renderer/core/audio-quality/pure";

const GRADE_CLASS: Record<QualityGrade, string> = {
    lossless: "badge-lossless",
    high: "badge-high",
    medium: "badge-medium",
    low: "badge-low",
    unknown: "badge-unknown",
};

/**
 * 播放栏音质徽章：显示当前歌曲的音质等级，点开音质信息卡。
 * 切歌后自动触发一次异步分析，只读，不碰音频链路。
 */
export default function AudioQualityBadge() {
    const { t } = useTranslation();
    const musicItem = useCurrentMusic();
    const qualityMap = useAudioQuality();
    const key = musicItem ? getMediaPrimaryKey(musicItem) : "";
    const result = qualityMap[key];

    useEffect(() => {
        if (!musicItem) {
            return;
        }
        // 首播/切歌瞬间 currentSourceUrl 会晚于 musicItem 就绪。
        // 轮询重试直到音源 resolve（拿到结果即停），避免过早缓存 unknown。
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tryAnalyze = async () => {
            const task = analyzeCurrentTrack();
            if (task) {
                await task;
            }
            if (!cancelled && !task) {
                timer = setTimeout(tryAnalyze, 400);
            }
        };
        void tryAnalyze();
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [musicItem, key]);

    if (!musicItem) {
        return null;
    }

    const grade = result?.grade ?? "unknown";

    return (
        <span
            className={`audio-quality-badge ${GRADE_CLASS[grade]}`}
            title={t("music_bar.audio_quality.badge_title")}
            role="button"
            onClick={(evt) => {
                evt.stopPropagation();
                showModal("AudioQuality");
            }}
        >
            {t(`music_bar.audio_quality.grade.${grade}`)}
        </span>
    );
}
