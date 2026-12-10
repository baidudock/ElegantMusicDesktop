import MusicList from "@/renderer/components/MusicList";
import "./index.scss";
import SvgAsset from "@/renderer/components/SvgAsset";
import { ReactNode, useEffect, useState, useTransition } from "react";
import Condition from "@/renderer/components/Condition";
import Loading from "@/renderer/components/Loading";
import trackPlayer from "@renderer/core/track-player";
import { showModal } from "@/renderer/components/Modal";
import { RequestStateCode, localPluginName } from "@/common/constant";
import { offsetHeightStore } from "../../store";
import MusicSheet from "@/renderer/core/music-sheet";
import AppConfig from "@shared/app-config/renderer";
import { useTranslation } from "react-i18next";
import { applyMusicMeta, useMusicMeta } from "@/renderer/core/music-meta";
import {
    getTrackableSheetId,
    markMusicOriginSheet,
} from "@renderer/core/music-locate";
import { showContextMenu } from "@/renderer/components/ContextMenu";
import { toast } from "react-toastify";
import { playSubset } from "@renderer/core/playlist-subset";
import {
    clampSubsetSize,
    type SubsetStrategy,
} from "@renderer/core/playlist-subset/pure";

interface IProps {
    musicSheet: IMusic.IMusicSheetItem;
    musicList: IMusic.IMusicItem[];
    state?: RequestStateCode;
    onLoadMore?: () => void;
    options?: ReactNode;
}
export default function Body(props: IProps) {
    const { musicList = [], musicSheet, state, onLoadMore, options } = props;

    const [inputSearch, setInputSearch] = useState("");
    const [filterMusicList, setFilterMusicList] = useState<
    IMusic.IMusicItem[] | null
    >(null);
    const [isPending, startTransition] = useTransition();
    const { t } = useTranslation();
    const musicMeta = useMusicMeta();

    useEffect(() => {
        if (inputSearch.trim() === "") {
            setFilterMusicList(null);
        } else {
            startTransition(() => {
                const caseSensitive = AppConfig.getConfig(
                    "playMusic.caseSensitiveInSearch",
                );
                const searchText = inputSearch.toLocaleLowerCase();
                // 匹配的是用户改过的信息，但留在列表里的仍是原始条目
                setFilterMusicList(
                    musicList.filter((item) => {
                        const effective = applyMusicMeta(item);
                        if (caseSensitive) {
                            return (
                                effective.title?.includes(inputSearch) ||
                                effective.artist?.includes(inputSearch) ||
                                effective.album?.includes(inputSearch)
                            );
                        }
                        return (
                            effective.title?.toLocaleLowerCase()?.includes(searchText) ||
                            effective.artist?.toLocaleLowerCase()?.includes(searchText) ||
                            effective.album?.toLocaleLowerCase()?.includes(searchText)
                        );
                    }),
                );
            });
        }
    }, [inputSearch, musicMeta]);

    useEffect(() => {
        setInputSearch("");
    }, [musicSheet?.id]);

    return (
        <div className="music-sheetlike-view--body-container">
            <div className="operations">
                <div className="buttons">
                    <div
                        role="button"
                        className="option-button"
                        data-disabled={!musicList?.length}
                        data-type="primaryButton"
                        title={t("music_sheet_like_view.play_all")}
                        onClick={() => {
                            if (musicList.length) {
                                // 整张歌单进队列，队列里的每一首都记成
                                // 「从这张歌单打开的」
                                markMusicOriginSheet(
                                    getTrackableSheetId(musicSheet),
                                    musicList,
                                );
                                trackPlayer.playMusicWithReplaceQueue(musicList);
                            }
                        }}
                    >
                        <SvgAsset iconName="play"></SvgAsset>
                        <span>{t("music_sheet_like_view.play_all")}</span>
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={!(filterMusicList ?? musicList).length}
                        className="random-subset option-button"
                        title={t("music_sheet_like_view.random_subset")}
                        onClick={(evt) => {
                            // ContextMenu 在 window 上挂了全局 click 监听器：任何 click
                            // 都会关闭菜单。本按钮是全仓唯一用 onClick（左键）打开菜单的
                            // 入口（其余都是 onContextMenu 右键，不冒泡 click）——不阻止
                            // 冒泡的话，菜单刚打开就被同一次 click 关掉，表现为"点了没反应"。
                            evt.stopPropagation();

                            // 抽样源取当前可见列表：搜索后点「随机子集」
                            // 应基于搜索结果，而不是无视搜索框从全歌单抽。
                            const source = filterMusicList ?? musicList;
                            if (!source.length) {
                                return;
                            }
                            const size = clampSubsetSize(
                                AppConfig.getConfig(
                                    "playMusic.randomSubsetSize",
                                ),
                            );
                            const run = (strategy: SubsetStrategy) => {
                                const count = playSubset(
                                    source,
                                    musicSheet,
                                    strategy,
                                );
                                if (count === 0) {
                                    toast.info(
                                        t("music_sheet_like_view.subset_empty"),
                                    );
                                } else {
                                    toast.success(
                                        t(
                                            "music_sheet_like_view.subset_toast",
                                            { count },
                                        ),
                                    );
                                }
                            };
                            showContextMenu({
                                x: evt.clientX,
                                y: evt.clientY,
                                menuItems: [
                                    {
                                        icon: "shuffle",
                                        title: t(
                                            "music_sheet_like_view.subset_random",
                                            { size },
                                        ),
                                        onClick: () => run("random"),
                                    },
                                    {
                                        icon: "musical-note",
                                        title: t(
                                            "music_sheet_like_view.subset_by_artist",
                                            { size },
                                        ),
                                        onClick: () => run("byArtist"),
                                    },
                                    {
                                        icon: "heart",
                                        title: t(
                                            "music_sheet_like_view.subset_favorite",
                                            { size },
                                        ),
                                        onClick: () => run("favorite"),
                                    },
                                ],
                            });
                        }}
                    >
                        <SvgAsset iconName="shuffle"></SvgAsset>
                        <span>
                            {t("music_sheet_like_view.random_subset")}
                        </span>
                    </div>
                    <div
                        role="button"
                        data-type="normalButton"
                        data-disabled={!musicList?.length}
                        className="add-to-sheet option-button"
                        title={t("music_sheet_like_view.add_to_sheet")}
                        onClick={() => {
                            showModal("AddMusicToSheet", {
                                musicItems: musicList,
                            });
                        }}
                    >
                        <SvgAsset iconName="plus"></SvgAsset>
                        <span>{t("music_sheet_like_view.add_to_sheet")}</span>
                    </div>
                    {options}
                </div>
                <div className="search-in-music-list-container">
                    <input
                        spellCheck={false}
                        onChange={(evt) => {
                            setInputSearch(evt.target.value);
                        }}
                        value={inputSearch}
                        className="search-in-music-list"
                    ></input>
                    <SvgAsset iconName="magnifying-glass"></SvgAsset>
                </div>
            </div>
            <Condition
                condition={
                    (!isPending || filterMusicList === null) &&
          state !== RequestStateCode.PENDING_FIRST_PAGE
                }
                falsy={<Loading></Loading>}
            >
                <MusicList
                    musicList={filterMusicList ?? musicList}
                    // getAllMusicItems={() => musicList} // TODO: 过滤歌曲
                    musicSheet={musicSheet}
                    state={state}
                    onPageChange={onLoadMore}
                    virtualProps={{
                        getScrollElement() {
                            return document.querySelector("#page-container");
                        },
                        offsetHeight: () => offsetHeightStore.getValue(),
                    }}
                    enableDrag={musicSheet?.platform === localPluginName}
                    onDragEnd={(newData) => {
                        if (musicSheet?.platform === localPluginName && musicSheet?.id) {
                            MusicSheet.frontend.updateSheetMusicOrder(musicSheet.id, newData);
                        }
                    }}
                ></MusicList>
            </Condition>
        </div>
    );
}
