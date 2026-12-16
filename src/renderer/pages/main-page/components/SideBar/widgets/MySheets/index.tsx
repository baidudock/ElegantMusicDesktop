import "./index.scss";
import { useEffect, useRef, useState } from "react";
import ListItem from "../ListItem";
import { useMatch, useNavigate } from "react-router-dom";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import SvgAsset from "@/renderer/components/SvgAsset";
import { hideModal, showModal } from "@/renderer/components/Modal";
import { localPluginName } from "@/common/constant";
import { showContextMenu } from "@/renderer/components/ContextMenu";
import { useTranslation } from "react-i18next";
import { useSupportedPlugin } from "@shared/plugin-manager/renderer";
import { toast } from "react-toastify";
import { dialogUtil, fsUtil } from "@shared/utils/renderer";
import {
    markMusicOriginSheet,
    useLocateTarget,
} from "@/renderer/core/music-locate";
import trackPlayer from "@renderer/core/track-player";
import AppConfig from "@shared/app-config/renderer";
import {
    buildExportFileName,
    buildSheetBackupJson,
} from "@/renderer/core/music-sheet/common/export-util";
import BackupResume from "@/renderer/core/backup-resume";
import { InvalidBackupPayloadError } from "@/renderer/core/backup-resume/pure";
import {
    InvalidSheetBackupError,
    parseSheetBackupJson,
} from "@/renderer/core/music-sheet/common/sheet-backup";
import {
    hasServerLibrary,
    importLibraryFromServer,
} from "@/renderer/core/music-sheet/server-import";


export default function MySheets() {
    const sheetIdMatch = useMatch(
        `/main/musicsheet/${encodeURIComponent(localPluginName)}/:sheetId`,
    );
    const currentSheetId = sheetIdMatch?.params?.sheetId;
    const musicSheets = MusicSheet.frontend.useAllSheets();
    const navigate = useNavigate();
    const { t } = useTranslation();

    // 定位当前歌曲时（底栏空白处 / 播放列表面板），自动展开「我的歌单」
    // 并把目标歌单滚到侧边栏可见范围内
    const locateTarget = useLocateTarget();
    const [disclosureOpen, setDisclosureOpen] = useState(true);
    const itemRefs = useRef<Record<string, HTMLDivElement | null>>({});

    useEffect(() => {
        const targetSheetId = locateTarget?.sheetId;
        if (
            !targetSheetId ||
            !musicSheets.some((item) => item.id === targetSheetId)
        ) {
            return;
        }
        setDisclosureOpen(true);
        // 展开是异步渲染，等面板挂载后再滚；nonce 每次定位都会变
        const timer = window.setTimeout(() => {
            itemRefs.current[targetSheetId]?.scrollIntoView({
                block: "nearest",
                behavior: "smooth",
            });
        }, 100);
        return () => window.clearTimeout(timer);
    }, [locateTarget?.nonce]);

    /**
     * 双击歌单项：按设置里的「双击音乐列表时」选项处理。
     *
     * - `replace`：整张歌单替换播放队列并开始播放（等价于歌单页的「播放全部」）
     * - `normal`：整张歌单追加到播放队列末尾，不打断当前播放
     *
     * 这里与歌曲列表的双击走同一套设置，用户只需要记一个规则。
     */
    const onSheetDoubleClick = async (sheetId: string) => {
        const songs = await getSheetSongs(sheetId);
        if (!songs.length) {
            toast.info(t("side_bar.sheet_is_empty"));
            return;
        }
        const mode = AppConfig.getConfig("playMusic.clickMusicList");
        if (mode === "replace") {
            await replaceQueueWithSheet(sheetId, songs);
            return;
        }
        appendSheetToQueue(sheetId, songs);
    };

    const importablePlugins = useSupportedPlugin("importMusicSheet");

    /**
     * 取整张歌单的歌。
     *
     * 本地歌单的歌曲全在 IndexedDB 里，`getSheetItemDetail` 会一次性取回来。
     */
    async function getSheetSongs(sheetId: string) {
        try {
            const detail =
                await MusicSheet.frontend.getSheetItemDetail(sheetId);
            return detail?.musicList ?? [];
        } catch (e) {
            toast.error(
                t("side_bar.load_sheet_fail", {
                    reason: e?.message ?? "",
                }),
            );
            return [];
        }
    }

    /**
     * 用整张歌单替换播放队列并开始播放。
     *
     * 与歌单页「播放全部」按钮是同一套动作：把每首歌的来源歌单记下来，
     * 这样在队列里点其中任意一首，定位都能回到这张歌单。
     */
    async function replaceQueueWithSheet(
        sheetId: string,
        songs: IMusic.IMusicItem[],
    ) {
        markMusicOriginSheet(sheetId, songs);
        await trackPlayer.playMusicWithReplaceQueue(songs);
        toast.success(
            t("side_bar.sheet_replaced_queue", {
                count: songs.length,
            }),
        );
    }

    /**
     * 把整张歌单追加到播放队列末尾。
     *
     * 不打断当前播放；已在队列里的歌会被跳过。
     */
    function appendSheetToQueue(
        sheetId: string,
        songs: IMusic.IMusicItem[],
    ) {
        const { appendedCount, skippedCount } =
            trackPlayer.appendToQueue(songs);
        if (!appendedCount) {
            toast.info(
                t("side_bar.sheet_already_in_queue", {
                    count: skippedCount,
                }),
            );
            return;
        }
        markMusicOriginSheet(sheetId, songs);
        toast.success(
            t("side_bar.sheet_added_to_queue", {
                count: appendedCount,
            }),
        );
    }

    async function writeExportFile(sheets: any[], fileName: string) {
        const result = await dialogUtil.showSaveDialog({
            defaultPath: fileName,
            properties: ["showOverwriteConfirmation", "createDirectory"],
            filters: [
                {
                    name: "ElegantMusic",
                    extensions: ["json"],
                },
            ],
            title: t("side_bar.export_sheet"),
        });
        if (result.canceled || !result.filePath) {
            return;
        }
        await fsUtil.writeFile(
            result.filePath,
            buildSheetBackupJson(sheets),
            "utf-8",
        );
        toast.success(t("side_bar.export_sheet_success"));
    }

    /**
     * 默认歌单在数据库里的 title 常常是空的（i18n 初始化早于建表），
     * 导出时补上界面上的显示名，免得文件里出现无名歌单。
     */
    function withDisplayTitle(sheets: any[]) {
        return sheets.map((sheet) =>
            sheet?.id === defaultSheet.id && !sheet?.title
                ? { ...sheet, title: t("media.default_favorite_sheet_name") }
                : sheet,
        );
    }

    async function onExportSheet(sheetId: string, title: string) {
        try {
            const detail = await MusicSheet.frontend.getSheetItemDetail(sheetId);
            if (!detail) {
                throw new Error(t("side_bar.export_sheet_not_found"));
            }
            await writeExportFile(
                withDisplayTitle([detail]),
                buildExportFileName(title),
            );
        } catch (e) {
            toast.error(
                t("side_bar.export_sheet_fail", {
                    reason: e?.message ?? "",
                }),
            );
        }
    }

    async function onExportAllSheets() {
        try {
            const allSheets = await MusicSheet.frontend.exportAllSheetDetails();
            if (!allSheets?.length) {
                throw new Error(t("side_bar.export_sheet_not_found"));
            }
            await writeExportFile(
                withDisplayTitle(allSheets),
                buildExportFileName(t("side_bar.my_sheets")),
            );
        } catch (e) {
            toast.error(
                t("side_bar.export_sheet_fail", {
                    reason: e?.message ?? "",
                }),
            );
        }
    }

    /**
     * 从应用自己导出的 JSON 备份恢复歌单。
     * 一律按追加模式导入（overwrite=false），不受设置页
     * `backup.resumeBehavior` 影响——侧边栏导入绝不覆盖已有歌单。
     */
    async function onImportSheets() {
        const result = await dialogUtil.showOpenDialog({
            properties: ["openFile"],
            filters: [
                {
                    name: "ElegantMusic",
                    extensions: ["json"],
                },
            ],
            title: t("side_bar.import_sheet_from_file"),
        });
        if (result.canceled || !result.filePaths?.length) {
            return;
        }
        try {
            const raw = (await fsUtil.readFile(
                result.filePaths[0],
                "utf-8",
            )) as string;
            const sheets = parseSheetBackupJson(raw);
            if (!sheets.length) {
                toast.error(t("side_bar.import_sheet_empty"));
                return;
            }
            await BackupResume.resume({ musicSheets: sheets }, false);
            toast.success(t("side_bar.import_sheet_success"));
        } catch (e) {
            if (
                e instanceof InvalidSheetBackupError ||
                e instanceof InvalidBackupPayloadError
            ) {
                toast.error(t("side_bar.import_sheet_invalid"));
                return;
            }
            toast.error(
                t("side_bar.import_sheet_fail", {
                    reason: e?.message ?? "",
                }),
            );
        }
    }

    /**
     * 从服务端把歌单导入到本地。
     *
     * 网页版的歌单存在浏览器的 IndexedDB 里，换设备（比如从电脑换到 iPhone）
     * 时本地是空的，服务端那份还在 —— 这个入口把它拉回来。
     * 一律追加，不覆盖本地已有的歌单。
     */
    async function onImportFromServer() {
        try {
            const result = await importLibraryFromServer();
            if (!result.sheets) {
                toast.info(t("side_bar.import_from_server_empty"));
                return;
            }
            toast.success(
                t("side_bar.import_from_server_success", {
                    sheets: result.sheets,
                    music: result.music,
                }),
            );
        } catch (e) {
            toast.error(
                t("side_bar.import_from_server_fail", {
                    reason: e?.message ?? "",
                }),
            );
        }
    }

    return (
        <div className="side-bar-container--my-sheets">
            <div className="divider"></div>
            {/* Headless UI v1 的 Disclosure 不支持受控展开，而定位当前歌曲时
                需要程序化展开，所以这里自己做折叠状态。data-headlessui-state
                保留下来给样式里的箭头旋转用。 */}
            <div
                className="title"
                role="button"
                data-headlessui-state={disclosureOpen ? "open" : undefined}
                onClick={() => setDisclosureOpen((value) => !value)}
            >
                <div className="my-sheets">{t("side_bar.my_sheets")}</div>
                <div
                    role="button"
                    className="option-btn"
                    title={t("side_bar.import_sheet_from_platform")}
                    onClick={(e) => {
                        e.stopPropagation();
                        showModal("ImportMusicSheet", {
                            plugins: importablePlugins,
                        });
                    }}
                >
                    <SvgAsset iconName="arrow-left-end-on-rectangle"></SvgAsset>
                </div>
                <div
                    role="button"
                    className="option-btn"
                    title={t("side_bar.import_sheet_from_file")}
                    onClick={(e) => {
                        e.stopPropagation();
                        onImportSheets();
                    }}
                >
                    <SvgAsset iconName="folder-open"></SvgAsset>
                </div>
                <div
                    role="button"
                    className="option-btn"
                    title={t("side_bar.export_all_sheets")}
                    onClick={(e) => {
                        e.stopPropagation();
                        onExportAllSheets();
                    }}
                >
                    <SvgAsset iconName="array-download-tray"></SvgAsset>
                </div>
                {hasServerLibrary() ? (
                    <div
                        role="button"
                        className="option-btn"
                        title={t("side_bar.import_from_server")}
                        onClick={(e) => {
                            e.stopPropagation();
                            void onImportFromServer();
                        }}
                    >
                        <SvgAsset iconName="cloud-arrow-down"></SvgAsset>
                    </div>
                ) : null}
                <div
                    role="button"
                    className="option-btn"
                    title={t("side_bar.create_local_sheet")}
                    onClick={(e) => {
                        e.stopPropagation();
                        showModal("AddNewSheet");
                    }}
                >
                    <SvgAsset iconName="plus"></SvgAsset>
                </div>
            </div>
            {disclosureOpen ? (
                <div>
                    {musicSheets.map((item) => (
                        <ListItem
                            key={item.id}
                            ref={(el) => {
                                itemRefs.current[item.id] = el;
                            }}
                            iconName={
                                item.id === defaultSheet.id ? "heart-outline" : "musical-note"
                            }
                            onClick={() => {
                                if (currentSheetId !== item.id) {
                                    navigate(`/main/musicsheet/${encodeURIComponent(localPluginName)}/${encodeURIComponent(item.id)}`);
                                }
                            }}
                            onDoubleClick={() => onSheetDoubleClick(item.id)}
                            onContextMenu={(e) => {
                                showContextMenu({
                                    x: e.clientX,
                                    y: e.clientY,
                                    menuItems: [
                                        {
                                            title: t("side_bar.play_sheet"),
                                            icon: "play",
                                            onClick() {
                                                void (async () => {
                                                    const songs =
                                                        await getSheetSongs(
                                                            item.id,
                                                        );
                                                    if (!songs.length) {
                                                        toast.info(
                                                            t(
                                                                "side_bar.sheet_is_empty",
                                                            ),
                                                        );
                                                        return;
                                                    }
                                                    await replaceQueueWithSheet(
                                                        item.id,
                                                        songs,
                                                    );
                                                })();
                                            },
                                        },
                                        {
                                            title: t("side_bar.add_sheet_to_queue"),
                                            icon: "plus",
                                            onClick() {
                                                void (async () => {
                                                    const songs =
                                                        await getSheetSongs(
                                                            item.id,
                                                        );
                                                    if (!songs.length) {
                                                        toast.info(
                                                            t(
                                                                "side_bar.sheet_is_empty",
                                                            ),
                                                        );
                                                        return;
                                                    }
                                                    appendSheetToQueue(
                                                        item.id,
                                                        songs,
                                                    );
                                                })();
                                            },
                                        },
                                        {
                                            divider: true,
                                        },
                                        {
                                            title: t("side_bar.export_sheet"),
                                            icon: "array-download-tray",
                                            onClick() {
                                                onExportSheet(
                                                    item.id,
                                                    item.id === defaultSheet.id
                                                        ? t("media.default_favorite_sheet_name")
                                                        : item.title,
                                                );
                                            },
                                        },
                                        {
                                            title: t("side_bar.rename_sheet"),
                                            icon: "pencil-square",
                                            show: item.id !== defaultSheet.id,
                                            onClick() {
                                                showModal("SimpleInputWithState", {
                                                    placeholder: t(
                                                        "modal.create_local_sheet_placeholder",
                                                    ),
                                                    maxLength: 30,
                                                    title: t("side_bar.rename_sheet"),
                                                    defaultValue: item.title,
                                                    async onOk(text) {
                                                        await MusicSheet.frontend.updateSheet(item.id, {
                                                            title: text,
                                                        });
                                                        hideModal();
                                                    },
                                                });
                                            },
                                        },
                                        {
                                            title: t("side_bar.delete_sheet"),
                                            icon: "trash",
                                            show: item.id !== defaultSheet.id,
                                            onClick() {
                                                MusicSheet.frontend.removeSheet(item.id).then(() => {
                                                    if (currentSheetId === item.id) {
                                                        navigate(
                                                            `/main/musicsheet/${encodeURIComponent(localPluginName)}/${defaultSheet.id}`,
                                                            {
                                                                replace: true,
                                                            },
                                                        );
                                                    }
                                                });
                                            },
                                        },
                                    ],
                                });
                            }}
                            selected={currentSheetId === item.id}
                            title={
                                item.id === defaultSheet.id
                                    ? t("media.default_favorite_sheet_name")
                                    : item.title
                            }
                        ></ListItem>
                    ))}
                </div>
            ) : null}
        </div>
    );
}
