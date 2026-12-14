import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";
import Base from "../Base";
import { hideModal } from "../..";
import "./index.scss";
import {
    applyArtistChoices,
    type IPendingArtistChoice,
} from "@/renderer/core/music-meta/correct";
import { searchOnlineArtistCandidates } from "@/renderer/core/music-meta/artist-candidates";
import { mergeArtistCandidates } from "@/renderer/core/music-meta/artist-candidates.pure.ts";

interface IProps {
    /** 只提取到歌曲名、需要用户选歌手的条目 */
    entries?: IPendingArtistChoice[];
    /** 应用歌手之后的可选回调（例如全库矫正后需要按新歌手重新统计） */
    onApplied?: (count: number) => void | Promise<void>;
}

interface ISelection {
    /** 从候选里点选的歌手 */
    selected: string;
    /** 手动输入的歌手（优先于候选） */
    manual: string;
}

/** 在线候选一次最多并发问多少个条目，避免弹窗一打开把插件打爆 */
const ONLINE_SEARCH_CONCURRENCY = 3;

/**
 * 歌手候选选择器：自动矫正只提取到歌名时弹出。
 * 每首待选歌曲一行：候选歌手（本地同步给出，在线异步补齐）+ 手动输入 + 暂不填写。
 */
export default function ArtistCandidatePicker(props: IProps) {
    const entries = Array.isArray(props.entries) ? props.entries : [];
    const { t } = useTranslation();
    const [selections, setSelections] = useState<ISelection[]>(() =>
        entries.map(() => ({ selected: "", manual: "" })),
    );
    const [onlineCandidates, setOnlineCandidates] = useState<string[][]>(() =>
        entries.map(() => []),
    );
    const [searching, setSearching] = useState<boolean[]>(() =>
        entries.map(() => true),
    );
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let cancelled = false;
        let cursor = 0;
        const tasks = entries.map((entry, index) => async () => {
            let names: string[] = [];
            try {
                names = await searchOnlineArtistCandidates(entry.title);
            } catch {
                names = [];
            }
            if (cancelled) {
                return;
            }
            setOnlineCandidates((prev) => {
                const next = prev.slice();
                next[index] = names;
                return next;
            });
            setSearching((prev) => {
                const next = prev.slice();
                next[index] = false;
                return next;
            });
        });
        const workerCount = Math.min(ONLINE_SEARCH_CONCURRENCY, tasks.length);
        const workers = Array.from({ length: workerCount }, async () => {
            while (cursor < tasks.length) {
                const current = cursor;
                cursor += 1;
                await tasks[current]();
            }
        });
        void Promise.all(workers);
        return () => {
            cancelled = true;
        };
        // 仅首次挂载时联网取在线候选
    }, []);

    function updateSelection(index: number, patch: Partial<ISelection>) {
        setSelections((prev) => {
            const next = prev.slice();
            next[index] = { ...next[index], ...patch };
            return next;
        });
    }

    async function onConfirm() {
        if (saving) {
            return;
        }
        const choices = entries.flatMap((entry, index) => {
            const selection = selections[index];
            const value =
                selection?.manual.trim() || selection?.selected.trim() || "";
            if (!value) {
                // 暂不填写：不写盘（噪声歌手已在矫正阶段清空）
                return [];
            }
            return [
                {
                    musicItem: entry.musicItem,
                    override: { ...entry.baseOverride, artist: value },
                },
            ];
        });
        if (!choices.length) {
            hideModal();
            return;
        }
        setSaving(true);
        try {
            await applyArtistChoices(choices);
            try {
                await props.onApplied?.(choices.length);
            } catch {
                // 后续回调失败不影响已写入的歌手
            }
            toast.success(
                t("modal.artist_candidate_saved", { count: choices.length }),
            );
            hideModal();
        } catch (e) {
            toast.error(
                t("modal.artist_candidate_save_fail", {
                    reason: e?.message ?? "",
                }),
            );
        } finally {
            setSaving(false);
        }
    }

    if (!entries.length) {
        return null;
    }

    return (
        <Base defaultClose withBlur={false}>
            <div className="modal--artist-candidate-container shadow backdrop-color">
                <Base.Header>
                    <div className="header-title">
                        {t("modal.artist_candidate_title")}
                    </div>
                    <div className="header-subtitle">
                        {t("modal.artist_candidate_subtitle", {
                            count: entries.length,
                        })}
                    </div>
                </Base.Header>
                <div className="artist-candidate-body">
                    {entries.map((entry, index) => {
                        const selection = selections[index] ?? {
                            selected: "",
                            manual: "",
                        };
                        const candidates = mergeArtistCandidates(
                            entry.localCandidates ?? [],
                            onlineCandidates[index] ?? [],
                        );
                        const isLoading = searching[index];
                        const noCandidates = !isLoading && !candidates.length;
                        return (
                            <div
                                className="artist-candidate-item"
                                key={`${entry.musicItem.platform}-${entry.musicItem.id}-${index}`}
                                data-index={index}
                            >
                                <div className="item-title">{entry.title}</div>
                                <div className="item-current">
                                    {entry.artist
                                        ? t("modal.artist_candidate_current", {
                                            artist: entry.artist,
                                        })
                                        : t("modal.artist_candidate_no_artist")}
                                </div>
                                <div className="item-candidates">
                                    {candidates.map((name) => (
                                        <button
                                            type="button"
                                            key={name}
                                            className="candidate-chip"
                                            data-selected={
                                                selection.selected === name &&
                                                !selection.manual.trim()
                                            }
                                            onClick={() => {
                                                updateSelection(index, {
                                                    selected: name,
                                                    manual: "",
                                                });
                                            }}
                                        >
                                            {name}
                                        </button>
                                    ))}
                                    {isLoading ? (
                                        <span className="candidate-hint">
                                            {t(
                                                "modal.artist_candidate_searching",
                                            )}
                                        </span>
                                    ) : null}
                                    {noCandidates ? (
                                        <span className="candidate-hint">
                                            {t(
                                                "modal.artist_candidate_no_candidates",
                                            )}
                                        </span>
                                    ) : null}
                                </div>
                                <div className="item-manual">
                                    <input
                                        value={selection.manual}
                                        placeholder={t(
                                            "modal.artist_candidate_manual_placeholder",
                                        )}
                                        onChange={(e) => {
                                            updateSelection(index, {
                                                manual: e.target.value,
                                                selected: "",
                                            });
                                        }}
                                    />
                                    <button
                                        type="button"
                                        className="skip-button"
                                        data-selected={
                                            !selection.selected &&
                                            !selection.manual.trim()
                                        }
                                        onClick={() => {
                                            updateSelection(index, {
                                                selected: "",
                                                manual: "",
                                            });
                                        }}
                                    >
                                        {t("modal.artist_candidate_skip")}
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                </div>
                <div className="artist-candidate-operation">
                    <div
                        role="button"
                        className="cancel-button"
                        onClick={hideModal}
                    >
                        {t("common.cancel")}
                    </div>
                    <div
                        role="button"
                        data-type="primaryButton"
                        data-disabled={saving}
                        onClick={() => {
                            void onConfirm();
                        }}
                    >
                        {t("common.confirm")}
                    </div>
                </div>
            </div>
        </Base>
    );
}
