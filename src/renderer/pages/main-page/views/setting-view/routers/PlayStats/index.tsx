import "./index.scss";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";
import {
    clearPlayStats,
    rescanPlayStats,
    usePlayStats,
} from "@renderer/core/play-stats";
import { autoCorrectAllAndRescan } from "@renderer/core/music-meta/correct";
import { showModal } from "@renderer/components/Modal";
import {
    TOP_TRACKS_LIMIT,
    TOP_TRACKS_PAGE_SIZE,
    formatDuration,
    mergeEquivalentTracks,
    paginate,
    sortTracks,
    summarize,
    type MergeMode,
    type TrackSortKey,
    type IPeriodStat,
} from "@renderer/core/play-stats/pure";

interface IPeriodCard {
    key: string;
    label: string;
    value: IPeriodStat;
}

/** 表头列：null 表示不可排序 */
const columns: Array<{ key: TrackSortKey | null; labelKey: string }> = [
    { key: null, labelKey: "rank" },
    { key: "title", labelKey: "song" },
    { key: "artist", labelKey: "artist" },
    { key: "playCount", labelKey: "play_count" },
    { key: "totalSeconds", labelKey: "duration" },
];

/** 播放统计分区：概览 + 可排序/可合并的 Top 歌曲榜 + 清空（两步确认）。 */
export default function PlayStats() {
    const { t } = useTranslation();
    const stats = usePlayStats();
    const [confirming, setConfirming] = useState(false);
    const [rescanConfirming, setRescanConfirming] = useState(false);
    const [rescanning, setRescanning] = useState(false);
    const [page, setPage] = useState(1);
    const [sortKey, setSortKey] = useState<TrackSortKey>("playCount");
    const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
    const [mergeMode, setMergeMode] = useState<MergeMode>("off");

    const summary = summarize(stats, Date.now());
    const allTracks = Object.values(stats.tracks);
    // 合并只在内存里做展示层聚合，不改写持久化数据，关掉即可回到原口径
    const merged = mergeEquivalentTracks(allTracks, mergeMode);
    const ranked = sortTracks(merged, sortKey, sortDirection).slice(
        0,
        TOP_TRACKS_LIMIT,
    );
    const paged = paginate(ranked, page, TOP_TRACKS_PAGE_SIZE);
    const mergedGroups = merged.filter((item) => item.mergedCount > 1).length;
    const reducedCount = allTracks.length - merged.length;

    function handleSort(next: TrackSortKey) {
        if (next === sortKey) {
            setSortDirection((dir) => (dir === "asc" ? "desc" : "asc"));
        } else {
            setSortKey(next);
            setSortDirection(
                next === "title" || next === "artist" ? "asc" : "desc",
            );
        }
        setPage(1);
    }

    async function handleRescan() {
        if (rescanning) {
            return;
        }
        if (!rescanConfirming) {
            setRescanConfirming(true);
            setTimeout(() => setRescanConfirming(false), 4000);
            return;
        }
        setRescanConfirming(false);
        setRescanning(true);
        const loading = toast.info(t("settings.play_stats.rescan_running"), {
            autoClose: false,
            closeOnClick: false,
        });
        try {
            const { correct, rescan } = await autoCorrectAllAndRescan();
            toast.dismiss(loading);
            const base = {
                sheets: correct.sheets,
                unique: correct.uniqueTracks,
            };
            if (correct.pendingArtists?.length) {
                // 只提取到歌曲名的歌：汇总待选清单，一次弹窗批量选歌手
                showModal("ArtistCandidatePicker", {
                    entries: correct.pendingArtists,
                    onApplied: () => {
                        // 选定歌手后按新 meta 再刷新一次统计，让榜单名字与歌手一致
                        if (correct.pendingArtists?.length) {
                            rescanPlayStats();
                        }
                    },
                });
            }
            if (!correct.corrected) {
                if (!correct.pendingArtists?.length) {
                    toast.info(
                        t("settings.play_stats.rescan_no_change", base),
                    );
                }
                return;
            }
            toast.success(
                t("settings.play_stats.rescan_success", {
                    ...base,
                    count: correct.corrected,
                    titles: correct.titleCount,
                    artists: correct.artistCount,
                    merged: rescan?.mergedAway ?? 0,
                    renamed: rescan?.renamedCount ?? 0,
                }),
            );
        } catch (e) {
            toast.dismiss(loading);
            toast.error(
                t("settings.play_stats.rescan_fail", {
                    reason: e?.message ?? "",
                }),
            );
        } finally {
            setRescanning(false);
        }
    }

    let rescanLabel = t("settings.play_stats.rescan");
    if (rescanning) {
        rescanLabel = t("settings.play_stats.rescan_running");
    } else if (rescanConfirming) {
        rescanLabel = t("settings.play_stats.rescan_confirm");
    }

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

            <div className="play-stats-toolbar">
                <div className="play-stats-section-title">
                    {t("settings.play_stats.top_tracks")}
                </div>
                <div className="play-stats-merge">
                    <label htmlFor="play-stats-merge-mode">
                        {t("settings.play_stats.merge_mode")}
                    </label>
                    <select
                        id="play-stats-merge-mode"
                        value={mergeMode}
                        onChange={(evt) => {
                            setMergeMode(evt.target.value as MergeMode);
                            setPage(1);
                        }}
                    >
                        <option value="off">
                            {t("settings.play_stats.merge_off")}
                        </option>
                        <option value="normalize">
                            {t("settings.play_stats.merge_normalize")}
                        </option>
                        <option value="aggressive">
                            {t("settings.play_stats.merge_aggressive")}
                        </option>
                    </select>
                </div>
            </div>
            <div className="play-stats-hints">
                <span>{t("settings.play_stats.sort_hint")}</span>
                {mergeMode !== "off" ? (
                    <span>
                        {t("settings.play_stats.merge_info", {
                            groups: mergedGroups,
                            count: reducedCount,
                        })}
                    </span>
                ) : null}
            </div>
            {ranked.length === 0 ? (
                <div className="play-stats-empty">
                    {t("settings.play_stats.top_empty")}
                </div>
            ) : (
                <div className="play-stats-table">
                    <div className="play-stats-row play-stats-row--head">
                        {columns.map((col) =>
                            col.key ? (
                                <button
                                    type="button"
                                    className={`play-stats-sort${
                                        sortKey === col.key
                                            ? " play-stats-sort--active"
                                            : ""
                                    }`}
                                    key={col.key}
                                    onClick={() => handleSort(col.key as TrackSortKey)}
                                >
                                    {t(`settings.play_stats.${col.labelKey}`)}
                                    {sortKey === col.key
                                        ? sortDirection === "asc"
                                            ? " ↑"
                                            : " ↓"
                                        : ""}
                                </button>
                            ) : (
                                <span key="rank">
                                    {t(`settings.play_stats.${col.labelKey}`)}
                                </span>
                            ),
                        )}
                    </div>
                    {paged.items.map((item, index) => (
                        <div
                            className="play-stats-row"
                            key={`${item.platform}:${item.id}`}
                        >
                            <span>{(paged.page - 1) * TOP_TRACKS_PAGE_SIZE + index + 1}</span>
                            <span className="play-stats-cell-song">
                                {item.title || item.id}
                                {item.mergedCount > 1 ? (
                                    <span
                                        className="play-stats-merged-badge"
                                        title={t("settings.play_stats.merge_sources", {
                                            count: item.mergedCount,
                                        })}
                                    >
                                        +{item.mergedCount - 1}
                                    </span>
                                ) : null}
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
                    className={`play-stats-rescan${
                        rescanConfirming ? " play-stats-rescan--confirm" : ""
                    }`}
                    role="button"
                    data-type="normalButton"
                    aria-busy={rescanning}
                    onClick={() => {
                        void handleRescan();
                    }}
                >
                    {rescanLabel}
                </div>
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
