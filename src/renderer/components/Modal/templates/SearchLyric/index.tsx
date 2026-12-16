import { useEffect, useState } from "react";
import Base from "../Base";
import DraggableWindow from "../Base/DraggableWindow";
import "./index.scss";
import SvgAsset from "@/renderer/components/SvgAsset";
import useSearchLyric from "./hooks/useSearchLyric";
import searchResultStore from "./hooks/searchResultStore";
import { Tab } from "@headlessui/react";
import SearchResult from "./searchResult";
import { useTranslation } from "react-i18next";
import PluginManager from "@shared/plugin-manager/renderer";
import {
    getSearchKeyword,
    isLyricSearchExcluded,
} from "@/common/lyric-util";

interface IProps {
    defaultTitle?: string;
    musicItem?: IMusic.IMusicItem;
    defaultExtra?: boolean;
}

/**
 * 预填搜索词：优先用清洗后的「歌名 + 歌手」。
 *
 * 之前直接把元数据里的原始标题填进输入框，带「(Live版)」「【无损音质】」
 * 这类修饰词时搜出来的歌词条目会很杂；清洗后搜同一个歌名命中率高很多。
 */
function getInitialSearchText(
    defaultTitle?: string,
    musicItem?: IMusic.IMusicItem,
): string {
    if (musicItem?.title) {
        return getSearchKeyword(musicItem.title, musicItem.artist);
    }
    return defaultTitle ?? "";
}

export default function SearchLyric(props: IProps) {
    const { defaultTitle, musicItem } = props;

    const [inputSearch, setInputSearch] = useState(
        getInitialSearchText(defaultTitle, musicItem),
    );

    const searchLyric = useSearchLyric();
    const searchResults = searchResultStore.useValue();
    const { t } = useTranslation();

    // 视频类音源（哔哩哔哩音乐 / 哔哩哔哩MV）检索不到歌词，不占标签页
    const availablePlugins = PluginManager.getSearchablePlugins("lyric").filter(
        (plugin) => !isLyricSearchExcluded(plugin.platform),
    );

    useEffect(() => {
        if (inputSearch) {
            searchLyric(inputSearch);
        }
    }, []);

    return (
        <Base defaultClose withBlur={false}>
            <DraggableWindow
                className="modal--search-lyric-container shadow backdrop-color"
                defaultWidth={620}
                defaultHeight={560}
                minWidth={420}
                minHeight={320}
            >
                <Base.Header>
                    <div className="header-title">{t("modal.search_lyric")}</div>
                    <div className="search-lyric-input-container">
                        <input
                            className="search-lyric-input"
                            placeholder={t("modal.search_lyric")}
                            value={inputSearch}
                            onChange={(evt) => {
                                setInputSearch(evt.target.value);
                            }}
                            onKeyDown={(key) => {
                                if (key.key === "Enter") {
                                    searchLyric(inputSearch);
                                }
                            }}
                        ></input>
                        <div
                            className="search-lyric-search"
                            role="button"
                            onClick={() => {
                                searchLyric(inputSearch);
                            }}
                        >
                            <SvgAsset iconName="magnifying-glass"></SvgAsset>
                        </div>
                    </div>
                </Base.Header>
                <Tab.Group>
                    <Tab.List className="tab-list-container">
                        {availablePlugins.map((plugin) => (
                            <Tab
                                key={plugin.hash}
                                as="div"
                                className="tab-list-item"
                            >
                                {plugin.displayName ?? plugin.platform}
                            </Tab>
                        ))}
                    </Tab.List>
                    <Tab.Panels className={"tab-panels-container"}>
                        {availablePlugins.map((plugin) => (
                            <Tab.Panel
                                className="tab-panel-container"
                                key={plugin.hash}
                            >
                                <SearchResult
                                    data={searchResults.data[plugin.hash]}
                                    musicItem={musicItem}
                                ></SearchResult>
                            </Tab.Panel>
                        ))}
                    </Tab.Panels>
                </Tab.Group>
            </DraggableWindow>
        </Base>
    );
}
