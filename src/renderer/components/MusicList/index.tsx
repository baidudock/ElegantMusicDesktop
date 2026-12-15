import {
    ColumnDef,
    createColumnHelper,
    flexRender,
    getCoreRowModel,
    getSortedRowModel,
    SortingState,
    useReactTable,
} from "@tanstack/react-table";

import "./index.scss";
import Tag from "../Tag";
import { secondsToDuration } from "@/common/time-util";
import MusicSheet from "@/renderer/core/music-sheet";
import trackPlayer from "@renderer/core/track-player";
import Condition, { IfTruthy } from "../Condition";
import Empty from "../Empty";
import MusicFavorite from "../MusicFavorite";
import MusicDownloaded from "../MusicDownloaded";
import { localPluginName, RequestStateCode } from "@/common/constant";
import BottomLoadingState from "../BottomLoadingState";
import { IContextMenuItem, showContextMenu } from "../ContextMenu";
import { getInternalData, getMediaPrimaryKey, isSameMedia } from "@/common/media-util";
import { CSSProperties, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { showModal } from "../Modal";
import useVirtualList from "@/hooks/useVirtualList";
import { useLongPress } from "@/hooks/useLongPress";
import hotkeys from "hotkeys-js";
import Downloader from "@/renderer/core/downloader";
import { toast } from "react-toastify";
import SwitchCase from "../SwitchCase";
import SvgAsset from "../SvgAsset";
import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import DragReceiver, { startDrag } from "../DragReceiver";
import { i18n } from "@/shared/i18n/renderer";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import isLocalMusic from "@/renderer/utils/is-local-music";
import { isWeb } from "@/renderer/utils/is-web";
import AppConfig from "@shared/app-config/renderer";
import {
    getTrackableSheetId,
    markMusicOriginSheet,

    clearLocateTarget,
    useLocateTarget } from "@renderer/core/music-locate";
import PluginManager from "@shared/plugin-manager/renderer";
import { shellUtil } from "@shared/utils/renderer";
import {
    applyMusicMeta,
    applyMusicMetaToList,
    useMusicMeta,
} from "@/renderer/core/music-meta";
import { autoCorrectMusicMeta } from "@/renderer/core/music-meta/correct";
import { recognizeArtistForItems } from "@/renderer/core/music-meta/artist-recognition";
import { runAutoMatchMv } from "@renderer/core/mv-match/run";
import {
    getDisplayDuration,
    normalizeDuration,
    setVerifiedDuration,
    useVerifiedDurations,
} from "@/renderer/core/music-duration";
import {
    decideSheetJump,
    toSheetLoadState,
    useSheetJumpTarget,
} from "@renderer/core/sheet-jump";
import { useLocation } from "react-router-dom";


interface IMusicListProps {
    /** 展示的播放列表 */
    musicList: IMusic.IMusicItem[];
    /** 实际的播放列表 */
    getAllMusicItems?: () => IMusic.IMusicItem[];
    /** 音乐列表所属的歌单信息 */
    musicSheet?: IMusic.IMusicSheetItem;
    // enablePagination?: boolean; // 分页/虚拟长列表
    state?: RequestStateCode; // 网络状态
    doubleClickBehavior?: "replace" | "normal"; // 双击行为
    onPageChange?: (page?: number) => void; // 分页
    /** 虚拟滚动参数 */
    virtualProps?: {
        offsetHeight?: number | (() => number); // 距离顶部的高度
        getScrollElement?: () => HTMLElement; // 滚动
        fallbackRenderCount?: number;
    };
    containerStyle?: CSSProperties;
    hideRows?: Array<
        "like" | "index" | "title" | "artist" | "album" | "duration" | "platform"
    >;
    /** 允许拖拽 */
    enableDrag?: boolean;
    /** 拖拽结束 */
    onDragEnd?: (newMusicList: IMusic.IMusicItem[]) => void;
    /** context */
    contextMenu?: IContextMenuItem[];
}

const columnHelper = createColumnHelper<IMusic.IMusicItem>();
const columnDef: ColumnDef<IMusic.IMusicItem>[] = [
    columnHelper.display({
        id: "like",
        size: 42,
        minSize: 42,
        maxSize: 42,
        cell: (info) => (
            <div className="music-list-operations">
                <MusicFavorite musicItem={info.row.original} size={18}></MusicFavorite>
                <MusicDownloaded musicItem={info.row.original}></MusicDownloaded>
            </div>
        ),
        enableResizing: false,
        enableSorting: false,
    }),
    columnHelper.accessor((_, index) => index + 1, {
        cell: (info) => info.getValue(),
        header: "#",
        id: "index",
        minSize: 40,
        maxSize: 40,
        size: 40,
        enableResizing: false,
    }),
    columnHelper.accessor("title", {
        header: () => i18n.t("media.media_title_column"),
        size: 250,
        maxSize: 300,
        minSize: 100,
        cell: (info) => {
            const title = info?.getValue?.();
            return <span title={title}>{title}</span>;
        },
        // @ts-ignore
        fr: 3,
    }),

    columnHelper.accessor("artist", {
        header: () => i18n.t("media.media_type_artist_column"),
        size: 130,
        maxSize: 200,
        minSize: 60,
        cell: (info) => <span title={info.getValue()}>{info.getValue()}</span>,
        // @ts-ignore
        fr: 2,
    }),
    columnHelper.accessor("album", {
        header: () => i18n.t("media.media_type_album"),
        size: 120,
        maxSize: 200,
        minSize: 60,
        cell: (info) => <span title={info.getValue()}>{info.getValue()}</span>,
        // @ts-ignore
        fr: 2,
    }),
    columnHelper.accessor("duration", {
        header: () => i18n.t("media.media_duration"),
        size: 64,
        maxSize: 150,
        minSize: 48,
        cell: (info) => <DurationCell musicItem={info.row.original} />,
        // @ts-ignore
        fr: 1,
    }),
    columnHelper.accessor("platform", {
        header: () => i18n.t("media.media_platform"),
        size: 100,
        minSize: 80,
        maxSize: 300,
        cell: (info) => (
            <Tag fill>{PluginManager.getPluginDisplayName(info.getValue())}</Tag>
        ),
        // @ts-ignore
        fr: 1,
    }),
];

const estimizeItemHeight = 2.6 * 13; // lineheight 2.6rem

/**
 * 时长显示：优先用播放时校正过的真实时长，
 * 没有校正记录就用插件给的值（毫秒写成秒的也会被纠正）。
 */
function DurationCell(props: { musicItem: IMusic.IMusicItem }) {
    const { musicItem } = props;
    /** 订阅校正结果，有变化就重画 */
    useVerifiedDurations();
    const duration = getDisplayDuration(musicItem);
    return <>{duration ? secondsToDuration(duration) : "--:--"}</>;
}

export function showMusicContextMenu(
    musicItems: IMusic.IMusicItem | IMusic.IMusicItem[],
    x: number,
    y: number,
    sheetType?: string,
) {
    const menuItems: IContextMenuItem[] = [];
    const isArray = Array.isArray(musicItems);
    /** 单选与多选统一成数组，自动矫正两走同一条批量链路 */
    const toItems = (): IMusic.IMusicItem[] =>
        Array.isArray(musicItems)
            ? musicItems
            : [musicItems as IMusic.IMusicItem];
    if (!isArray) {
        // 菜单里展示的是用户改过的信息，实际操作用原始条目
        const displayItem = applyMusicMeta(musicItems);
        menuItems.push(
            {
                title: `ID: ${getMediaPrimaryKey(musicItems)}`,
                icon: "identification",
            },
            {
                title: `${i18n.t("media.media_type_artist")}: ${
                    displayItem.artist ?? i18n.t("media.unknown_artist")
                }`,
                icon: "user",
            },
            {
                title: `${i18n.t("media.media_type_album")}: ${
                    displayItem.album ?? i18n.t("media.unknown_album")
                }`,
                icon: "album",
                show: !!displayItem.album,
            },
            {
                divider: true,
            },
        );
    }
    menuItems.push(
        {
            title: i18n.t("music_list_context_menu.next_play"),
            icon: "motion-play",
            onClick() {
                trackPlayer.addNext(musicItems);
            },
        },
        {
            title: i18n.t("music_list_context_menu.edit_music_meta"),
            icon: "pencil-square",
            show: !isArray && !isLocalMusic(musicItems),
            onClick() {
                showModal("EditMusicMeta", {
                    musicItem: musicItems as IMusic.IMusicItem,
                });
            },
        },
        {
            title: i18n.t("music_list_context_menu.search_full_version"),
            icon: "magnifying-glass",
            show: !isArray,
            onClick() {
                showModal("MusicAlternatives", {
                    musicItem: musicItems as IMusic.IMusicItem,
                });
            },
        },
        {
            title: i18n.t("music_list_context_menu.search_mv"),
            icon: "film",
            show: !isArray && !isLocalMusic(musicItems),
            onClick() {
                showModal("MusicVideoSearch", {
                    musicItem: musicItems as IMusic.IMusicItem,
                });
            },
        },
        {
            title: i18n.t("music_list_context_menu.auto_match_mv"),
            icon: "sparkles",
            show: !isArray && !isLocalMusic(musicItems),
            onClick() {
                void runAutoMatchMv(musicItems as IMusic.IMusicItem);
            },
        },
        {
            title: i18n.t("music_list_context_menu.fix_duration"),
            icon: "clock",
            show: !isArray && !isLocalMusic(musicItems),
            async onClick() {
                const item = musicItems as IMusic.IMusicItem;
                try {
                    const info = await PluginManager.callPluginDelegateMethod(
                        { platform: item.platform },
                        "getMusicInfo",
                        item,
                    );
                    const duration = normalizeDuration(info?.duration);
                    if (!duration) {
                        toast.info(
                            i18n.t("music_list_context_menu.fix_duration_unknown"),
                        );
                        return;
                    }
                    await setVerifiedDuration(item, duration);
                    toast.success(
                        i18n.t("music_list_context_menu.fix_duration_success", {
                            duration: secondsToDuration(duration),
                        }),
                    );
                } catch (e) {
                    toast.error(
                        i18n.t("music_list_context_menu.fix_duration_fail", {
                            reason: e?.message ?? "",
                        }),
                    );
                }
            },
        },
        {
            title: i18n.t("music_list_context_menu.auto_correct_meta"),
            icon: "sparkles",
            show: toItems().some((item) => !isLocalMusic(item)),
            async onClick() {
                // 本地音乐的歌名来自文件名，交给用户自己编辑更稳妥
                const items = toItems().filter((item) => !isLocalMusic(item));
                if (!items.length) {
                    toast.info(
                        i18n.t("music_list_context_menu.auto_correct_meta_no_change"),
                    );
                    return;
                }
                try {
                    const result = await autoCorrectMusicMeta(items);
                    if (result.pendingArtists.length) {
                        // 只提取到歌曲名的条目：弹歌手选择器让用户挑候选
                        showModal("ArtistCandidatePicker", {
                            entries: result.pendingArtists,
                        });
                    }
                    if (!result.corrected) {
                        if (!result.pendingArtists.length) {
                            toast.info(
                                i18n.t(
                                    "music_list_context_menu.auto_correct_meta_no_change",
                                ),
                            );
                        }
                        return;
                    }
                    toast.success(
                        i18n.t(
                            "music_list_context_menu.auto_correct_meta_success",
                            {
                                count: result.corrected,
                                titles: result.titleCount,
                                artists: result.artistCount,
                            },
                        ),
                    );
                } catch (e) {
                    toast.error(
                        i18n.t("music_list_context_menu.auto_correct_meta_fail", {
                            reason: e?.message ?? "",
                        }),
                    );
                }
            },
        },
        {
            title: i18n.t("music_list_context_menu.recognize_artist"),
            icon: "microphone",
            show: toItems().some((item) => !isLocalMusic(item)),
            async onClick() {
                // 本地音乐歌名来自文件名，交给用户自己编辑更稳妥
                const items = toItems().filter((item) => !isLocalMusic(item));
                if (!items.length) {
                    toast.info(
                        i18n.t("music_list_context_menu.recognize_artist_no_change"),
                    );
                    return;
                }
                toast.info(
                    i18n.t("music_list_context_menu.recognize_artist_running", {
                        count: items.length,
                    }),
                );
                try {
                    const result = await recognizeArtistForItems(items);
                    if (result.error === "missing_token") {
                        toast.error(
                            i18n.t("music_list_context_menu.recognize_artist_no_token"),
                        );
                    } else if (result.applied > 0 && result.failed > 0) {
                        toast.success(
                            i18n.t("music_list_context_menu.recognize_artist_partial", {
                                applied: result.applied,
                                failed: result.failed,
                                skipped: result.skipped,
                            }),
                        );
                    } else if (result.applied > 0) {
                        toast.success(
                            i18n.t("music_list_context_menu.recognize_artist_success", {
                                count: result.applied,
                            }),
                        );
                    } else if (result.failed > 0) {
                        toast.error(
                            i18n.t("music_list_context_menu.recognize_artist_fail", {
                                reason: String(result.failed),
                            }),
                        );
                    } else {
                        toast.info(
                            i18n.t("music_list_context_menu.recognize_artist_no_change"),
                        );
                    }
                } catch (e) {
                    toast.error(
                        i18n.t("music_list_context_menu.recognize_artist_fail", {
                            reason: e?.message ?? "",
                        }),
                    );
                }
            },
        },
        {
            title: i18n.t("music_list_context_menu.add_to_my_sheets"),
            icon: "document-plus",
            onClick() {
                showModal("AddMusicToSheet", {
                    musicItems: musicItems,
                });
            },
        },
        {
            title: i18n.t("music_list_context_menu.remove_from_sheet"),
            icon: "trash",
            show: !!sheetType && sheetType !== "play-list",
            onClick() {
                MusicSheet.frontend.removeMusicFromSheet(musicItems, sheetType);
            },
        },
        {
            title: i18n.t("common.remove"),
            icon: "trash",
            show: sheetType === "play-list",
            onClick() {
                trackPlayer.removeMusic(musicItems);
            },
        },
    );

    // 下载相关（下载到本地磁盘、删除下载、在文件夹中显示）只有桌面端有
    if (!isWeb()) {
        menuItems.push(
            {
                title: i18n.t("common.download"),
                icon: "array-download-tray",
                show: isArray
                    ? !musicItems.every(
                        (item) => isLocalMusic(item) || Downloader.isDownloaded(item),
                    )
                    : !isLocalMusic(musicItems) && !Downloader.isDownloaded(musicItems),
                onClick() {
                    Downloader.startDownload(musicItems);
                },
            },
            {
                title: i18n.t("music_list_context_menu.delete_local_download"),
                icon: "trash",
                show:
                    (isArray && musicItems.every((it) => Downloader.isDownloaded(it))) ||
                    (!isArray && Downloader.isDownloaded(musicItems)),
                async onClick() {
                    const [isSuccess, info] = await Downloader.removeDownloadedMusic(
                        musicItems,
                        true,
                    );
                    if (isSuccess) {
                        if (isArray) {
                            toast.success(
                                i18n.t(
                                    "music_list_context_menu.delete_local_downloaded_songs_success",
                                    {
                                        musicNums: musicItems.length,
                                    },
                                ),
                            );
                        } else {
                            toast.success(
                                i18n.t(
                                    "music_list_context_menu.delete_local_downloaded_song_success",
                                    {
                                        songName: (musicItems as IMusic.IMusicItem).title,
                                    },
                                ),
                            );
                        }
                    } else if (info?.msg) {
                        toast.error(info.msg);
                    }
                },
            },
            {
                title: i18n.t(
                    "music_list_context_menu.reveal_local_music_in_file_explorer",
                ),
                icon: "folder-open",
                show:
                    !isArray &&
                    (Downloader.isDownloaded(musicItems) ||
                        musicItems?.platform === localPluginName),
                async onClick() {
                    try {
                        if (!isArray) {
                            let realTimeMusicItem = musicItems;
                            if (musicItems.platform !== localPluginName) {
                                realTimeMusicItem = await musicSheetDB.musicStore.get([
                                    musicItems.platform,
                                    musicItems.id,
                                ]);
                            }

                            const downloadPath = getInternalData<IMusic.IMusicItemInternalData>(
                                realTimeMusicItem,
                                "downloadData",
                            )?.path;

                            const result = await shellUtil.showItemInFolder(downloadPath);
                            if (!result) {
                                throw new Error();
                            }
                        }
                    } catch (e) {
                        toast.error(
                            `${i18n.t(
                                "music_list_context_menu.reveal_local_music_in_file_explorer_fail",
                            )} ${e?.message ?? ""}`,
                        );
                    }
                },
            },
        );
    }

    showContextMenu({
        x,
        y,
        menuItems,
    });
}

function _MusicList(props: IMusicListProps) {
    const {
        musicList,
        state = RequestStateCode.FINISHED,
        onPageChange,
        musicSheet,
        virtualProps,
        // getAllMusicItems,
        doubleClickBehavior,
        containerStyle,
        hideRows,
        enableDrag,
        onDragEnd,
    } = props;

    const [sorting, setSorting] = useState<SortingState>([]);
    const musicMeta = useMusicMeta();
    /** 正在播放的那一行要高亮出来 */
    const currentMusic = useCurrentMusic();
    /** 展示用列表：套用用户手动改过的信息，播放时仍用原始条目 */
    const displayList = useMemo(
        () => applyMusicMetaToList(musicList),
        [musicList, musicMeta],
    );

    const musicListRef = useRef(musicList);
    const columnShownRef = useRef(
        AppConfig.getConfig("normal.musicListColumnsShown").reduce(
            (prev, curr) => ({
                ...prev,
                [curr]: false,
            }),
            {},
        ),
    );

    const table = useReactTable({
        debugAll: false,
        data: displayList,
        columns: columnDef,
        state: {
            sorting: sorting,
            columnVisibility: hideRows
                ? hideRows.reduce((prev, curr) => ({ ...prev, [curr]: false }), {
                    ...columnShownRef.current,
                })
                : columnShownRef.current,
        },
        onSortingChange: setSorting,
        getCoreRowModel: getCoreRowModel(),
        getSortedRowModel: getSortedRowModel(),
    });

    const tableContainerRef = useRef<HTMLDivElement>();
    const virtualController = useVirtualList({
        data: table.getRowModel().rows,
        getScrollElement: virtualProps?.getScrollElement,
        offsetHeight: () => tableContainerRef.current?.offsetTop ?? 0,
        estimateItemHeight: estimizeItemHeight,
        fallbackRenderCount: !(
            virtualProps?.getScrollElement
        )
            ? -1
            : virtualProps?.fallbackRenderCount ?? 50,
    });

    const [activeItems, setActiveItems] = useState<Set<number>>(new Set());
    const lastActiveIndexRef = useRef(0);

    /**
     * 弹出这一行（或当前多选）的右键菜单。
     *
     * 右键与长按走同一条路，所以菜单内容完全一致。
     *
     * @param rowIndex 这一行在虚拟列表里的下标（多选用的就是这个）
     * @param tableIndex 这一行在原始列表里的下标
     */
    const showRowContextMenu = useCallback(
        (
            e: { clientX: number; clientY: number },
            rowIndex: number,
            tableIndex: number,
        ) => {
            const sheetType =
                musicSheet?.platform === localPluginName
                    ? musicSheet.id
                    : undefined;
            if (activeItems.size > 1) {
                const selectedItems: IMusic.IMusicItem[] = [];
                const rows = table.getRowModel().rows;
                activeItems.forEach((index) => {
                    const row = rows[index];
                    if (!row) {
                        return;
                    }
                    selectedItems.push(
                        musicListRef.current[row.index] ?? row.original,
                    );
                });
                showMusicContextMenu(
                    selectedItems,
                    e.clientX,
                    e.clientY,
                    sheetType,
                );
            } else {
                lastActiveIndexRef.current = rowIndex;
                setActiveItems(new Set([rowIndex]));
                const item = musicListRef.current[tableIndex];
                if (!item) {
                    return;
                }
                showMusicContextMenu(
                    item,
                    e.clientX,
                    e.clientY,
                    sheetType,
                );
            }
        },
        [activeItems, musicSheet, table],
    );

    /**
     * 长按 = 触屏上的「右键」。
     *
     * 手机浏览器没有右键菜单，iOS 长按弹的是系统的拷贝/分享菜单，
     * 所以这里自己实现一套：按住不动 0.5 秒就弹出应用自己的菜单。
     */
    const longPress = useLongPress((e) => {
        const target = e.target as HTMLElement;
        const tr = target.closest?.("tr[data-table-index]") as HTMLElement | null;
        if (!tr) {
            return;
        }
        const tableIndex = Number(tr.dataset.tableIndex);
        const rowIndex = Number(tr.dataset.rowIndex);
        if (!Number.isFinite(tableIndex) || !Number.isFinite(rowIndex)) {
            return;
        }
        showRowContextMenu(e, rowIndex, tableIndex);
    });

    useEffect(() => {
        setActiveItems(new Set());
        lastActiveIndexRef.current = 0;
        musicListRef.current = musicList;
    }, [musicList]);

    /**
     * 定位：从播放队列里点一首歌跳过来时，
     * 把那一行滚到眼前并选中。
     */
    const locateTarget = useLocateTarget();
    useEffect(() => {
        if (!locateTarget?.key) {
            return;
        }
        // 只认指定歌单里的那一次定位，免得当前页面抢先消费掉
        if (
            locateTarget.sheetId &&
            locateTarget.sheetId !== musicSheet?.id
        ) {
            return;
        }
        const rows = table.getRowModel().rows;
        const index = rows.findIndex(
            (row) => getMediaPrimaryKey(row.original) === locateTarget.key,
        );
        if (index < 0) {
            // 列表还没加载出来，等加载完再定位
            return;
        }
        setActiveItems(new Set([index]));
        virtualController.scrollToIndex(Math.max(0, index - 2), "smooth");
        clearLocateTarget();
    }, [locateTarget?.nonce, displayList]);

    /**
     * 双击顶栏空白处：跳到列表的开头 / 结尾。
     *
     * 指令里带着下指令时的路由，只认当前路由上的这个列表 ——
     * 同一页面上可能挂着多个列表，别都跟着跳。
     *
     * 远端歌单是分页加载的：「最后一首」要等剩下的页都拉下来才存在，
     * 所以跳到结尾时先把没加载完的页补齐，补齐后再滚。
     *
     * 两个序号把「只跳一次」卡住：
     * - `mountedNonceRef` 是挂载时的指令序号，
     *   用来挡住「下完指令又切走、切回来」的重复触发；
     * - `handledNonceRef` 记着已经响应过的序号，
     *   用来挡住列表内容变化（比如远端歌单又翻了一页）时的重复触发。
     */
    const jumpTarget = useSheetJumpTarget();
    const location = useLocation();
    const mountedNonceRef = useRef(jumpTarget.nonce);
    const handledNonceRef = useRef(0);
    /**
     * 上次为跳转补加载时列表有多少首。
     *
     * 补加载之后长度会变；要是长度没变，说明这一页没加载出来
     * （多半是请求失败），就别再重试了。
     */
    const loadRequestCountRef = useRef(-1);
    useEffect(() => {
        if (
            !jumpTarget.nonce ||
            jumpTarget.nonce <= mountedNonceRef.current ||
            jumpTarget.nonce === handledNonceRef.current ||
            jumpTarget.route !== location.pathname
        ) {
            return;
        }
        const rows = table.getRowModel().rows;
        if (!rows.length) {
            // 列表还没加载出来，等加载完再跳
            return;
        }
        const decision = decideSheetJump(
            jumpTarget.position,
            // 没有加载更多的入口就当它已经加载完了
            onPageChange ? toSheetLoadState(state) : "complete",
            rows.length,
        );
        if (decision.shouldLoadMore) {
            if (loadRequestCountRef.current === rows.length) {
                /**
                 * 补加载没带来新歌：请求多半失败了。
                 *
                 * 别再重试（会一直打接口），按已经加载出来的内容跳到末尾。
                 */
                handledNonceRef.current = jumpTarget.nonce;
                loadRequestCountRef.current = -1;
                virtualController.scrollToIndex(rows.length - 1, "auto");
                return;
            }
            loadRequestCountRef.current = rows.length;
            onPageChange?.();
            // 加载完状态会变，这个 effect 会再跑一次
            return;
        }
        if (decision.targetIndex === null) {
            // 正在加载：等加载完
            return;
        }
        handledNonceRef.current = jumpTarget.nonce;
        loadRequestCountRef.current = -1;
        virtualController.scrollToIndex(decision.targetIndex, "auto");
    }, [
        jumpTarget.nonce,
        jumpTarget.position,
        jumpTarget.route,
        location.pathname,
        displayList,
        state,
    ]);

    useEffect(() => {
        const ctrlAHandler = (evt: Event) => {
            evt.preventDefault();
            setActiveItems(new Set(Array.from({ length: musicListRef.current.length }, (_, i) => i)));
        };
        hotkeys("Ctrl+A", "music-list", ctrlAHandler);

        return () => {
            hotkeys.unbind("Ctrl+A", ctrlAHandler);
        };
    }, []);

    const _onDrop = useCallback(
        (fromIndex: number, toIndex: number) => {
            if (!onDragEnd || fromIndex === toIndex) {
                // 没有移动
                return;
            }
            const newData = musicList
                .slice(0, fromIndex)
                .concat(musicList.slice(fromIndex + 1));
            newData.splice(
                fromIndex > toIndex ? toIndex : toIndex - 1,
                0,
                musicList[fromIndex],
            );
            onDragEnd?.(newData);
        },
        [onDragEnd, musicList],
    );

    return (
        <div
            className="music-list-container"
            style={containerStyle}
            ref={tableContainerRef}
            tabIndex={-1}
            onFocus={() => {
                hotkeys.setScope("music-list");
            }}
            onBlur={() => {
                hotkeys.setScope("all");
            }}
        >
            <table
                style={{
                    tableLayout: "fixed",
                }}
            >
                <thead>
                    <tr>
                        {table.getHeaderGroups()[0].headers.map((header) => (
                            <th
                                key={header.id}
                                data-id={header.id}
                                style={{
                                //@ts-ignore
                                    width: header.column.columnDef.fr
                                        ? //@ts-ignore
                                        `${header.column.columnDef.fr * 100}%`
                                        : header.column.columnDef.size,
                                }}
                                onClick={header.column.getToggleSortingHandler()}
                            >
                                {flexRender(
                                    header.column.columnDef.header,
                                    header.getContext(),
                                )}
                                <div
                                    className="sort-container"
                                    data-sorting={header.column.getIsSorted() !== false}
                                >
                                    <SwitchCase.Switch switch={header.column.getIsSorted()}>
                                        <SwitchCase.Case case={"asc"}>
                                            <SvgAsset iconName="sort-asc"></SvgAsset>
                                        </SwitchCase.Case>
                                        <SwitchCase.Case case={"desc"}>
                                            <SvgAsset iconName="sort-desc"></SvgAsset>
                                        </SwitchCase.Case>
                                        <SwitchCase.Case case={false}>
                                            <SvgAsset iconName="sort"></SvgAsset>
                                        </SwitchCase.Case>
                                    </SwitchCase.Switch>
                                </div>
                                {/* <div
                  onMouseDown={header.getResizeHandler()}
                  onClick={(e) => {
                    e.stopPropagation();
                  }}
                  className={classNames({
                    resizer: true,
                    "resizer-resizing": header.column.getIsResizing(),
                  })}
                ></div> */}
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody
                    style={{
                        transform: `translateY(${virtualController.startTop}px)`,
                    }}
                >
                    {virtualController.virtualItems.map((virtualItem, index) => {
                        const row = virtualItem.dataItem;

                        if (!row.original) {
                            return null;
                        }
                        // todo 拆出一个组件
                        return (
                            <tr
                                key={row.id}
                                data-active={
                                    activeItems.has(virtualItem.rowIndex)
                                }
                                data-table-index={row.index}
                                data-row-index={virtualItem.rowIndex}
                                data-playing={
                                    isSameMedia(
                                        row.original,
                                        currentMusic,
                                    )
                                        ? "true"
                                        : undefined
                                }
                                onContextMenu={(e) => {
                                    // 网页版要拦掉浏览器自带的右键菜单，
                                    // 不然两套菜单会同时冒出来
                                    if (isWeb()) {
                                        e.preventDefault();
                                    }
                                    showRowContextMenu(
                                        e,
                                        virtualItem.rowIndex,
                                        row.index,
                                    );
                                }}
                                onPointerDown={longPress.onPointerDown}
                                onPointerMove={longPress.onPointerMove}
                                onPointerUp={longPress.onPointerUp}
                                onPointerCancel={longPress.onPointerCancel}
                                onClick={() => {
                                    // 长按刚弹过菜单，这一下 click 不算选中
                                    if (longPress.firedRef.current) {
                                        longPress.firedRef.current = false;
                                        return;
                                    }
                                    // 如果点击的时候按下shift
                                    if (hotkeys.shift) {
                                        let start = lastActiveIndexRef.current;
                                        let end = virtualItem.rowIndex;

                                        if (start >= end) {
                                            [start, end] = [end, start];
                                        }

                                        if (end > musicListRef.current.length) {
                                            end = musicListRef.current.length - 1;
                                        }

                                        setActiveItems(
                                            new Set(
                                                Array.from({ length: end - start + 1 }, (_, i) => start + i),
                                            ),
                                        );
                                    } else if (hotkeys.ctrl) {
                                        const newSet = new Set(activeItems);
                                        if (newSet.has(virtualItem.rowIndex)) {
                                            newSet.delete(virtualItem.rowIndex);
                                        } else {
                                            newSet.add(virtualItem.rowIndex);
                                        }
                                        setActiveItems(newSet);
                                    } else {
                                        setActiveItems(new Set([virtualItem.rowIndex]));
                                        lastActiveIndexRef.current = virtualItem.rowIndex;
                                    }
                                }}
                                onDoubleClick={() => {
                                    const config =
                                    doubleClickBehavior ??
                                    AppConfig.getConfig("playMusic.clickMusicList");
                                    const rawItem = musicList[row.index] ?? row.original;
                                    // 记下这几首是从哪个歌单打开的：
                                    // 同一首歌常常同时在好几个歌单里，
                                    // 定位时得知道该回哪个
                                    const sourceSheetId = getTrackableSheetId(musicSheet);
                                    if (config === "replace") {
                                        const queue = table.getRowModel().rows.map(
                                            (it) => musicList[it.index] ?? it.original,
                                        );
                                        // 整个歌单进了队列，队列里的每一首都算
                                        markMusicOriginSheet(sourceSheetId, queue);
                                        trackPlayer.playMusicWithReplaceQueue(
                                            queue,
                                            rawItem,
                                        );
                                    } else {
                                        markMusicOriginSheet(sourceSheetId, rawItem);
                                        trackPlayer.playMusic(rawItem);
                                    }
                                }}
                                draggable={enableDrag}
                                onDragStart={(e) => {
                                // TODO
                                // if(activeItems) {

                                    // }
                                    startDrag(e, virtualItem.rowIndex, "musiclist");
                                }}
                            >
                                {row.getVisibleCells().map((cell) => (
                                    <td
                                        key={cell.id}
                                        style={{
                                        //@ts-ignore
                                            width: cell.column.columnDef.fr
                                                ? //@ts-ignore
                                                `${cell.column.columnDef.fr * 100}%`
                                                : cell.column.columnDef.size,
                                        }}
                                    >
                                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                                    </td>
                                ))}
                                <IfTruthy condition={enableDrag}>
                                    <IfTruthy condition={index === 0}>
                                        <DragReceiver
                                            position="top"
                                            rowIndex={virtualItem.rowIndex}
                                            onDrop={_onDrop}
                                            tag="musiclist"
                                            insideTable
                                        ></DragReceiver>
                                    </IfTruthy>
                                    <DragReceiver
                                        position="bottom"
                                        rowIndex={virtualItem.rowIndex + 1}
                                        onDrop={_onDrop}
                                        tag="musiclist"
                                        insideTable
                                    ></DragReceiver>
                                </IfTruthy>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
            {/**
             * 虚拟滚动的占位块。
             *
             * **不能用一个空的 `<tfoot>` 来撑高度**：
             * Blink 会把表格的额外高度算到 tfoot 上，WebKit 不会 ——
             * 多出来的几千像素会被分摊到可见的那几十行上，
             * 行与行之间被撑开，歌单一长就整片错位（Safari 上尤其明显）。
             *
             * 用一个普通的块级元素占位，各浏览器行为一致。
             */}
            <div
                className="music-list--virtual-spacer"
                style={{
                    height: Math.max(
                        0,
                        virtualController.totalHeight -
                            virtualController.virtualItems.length *
                                estimizeItemHeight,
                    ),
                }}
            ></div>
            <Condition
                condition={musicList.length === 0}
                falsy={
                    <BottomLoadingState
                        state={state}
                        onLoadMore={onPageChange}
                    ></BottomLoadingState>
                }
            >
                <Empty></Empty>
            </Condition>
        </div>
    );
}

export default memo(
    _MusicList,
    (prev, curr) =>
        prev.state === curr.state &&
        prev.enableDrag === curr.enableDrag &&
        prev.musicList === curr.musicList &&
        prev.onPageChange === curr.onPageChange &&
        prev.onDragEnd === curr.onDragEnd &&
        prev.musicSheet &&
        curr.musicSheet &&
        isSameMedia(prev.musicSheet, curr.musicSheet),
);
