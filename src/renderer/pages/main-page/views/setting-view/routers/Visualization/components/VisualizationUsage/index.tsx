import "./index.scss";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useVisualizationUsage } from "@renderer/core/visualization-usage";
import {
    DEFAULT_RECENT_DAYS,
    recentDailyUsage,
    summarizeUsage,
} from "@renderer/core/visualization-usage/pure";
import { formatDuration } from "@renderer/core/play-stats/pure";

/**
 * 可视化使用强度（只读展示）。
 *
 * 放在「可视化」设置分区底部：开关、效果选择、使用强度在同一处，
 * 不额外占一个侧边栏 tab。
 *
 * 隐私与副作用边界（刻意收窄）：
 * - 只订阅 useVisualizationUsage() 读 Store 快照，不调用任何写盘 / 埋点接口；
 * - 不提供「清空」按钮 —— 这份数据是 G4「用户是否常用可视化」的长期观测依据，
 *   清空会破坏时间序列；play-stats 的清空能力不适用于这里；
 * - 不碰音频链路，不订阅播放器事件；组件挂载 / 卸载零副作用。
 */
export default function VisualizationUsage() {
    const { t } = useTranslation();
    const data = useVisualizationUsage();

    // 与 play-stats 设置页一致：数据变化时重算，时间由这里注入（pure 模块不读时间源）
    const summary = useMemo(() => summarizeUsage(data, Date.now()), [data]);
    const recent = useMemo(
        () => recentDailyUsage(data, Date.now(), DEFAULT_RECENT_DAYS),
        [data],
    );

    // 档位文案全部用静态 key 调用 t()，让 verify:conventions 能机械校验三语齐全
    let levelLabel = "";
    let levelHint = "";
    switch (summary.level) {
        case "frequent":
            levelLabel = t("settings.visualization_usage.level_frequent");
            levelHint = t("settings.visualization_usage.hint_frequent");
            break;
        case "occasional":
            levelLabel = t("settings.visualization_usage.level_occasional");
            levelHint = t("settings.visualization_usage.hint_occasional");
            break;
        case "rare":
            levelLabel = t("settings.visualization_usage.level_rare");
            levelHint = t("settings.visualization_usage.hint_rare");
            break;
        default:
            levelLabel = t("settings.visualization_usage.level_never");
            levelHint = t("settings.visualization_usage.hint_never");
            break;
    }

    let lastUsed = "";
    if (summary.daysSinceLastUse < 0) {
        lastUsed = t("settings.visualization_usage.last_used_never");
    } else if (summary.daysSinceLastUse === 0) {
        lastUsed = t("settings.visualization_usage.last_used_today");
    } else if (summary.daysSinceLastUse === 1) {
        lastUsed = t("settings.visualization_usage.last_used_yesterday");
    } else {
        // 用 {{days}} 而非 count：避免 i18next 复数机制要求额外 *_plural key
        lastUsed = t("settings.visualization_usage.last_used_days_ago", {
            days: summary.daysSinceLastUse,
        });
    }

    const hasData = summary.totalSessions > 0;
    const totalDuration = formatDuration(
        Math.floor(summary.totalDurationMs / 1000),
    );

    return (
        <div className="setting-view--visualization-usage-container">
            <div className="viz-usage-title">
                {t("settings.visualization_usage.title")}
            </div>

            <div className="viz-usage-level">
                <span
                    className={`viz-usage-badge viz-usage-badge--${summary.level}`}
                >
                    {levelLabel}
                </span>
                <span className="viz-usage-hint">{levelHint}</span>
            </div>

            {hasData ? (
                <>
                    <div className="viz-usage-cards">
                        <div className="viz-usage-card">
                            <div className="viz-usage-card-label">
                                {t(
                                    "settings.visualization_usage.total_duration",
                                )}
                            </div>
                            <div className="viz-usage-card-value">
                                {totalDuration}
                            </div>
                        </div>
                        <div className="viz-usage-card">
                            <div className="viz-usage-card-label">
                                {t(
                                    "settings.visualization_usage.total_sessions",
                                )}
                            </div>
                            <div className="viz-usage-card-value">
                                {summary.totalSessions}
                            </div>
                        </div>
                        <div className="viz-usage-card">
                            <div className="viz-usage-card-label">
                                {t("settings.visualization_usage.active_days")}
                            </div>
                            <div className="viz-usage-card-value">
                                {summary.activeDays}
                            </div>
                        </div>
                        <div className="viz-usage-card">
                            <div className="viz-usage-card-label">
                                {t("settings.visualization_usage.last_used")}
                            </div>
                            <div className="viz-usage-card-value viz-usage-card-value--text">
                                {lastUsed}
                            </div>
                        </div>
                    </div>

                    <div className="viz-usage-recent">
                        <div className="viz-usage-recent-head">
                            <span>
                                {t(
                                    "settings.visualization_usage.recent_title",
                                    { days: DEFAULT_RECENT_DAYS },
                                )}
                            </span>
                            <span className="viz-usage-recent-range">
                                {recent[0]?.dayKey} ~ {recent[recent.length - 1]?.dayKey}
                            </span>
                        </div>
                        <div className="viz-usage-bars">
                            {recent.map((day) => (
                                <div
                                    className={`viz-usage-bar viz-usage-bar--${day.intensity}`}
                                    key={day.dayKey}
                                    title={`${day.dayKey} · ${formatDuration(
                                        Math.floor(day.durationMs / 1000),
                                    )} · ${t(
                                        "settings.visualization_usage.total_sessions",
                                    )} ${day.sessions}`}
                                ></div>
                            ))}
                        </div>
                    </div>
                </>
            ) : (
                <div className="viz-usage-empty">
                    {t("settings.visualization_usage.empty")}
                </div>
            )}

            <div className="viz-usage-privacy">
                {t("settings.visualization_usage.privacy_hint")}
            </div>
        </div>
    );
}
