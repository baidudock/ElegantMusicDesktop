import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";
import Base from "../Base";
import { hideModal } from "../..";
import "./index.scss";
import { useAbLoop } from "@renderer/core/ab-loop";
import {
    canExportRange,
    exportSpan,
    formatBytes,
} from "@renderer/core/ab-loop/export.pure";
import {
    exportAbSegment,
    type AbExportStage,
} from "@renderer/core/ab-loop/exporter";
import { shellUtil } from "@shared/utils/renderer";
import classNames from "@/renderer/utils/classnames";

/**
 * AB 片段导出。
 *
 * 只做两件事：把当前 AB 区间存成音频文件，并把过程与结果告诉用户。
 * 实际的取字节与裁剪在 core/ab-loop/exporter.ts，
 * 判定逻辑在 export.pure.ts。
 */
export default function AbLoopExport() {
    const { t } = useTranslation();
    const ab = useAbLoop();
    const [stage, setStage] = useState<AbExportStage>("idle");
    const [loaded, setLoaded] = useState(0);
    const [total, setTotal] = useState(0);
    const [error, setError] = useState<string | null>(null);
    const [savedPath, setSavedPath] = useState<string | null>(null);
    const runningRef = useRef(false);

    const range = { a: ab.a, b: ab.b };
    const span = exportSpan(range);
    const check = canExportRange(range);
    const busy = stage !== "idle" && stage !== "done" && stage !== "error";

    // 切歌导致 A/B 失效时，区间不再合法 —— 关掉面板并给出提示
    useEffect(() => {
        if (!check.ok && stage === "idle") {
            setError(t("music_bar.ab_export_no_range"));
        }
    }, [check.ok, stage, t]);

    async function startExport() {
        if (runningRef.current) {
            return;
        }
        runningRef.current = true;
        setError(null);
        setSavedPath(null);
        setStage("preparing");
        setLoaded(0);
        setTotal(0);

        // 用**当下**的区间发起导出，而不是渲染时捕获的那一份 ——
        // 导出过程中切歌会让 A/B 失效，这时导出的必须是当前真实区间。
        const result = await exportAbSegment(
            { a: ab.a, b: ab.b },
            {
                onProgress: (progress) => {
                    setStage(progress.stage);
                    setLoaded(progress.loaded);
                    setTotal(progress.total);
                },
            },
        );

        runningRef.current = false;

        if (result.ok) {
            setStage("done");
            setSavedPath(result.filePath ?? null);
            toast.success(t("music_bar.ab_export_success"));
        } else if (result.reason === "canceled") {
            // 用户自己取消保存对话框，不算失败
            setStage("idle");
        } else {
            setStage("error");
            const reasonKey = result.reason
                ? `music_bar.ab_export_fail_${result.reason}`
                : "music_bar.ab_export_fail";
            const translated = t(reasonKey);
            setError(
                translated === reasonKey
                    ? t("music_bar.ab_export_fail")
                    : translated,
            );
            toast.error(t("music_bar.ab_export_fail"));
        }
    }

    function progressText(): string {
        if (stage === "preparing") {
            return t("music_bar.ab_export_stage_preparing");
        }
        if (stage === "fetching") {
            return total > 0
                ? t("music_bar.ab_export_stage_fetching", {
                    loaded: formatBytes(loaded),
                    total: formatBytes(total),
                })
                : t("music_bar.ab_export_stage_fetching_undetermined");
        }
        if (stage === "writing") {
            return t("music_bar.ab_export_stage_writing", {
                size: formatBytes(loaded),
            });
        }
        return "";
    }

    return (
        <Base withBlur={false} defaultClose>
            <div className="modal--ab-export shadow backdrop-color">
                <Base.Header>{t("music_bar.ab_export_title")}</Base.Header>

                <div className="ab-export-summary">
                    <span>
                        {t("music_bar.ab_export_range")}：
                        {ab.a.toFixed(2)}s → {ab.b.toFixed(2)}s
                    </span>
                    <span>
                        {t("music_bar.ab_export_span")}：{span.toFixed(2)}s
                    </span>
                </div>

                <div className="ab-export-hint">
                    {t("music_bar.ab_export_hint")}
                </div>

                {busy ? (
                    <div className="ab-export-progress">{progressText()}</div>
                ) : null}

                {error ? <div className="ab-export-error">{error}</div> : null}

                {savedPath ? (
                    <div className="ab-export-saved">
                        <span className="ab-export-saved-path">{savedPath}</span>
                        <div
                            role="button"
                            className="ab-export-reveal opacity-button"
                            onClick={() => {
                                shellUtil.showItemInFolder(savedPath);
                            }}
                        >
                            {t("music_bar.ab_export_show_in_folder")}
                        </div>
                    </div>
                ) : null}

                <div className="ab-export-actions">
                    <div
                        role="button"
                        className="ab-export-action opacity-button"
                        onClick={() => hideModal()}
                    >
                        {t("common.close")}
                    </div>
                    <div
                        role="button"
                        className={classNames([
                            "ab-export-action",
                            "primary",
                            "opacity-button",
                        ])}
                        data-disabled={!check.ok || busy}
                        onClick={() => {
                            if (check.ok && !busy) {
                                startExport();
                            }
                        }}
                    >
                        {busy
                            ? t("music_bar.ab_export_in_progress")
                            : t("music_bar.ab_export_action")}
                    </div>
                </div>
            </div>
        </Base>
    );
}
