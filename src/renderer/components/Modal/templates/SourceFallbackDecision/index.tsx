import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import Base from "../Base";
import DraggableWindow from "../Base/DraggableWindow";
import "./index.scss";
import albumImg from "@/assets/imgs/album-cover.jpg";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import PluginManager from "@shared/plugin-manager/renderer";
import { hideModal } from "../..";
import { getMediaPrimaryKey } from "@/common/media-util";
import {
    resolveSourceDecision,
    type ISourceCandidate,
} from "@renderer/core/source-fallback/same-song-guard";

interface IProps {
    /** 播不出来的原曲 */
    original?: IMusic.IMusicItem;
    /** 待用户决定的候选 */
    candidates?: ISourceCandidate[];
}

function formatDuration(duration?: number | null) {
    if (!duration || !isFinite(duration)) {
        return null;
    }
    const minutes = Math.floor(duration / 60);
    const seconds = Math.floor(duration % 60);
    return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

/**
 * 换源时的人工决策弹窗。
 *
 * 触发场景：当前源播不出来 → 自动跨平台搜索 → 搜到的候选**很可能不是同一首歌**
 * （同名歌、翻唱、改编）。这种情况不能自动换 ——
 * 换了之后原歌曲的歌名、歌手、专辑会被整体替代且不可逆。
 *
 * 所以这里把「接近但不确定」的候选列出来，让用户自己挑。
 * 候选的判定结论与说明一并显示，用户能看出系统为什么拿不准。
 */
export default function SourceFallbackDecision(props: IProps) {
    const { original, candidates } = props;
    const { t } = useTranslation();
    const list = Array.isArray(candidates) ? candidates : [];

    // 弹窗被外部关闭（点遮罩、按 ESC）时也要回传「不换」，否则等待方会一直挂着
    useEffect(() => {
        return () => {
            resolveSourceDecision(null);
        };
    }, []);

    const choose = (item: IMusic.IMusicItem) => {
        hideModal();
        resolveSourceDecision(item);
    };

    const cancel = () => {
        hideModal();
        resolveSourceDecision(null);
    };

    return (
        <Base defaultClose withBlur={false}>
            <DraggableWindow
                className="modal--source-decision-container shadow backdrop-color"
                defaultWidth={560}
                defaultHeight={480}
                minWidth={380}
                minHeight={280}
            >
                <Base.Header>
                    <div className="header-title">
                        {t("modal.source_decision_title")}
                    </div>
                </Base.Header>
                <div className="source-decision-subtitle">
                    {t("modal.source_decision_hint")}
                </div>
                <div className="source-decision-original">
                    <span className="label">
                        {t("modal.source_decision_original")}
                    </span>
                    <span className="value">
                        {original?.title ?? "-"}
                        {original?.artist ? ` - ${original.artist}` : ""}
                    </span>
                </div>
                <div className="source-decision-body">
                    {list.length ? (
                        list.map((candidate) => {
                            const duration = formatDuration(
                                candidate.musicItem.duration,
                            );
                            return (
                                <div
                                    className="source-decision-item"
                                    key={getMediaPrimaryKey(
                                        candidate.musicItem,
                                    )}
                                    role="button"
                                    onClick={() => {
                                        choose(candidate.musicItem);
                                    }}
                                >
                                    <img
                                        src={candidate.musicItem.artwork ?? albumImg}
                                        onError={setFallbackAlbum}
                                    ></img>
                                    <div className="candidate-info">
                                        <div className="title">
                                            {candidate.musicItem.title}
                                        </div>
                                        <div className="artist">
                                            {candidate.musicItem.artist || "-"}
                                        </div>
                                        <div className="reason">
                                            {candidate.reason}
                                        </div>
                                    </div>
                                    <div className="candidate-tags">
                                        <div className="source-tag">
                                            {PluginManager.getPluginDisplayName(
                                                candidate.musicItem.platform,
                                            ) ??
                                                candidate.musicItem.platform}
                                        </div>
                                        {duration ? (
                                            <div className="duration">
                                                {duration}
                                            </div>
                                        ) : null}
                                    </div>
                                </div>
                            );
                        })
                    ) : (
                        <div className="source-decision-empty">
                            {t("modal.source_decision_empty")}
                        </div>
                    )}
                </div>
                <div className="source-decision-footer">
                    <div
                        className="source-decision-cancel"
                        role="button"
                        onClick={cancel}
                    >
                        {t("modal.source_decision_cancel")}
                    </div>
                </div>
            </DraggableWindow>
        </Base>
    );
}
