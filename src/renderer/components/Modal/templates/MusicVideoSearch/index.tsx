import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Base from "../Base";
import DraggableWindow from "../Base/DraggableWindow";
import "./index.scss";
import Loading from "@/renderer/components/Loading";
import Empty from "@/renderer/components/Empty";
import albumImg from "@/assets/imgs/album-cover.jpg";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import PluginManager, { useSupportedPlugin } from "@shared/plugin-manager/renderer";
import { hideModal } from "../..";
import { showMVPlayer } from "../MVPlayer/store";
import { getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import { applyMusicMeta } from "@/renderer/core/music-meta";
import { clearMusicMv, setMusicMv, useMusicMv } from "@renderer/core/music-mv";
import { getSongForMvMatch, searchMvCandidates } from "@renderer/core/mv-match";
import { rankMvCandidates } from "@renderer/core/mv-match/pure.ts";
import { getSearchKeyFor } from "@renderer/core/search-key";
import trackPlayer from "@renderer/core/track-player";
import SvgAsset from "@/renderer/components/SvgAsset";

interface IProps {
    musicItem?: IMusic.IMusicItem;
    /** 自动匹配低置信度时带过来的候选，省掉一次重复检索 */
    initialItems?: IMusic.IMusicItem[];
    /** 由自动匹配流程打开：显示「请手动选择」提示 */
    autoMatchHint?: boolean;
}

function formatDuration(duration?: number | null) {
    if (!duration || !isFinite(duration)) {
        return null;
    }
    const minutes = Math.floor(duration / 60);
    const seconds = Math.floor(duration % 60);
    return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export default function MusicVideoSearch(props: IProps) {
    const { musicItem, initialItems, autoMatchHint } = props;
    const { t } = useTranslation();
    /** 展示用：套用用户手动改过的信息，插件调用仍用原始条目 */
    const displayItem = useMemo(
        () => (musicItem ? applyMusicMeta(musicItem) : null),
        [musicItem?.platform, musicItem?.id],
    );

    const [loading, setLoading] = useState(true);
    const [items, setItems] = useState<IMusic.IMusicItem[]>([]);
    const [emptyText, setEmptyText] = useState<string | null>(null);
    /** 输入框里的实时内容 */
    const [keyword, setKeyword] = useState("");
    /** 已经提交去检索的关键词，null 表示用默认的检索方式 */
    const [submittedKeyword, setSubmittedKeyword] = useState<string | null>(
        null,
    );
    /**
     * 提交次数：每次点搜索都 +1。
     *
     * 只靠 submittedKeyword 触发检索是不够的 —— 关键词与默认关键词相同时
     * submittedKeyword 仍是 null，状态没变化，effect 不会重跑，
     * 结果就是「点搜索按钮没反应」。用计数器强制重跑。
     */
    const [searchSeq, setSearchSeq] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    /** initialItems 只吃一次，之后换关键词就走真实检索 */
    const initialAppliedRef = useRef(false);

    /**
     * 默认检索词：走统一搜索键出口 —— 语料库投票优先，失败降级到启发式提取。
     *
     * 以前这里是 `[title, artist].join(" ")` 的裸拼接：
     * 歌名带「(Live版)」「【无损音质】」时，插件拿到什么就搜什么，结果很杂。
     */
    const defaultKeyword = useMemo(() => {
        if (!musicItem) {
            return "";
        }
        return getSearchKeyFor(musicItem).keyword;
    }, [musicItem?.platform, musicItem?.id]);

    // 换了曲子就把关键词重置回默认的
    useEffect(() => {
        setKeyword(defaultKeyword);
        setSubmittedKeyword(null);
        initialAppliedRef.current = false;
    }, [defaultKeyword]);

    const plugins = useSupportedPlugin("getMusicVideoCandidates");
    // useSupportedPlugin 每次渲染都会返回新数组，取哈希串做依赖才不会反复触发
    const pluginKey = useMemo(
        () => plugins.map((item) => item.hash).join("|"),
        [plugins],
    );

    /** 这首歌已经挑过的 MV */
    const mvMap = useMusicMv();
    const boundMv = musicItem ? mvMap[getMediaPrimaryKey(musicItem)] : undefined;

    /** 匹配用的歌曲信息（含用户改过的名字与实测时长） */
    const song = useMemo(
        () => (musicItem ? getSongForMvMatch(musicItem) : null),
        [musicItem?.platform, musicItem?.id],
    );
    /** 候选按匹配度排序，并附上分数，供人工改选时参考 */
    const ranked = useMemo(
        () => rankMvCandidates(song ?? {}, items),
        [song, items],
    );

    useEffect(() => {
        let canceled = false;
        const target = musicItem;
        if (!target) {
            setLoading(false);
            setItems([]);
            return;
        }
        setLoading(true);
        setItems([]);
        setEmptyText(null);
        // 自动匹配低置信度时直接用算好的候选，别再让插件搜一遍；
        // 用户自己点过搜索之后就不再走这条捷径，一律真实检索。
        if (
            !initialAppliedRef.current &&
            searchSeq === 0 &&
            submittedKeyword === null &&
            initialItems?.length
        ) {
            initialAppliedRef.current = true;
            setLoading(false);
            setItems(initialItems);
            return;
        }
        (async () => {
            const result = await searchMvCandidates(
                target,
                submittedKeyword?.trim() || undefined,
            );
            if (canceled) {
                return;
            }
            setLoading(false);
            setItems(result.items);
            if (!result.items.length) {
                setEmptyText(
                    result.pluginCount
                        ? t("modal.music_video_search_empty")
                        : t("modal.music_video_search_unsupported"),
                );
            }
        })();
        return () => {
            canceled = true;
        };
    }, [musicItem?.platform, musicItem?.id, pluginKey, submittedKeyword, searchSeq]);

    const submitKeyword = () => {
        const value = keyword.trim();
        if (!value) {
            return;
        }
        // 跟默认检索词一样就按默认方式来，让插件自己组关键词
        setSubmittedKeyword(value === defaultKeyword ? null : value);
        // 无条件 +1：关键词与默认相同时 submittedKeyword 不会变，
        // 没有这个计数器就点不动搜索按钮。
        setSearchSeq((seq) => seq + 1);
    };

    return (
        <Base withBlur={false}>
            <DraggableWindow
                className="modal--music-video-search-container shadow backdrop-color"
                defaultWidth={600}
                defaultHeight={560}
                minWidth={420}
                minHeight={320}
            >
                <Base.Header
                    extra={
                        <div className="video-search-keyword">
                            <input
                                ref={inputRef}
                                className="video-search-input"
                                type="text"
                                placeholder={t("modal.music_video_search_keyword")}
                                value={keyword}
                                onChange={(e) => {
                                    setKeyword(e.target.value);
                                }}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                        submitKeyword();
                                    }
                                }}
                            ></input>
                            <div
                                className="video-search-btn"
                                role="button"
                                title={t("modal.music_video_search")}
                                onClick={submitKeyword}
                            >
                                <SvgAsset iconName="magnifying-glass"></SvgAsset>
                            </div>
                        </div>
                    }
                >
                    <div className="header-title">
                        {t("modal.music_video_search")}
                    </div>
                </Base.Header>
                <div className="video-search-subtitle">
                    <span className="subtitle-text">
                        {displayItem?.title} - {displayItem?.artist}
                    </span>
                    {boundMv && musicItem ? (
                        <span
                            className="subtitle-clear"
                            role="button"
                            onClick={() => {
                                clearMusicMv(musicItem).catch(console.error);
                            }}
                        >
                            {t("modal.music_video_search_clear")}
                        </span>
                    ) : null}
                </div>
                {autoMatchHint ? (
                    <div className="video-search-hint">
                        {t("modal.music_video_search_auto_match_low")} ·{" "}
                        {t("modal.music_video_search_sorted")}
                    </div>
                ) : null}
                <div className="video-search-body">
                    {loading ? (
                        <Loading></Loading>
                    ) : ranked.length ? (
                        ranked.map(({ item, score }, index) => {
                            const duration = formatDuration(item.duration);
                            const isBound =
                                !!boundMv &&
                                getMediaPrimaryKey(boundMv) ===
                                    getMediaPrimaryKey(item);
                            return (
                                <div
                                    className="video-item"
                                    key={getMediaPrimaryKey(item)}
                                    role="button"
                                    onClick={() => {
                                        // 画面是这首的 MV，音频也得是它，否则音画对不上
                                        if (
                                            musicItem &&
                                            !isSameMedia(
                                                trackPlayer.currentMusic,
                                                musicItem,
                                            )
                                        ) {
                                            trackPlayer.playMusic(musicItem);
                                        }
                                        // 记住挑过的 MV（人工改选会覆盖自动匹配结果）
                                        if (musicItem) {
                                            setMusicMv(musicItem, item).catch(
                                                console.error,
                                            );
                                        }
                                        hideModal();
                                        showMVPlayer({
                                            musicItem,
                                            videoItem: item,
                                        });
                                    }}
                                >
                                    <img
                                        src={item.artwork ?? albumImg}
                                        onError={setFallbackAlbum}
                                    ></img>
                                    <div className="video-info">
                                        <div className="title">{item.title}</div>
                                        <div className="artist">
                                            {item.artist || "-"}
                                            {item.album ? ` · ${item.album}` : ""}
                                        </div>
                                    </div>
                                    <div className="video-tags">
                                        {index === 0 && score.confident ? (
                                            <div className="recommended-tag">
                                                {t(
                                                    "modal.music_video_search_recommended",
                                                )}
                                            </div>
                                        ) : null}
                                        <div className="match-score-tag">
                                            {t(
                                                "modal.music_video_search_match_score",
                                                {
                                                    score: Math.round(
                                                        score.score * 100,
                                                    ),
                                                },
                                            )}
                                        </div>
                                        {item.isOfficialMv ? (
                                            <div className="official-tag">
                                                {t(
                                                    "modal.music_video_search_official",
                                                )}
                                            </div>
                                        ) : null}
                                        {isBound ? (
                                            <div className="in-use-tag">
                                                {t(
                                                    "modal.music_video_search_in_use",
                                                )}
                                            </div>
                                        ) : null}
                                        <div className="source-tag">
                                            {PluginManager.getPluginDisplayName(
                                                item.platform,
                                            )}
                                        </div>
                                        {duration ? (
                                            <div className="duration">{duration}</div>
                                        ) : null}
                                    </div>
                                </div>
                            );
                        })
                    ) : (
                        <div className="video-search-empty">
                            <Empty></Empty>
                            <div className="empty-text">
                                {emptyText ??
                                    t("modal.music_video_search_empty")}
                            </div>
                        </div>
                    )}
                </div>
            </DraggableWindow>
        </Base>
    );
}
