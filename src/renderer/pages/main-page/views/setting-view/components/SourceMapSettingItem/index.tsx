/**
 * 「换源映射」设置项（自包含）。
 *
 * 换源映射表是「失效源 → 可用源」的持久化记录，作用是下次播同一首歌
 * 不用再走一遍「取源 → 探测 → 跨平台搜索」。
 *
 * 这张表**只增不减** —— 换源时只加边，不删边。时间久了会攒下不少
 * 指向已失效目标的僵尸映射（源修好了、条目被删、链末端下架）。
 *
 * 清理有三个触发点：
 * - **T1 启动时**：全量扫描，后台跑，不打扰用户；
 * - **T2 换源时**：只清受本次换源影响的链（见 source-map/index.ts）；
 * - **T3 本按钮**：用户主动触发全量清理，立刻写盘。
 *
 * 这里提供的是 T3 —— 一个可见、可控、能看到结果的入口。
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";

import { pruneSourceMap } from "@renderer/core/source-map/prune";
import { sourceMapSize } from "@renderer/core/source-map";

import "./index.scss";

export default function SourceMapSettingItem() {
    const { t } = useTranslation();
    const [pruning, setPruning] = useState(false);
    // 映射条数是内存态，清理后需要刷新显示
    const [size, setSize] = useState(() => sourceMapSize());

    const handlePrune = async () => {
        if (pruning) {
            return;
        }
        setPruning(true);
        try {
            const result = await pruneSourceMap();
            setSize(sourceMapSize());
            if (result.removed > 0) {
                toast.success(
                    t("settings.play_music.source_map_pruned", {
                        count: result.removed,
                    }),
                );
            } else {
                toast.info(t("settings.play_music.source_map_prune_none"));
            }
        } catch (e) {
            toast.error(
                t("settings.play_music.source_map_prune_failed", {
                    message: e instanceof Error ? e.message : String(e),
                }),
            );
        } finally {
            setPruning(false);
        }
    };

    return (
        <div className="setting-view--source-map-item">
            <div className="source-map-row">
                <span className="source-map-label">
                    {t("settings.play_music.source_map_label")}
                </span>
                <span className="source-map-count">
                    {t("settings.play_music.source_map_count", { count: size })}
                </span>
            </div>
            <div className="source-map-hint">
                {t("settings.play_music.source_map_hint")}
            </div>
            <div
                className="source-map-action"
                role="button"
                data-pruning={pruning ? "true" : "false"}
                onClick={handlePrune}
            >
                {pruning
                    ? t("settings.play_music.source_map_pruning")
                    : t("settings.play_music.source_map_prune")}
            </div>
        </div>
    );
}
