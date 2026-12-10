import "./index.scss";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
    clearPlayStats,
    usePlayStats,
} from "@renderer/core/play-stats";
import {
    TOP_TRACKS_LIMIT,
    TOP_TRACKS_PAGE_SIZE,
    formatDuration,
    paginate,
    summarize,
    topTracks,
    type IPeriodStat,
} from "@renderer/core/play-stats/pure";

interface IPeriodCard {
    key: string;
    label: string;
    value: IPeriodStat;
}

/** 播放统计分区：概览 + Top 歌曲榜 + 清空（两步确认）。 */
export default function PlayStats() {
    const { t } = useTranslation();
    const stats = usePlayStats();
    const [confirming, setConfirming] = useState(false);
    const [page, setPage] = useState(1);

    const summary = summarize(stats, Date.now());
    const top = topTracks(stats, TOP_TRACKS_LIMIT);
    const paged = paginate(top, page, TOP_TRACKS_PAGE_SIZE);

    const cards: IPeriodCard[] = [
        { key: "today", label: t("settings.play_stats.today"), value: summary.today },
        { key: "week", label: t("settings.play_stats.week"), value: summary.week },
        { key: "month", label: t("settings.play_stats.month"), value: summary.month },
        { key: "all", label: t("settings.play_stats.all"), value: summary.all },
    ];

    return (
        <div className="setting-view--play-stats-container">
            <div className="play-stats-summary">
                {cards.map((card) => (
                    <div className="play-stats-card" key={card.key}>
                        <div className="play-stats-card-label">{card.label}</div>
                        <div className="play-stats-card-value">
                            {formatDuration(card.value.totalSeconds)}
                        </div>
                        <div className="play-stats-card-sub">
                            {t("settings.play_stats.play_count")} {card.value.playCount}
                        </div>
                    </div>
                ))}
                <div className="play-stats-card">
                    <div className="play-stats-card-label">
                        {t("settings.play_stats.distinct_tracks")}
                    </div>
                    <div className="play-stats-card-value">
                        {summary.distinctTracks}
                    </div>
                    <div className="play-stats-card-sub">
                        {t("settings.play_stats.active_days")} {summary.activeDays}
                    </div>
                </div>
            </div>

            <div className="play-stats-section-title">
                {t("settings.play_stats.top_tracks")}
            </div>
            {top.length === 0 ? (
                <div className="play-stats-empty">
                    {t("settings.play_stats.top_empty")}
                </div>
            ) : (
                <div className="play-stats-table">
                    <div className="play-stats-row play-stats-row--head">
                        <span>{t("settings.play_stats.rank")}</span>
                        <span>{t("settings.play_stats.song")}</span>
                        <span>{t("settings.play_stats.artist")}</span>
                        <span>{t("settings.play_stats.play_count")}</span>
                        <span>{t("settings.play_stats.duration")}</span>
                    </div>
                    {paged.items.map((item, index) => (
                        <div
                            className="play-stats-row"
                            key={`${item.platform}:${item.id}`}
                        >
                            <span>{(paged.page - 1) * TOP_TRACKS_PAGE_SIZE + index + 1}</span>
                            <span className="play-stats-cell-song">
                                {item.title || item.id}
                            </span>
                            <span>{item.artist || "-"}</span>
                            <span>{item.playCount}</span>
                            <span>{formatDuration(item.totalSeconds)}</span>
                        </div>
                    ))}
                </div>
            )}
            {paged.totalPages > 1 ? (
                <div className="play-stats-pagination">
                    <button
                        type="button"
                        disabled={paged.page <= 1}
                        onClick={() => setPage(1)}
                    >
                        {t("settings.play_stats.first_page")}
                    </button>
                    <button
                        type="button"
                        disabled={paged.page <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                    >
                        {t("settings.play_stats.prev_page")}
                    </button>
                    <span className="play-stats-page-info">
                        {t("settings.play_stats.page_info", {
                            page: paged.page,
                            total: paged.totalPages,
                        })}
                    </span>
                    <button
                        type="button"
                        disabled={paged.page >= paged.totalPages}
                        onClick={() =>
                            setPage((p) => Math.min(paged.totalPages, p + 1))
                        }
                    >
                        {t("settings.play_stats.next_page")}
                    </button>
                    <button
                        type="button"
                        disabled={paged.page >= paged.totalPages}
                        onClick={() => setPage(paged.totalPages)}
                    >
                        {t("settings.play_stats.last_page")}
                    </button>
                </div>
            ) : null}

            <div className="play-stats-footer">
                <span className="play-stats-privacy">
                    {t("settings.play_stats.privacy_hint")}
                </span>
                <div
                    className="play-stats-clear"
                    role="button"
                    data-type="normalButton"
                    onClick={() => {
                        if (!confirming) {
                            setConfirming(true);
                            // 4 秒后自动复原，避免误触后一直处于确认态
                            setTimeout(() => setConfirming(false), 4000);
                            return;
                        }
                        clearPlayStats();
                        setConfirming(false);
                    }}
                >
                    {confirming
                        ? t("settings.play_stats.clear_confirm")
                        : t("settings.play_stats.clear")}
                </div>
            </div>
        </div>
    );
}
