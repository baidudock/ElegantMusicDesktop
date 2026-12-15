import "./index.scss";
import Condition, { IfTruthy } from "@/renderer/components/Condition";
import Loading from "@/renderer/components/Loading";
import { useEffect, useRef, useState } from "react";
import { showCustomContextMenu } from "@/renderer/components/ContextMenu";
import {
    getUserPreference,
    setUserPreference,
    useUserPreference,
} from "@/renderer/utils/user-perference";
import { toast } from "react-toastify";
import { showModal } from "@/renderer/components/Modal";
import SvgAsset from "@/renderer/components/SvgAsset";
import LyricParser from "@/renderer/utils/lyric-parser";
import { getLinkedLyric, unlinkLyric } from "@/renderer/core/link-lyric";
import { getMediaPrimaryKey } from "@/common/media-util";
import { useTranslation } from "react-i18next";
import { useCurrentMusic, useLyric } from "@renderer/core/track-player/hooks";
import trackPlayer from "@renderer/core/track-player";
import { dialogUtil, fsUtil } from "@shared/utils/renderer";
import { useLongPress } from "@/hooks/useLongPress";
import { isWeb } from "@/renderer/utils/is-web";
import { musicDetailShownStore } from "@/renderer/components/MusicDetail/store";
import { autoMatchBilingualLyric } from "@renderer/core/bilingual-lyric";

export default function Lyric() {
    const lyricContext = useLyric();
    const lyricParser = lyricContext?.parser;
    const currentLrc = lyricContext?.currentLrc;
    const detailShown = musicDetailShownStore.useValue();
    const currentMusic = useCurrentMusic();

    const containerRef = useRef<HTMLDivElement>();

    const [fontSize, setFontSize] = useState<string | null>(
        getUserPreference("inlineLyricFontSize"),
    );

    /**
     * 长按 = 触屏上的「右键」。
     *
     * 网页版（尤其是手机浏览器）没有原生右键菜单，
     * 长按歌词区域 0.5 秒就弹出和桌面版一样的菜单，
     * 里面就有「搜索歌词 / 智能歌词 / 听歌识曲」。
     *
     * 桌面版有原生右键，不用长按 —— `enabled: false` 关掉之后，
     * 连长按后浏览器补的那个 click 都不会被吃掉，行为跟从前一模一样。
     */
    const longPress = useLongPress(
        (e) => {
            showCustomContextMenu({
                x: e.clientX,
                y: e.clientY,
                width: 200,
                height: 300,
                component: (
                    <LyricContextMenu
                        setLyricFontSize={setFontSize}
                        lyricParser={lyricParser}
                    ></LyricContextMenu>
                ),
            });
        },
        { enabled: isWeb() },
    );

    const [showTranslation, setShowTranslation] =
    useUserPreference("showTranslation");
    const { t } = useTranslation();

    const [bilingualState, setBilingualState] = useState<{
        status: string;
        count?: number;
    }>({ status: "idle" });
    /** 同一个 parser 只跑一次自动匹配，避免歌词刷新时重复发请求 */
    const matchedParserRef = useRef<unknown>(null);

    const mountRef = useRef(false);

    useEffect(() => {
        if (containerRef.current) {
            const currentIndex = lyricContext?.currentLrc?.index;
            if (currentIndex >= 0) {
                const dom = document.querySelector(`#lyric-item-id-${currentIndex}`) as
          | HTMLDivElement
          | undefined;
                if (dom) {
                    const offsetTop =
            dom.offsetTop -
            containerRef.current.clientHeight / 2 +
            dom.clientHeight / 2;
                    containerRef.current.scrollTo({
                        behavior: mountRef.current ? "smooth" : "auto",
                        top: offsetTop,
                    });
                }
            }
        }
        mountRef.current = true;
    }, [currentLrc]);

    /** 手动重试（右键菜单与选项按钮共用） */
    async function retryBilingual() {
        setBilingualState({ status: "matching" });
        const result = await autoMatchBilingualLyric(
            currentMusic,
            lyricParser,
            true,
        );
        setBilingualState({
            status: result.status,
            count: result.alignedCount,
        });
        if (result.status === "matched") {
            toast.success(
                t("music_detail.auto_bilingual_matched", {
                    count: result.alignedCount ?? 0,
                }),
            );
        } else if (result.status === "notfound") {
            toast.info(t("music_detail.auto_bilingual_notfound"));
        }
    }

    /**
     * 详情页打开且当前歌词只有原文时，自动去找一份双语字幕。
     * 匹配成功会走 applyLyricText 刷新 parser，新 parser 自带翻译，
     * 下一轮 effect 直接判定 already，不会循环请求。
     */
    useEffect(() => {
        if (!detailShown || !lyricParser || !currentMusic) {
            return;
        }
        if (matchedParserRef.current === lyricParser) {
            return;
        }
        matchedParserRef.current = lyricParser;
        if (lyricParser.hasTranslation) {
            setBilingualState({ status: "already" });
            return;
        }
        let canceled = false;
        setBilingualState({ status: "matching" });
        void autoMatchBilingualLyric(currentMusic, lyricParser).then((result) => {
            if (canceled) {
                return;
            }
            setBilingualState({
                status: result.status,
                count: result.alignedCount,
            });
            if (result.status === "matched") {
                toast.success(
                    t("music_detail.auto_bilingual_matched", {
                        count: result.alignedCount ?? 0,
                    }),
                );
            }
        });
        return () => {
            canceled = true;
        };
    }, [detailShown, currentMusic, lyricParser]);

    const optionsComponent = (
        <div className="lyric-options-container">
            <div
                className="lyric-option-item"
                role="button"
                title={t("music_detail.translation")}
                data-active={
                    !!showTranslation && (lyricParser?.hasTranslation ?? false)
                }
                data-disabled={!lyricParser?.hasTranslation}
                onClick={() => {
                    setShowTranslation(!showTranslation);
                }}
            >
                <SvgAsset iconName="language"></SvgAsset>
            </div>
            <div
                className="lyric-option-item"
                role="button"
                title={t("music_detail.auto_bilingual")}
                data-active={bilingualState.status === "matched"}
                onClick={() => {
                    void retryBilingual();
                }}
            >
                <SvgAsset iconName="sparkles"></SvgAsset>
            </div>
        </div>
    );

    return (
        <div className="lyric-container-outer">
            <div
                className="lyric-container"
                data-loading={lyricContext === null}
                onContextMenu={(e) => {
                    // 网页版要拦掉浏览器自带的右键菜单，
                    // 不然两套菜单会同时冒出来
                    if (isWeb()) {
                        e.preventDefault();
                    }
                    showCustomContextMenu({
                        x: e.clientX,
                        y: e.clientY,
                        width: 200,
                        height: 300,
                        component: (
                            <LyricContextMenu
                                setLyricFontSize={setFontSize}
                                lyricParser={lyricParser}
                            ></LyricContextMenu>
                        ),
                    });
                }}
                onPointerDown={longPress.onPointerDown}
                onPointerMove={longPress.onPointerMove}
                onPointerUp={longPress.onPointerUp}
                onPointerCancel={longPress.onPointerCancel}
                style={
                    fontSize
                        ? {
                            fontSize: `${fontSize}px`,
                        }
                        : null
                }
                ref={containerRef}
            >
                <IfTruthy
                    condition={
                        bilingualState.status === "matching" ||
                        bilingualState.status === "notfound" ||
                        bilingualState.status === "disabled"
                    }
                >
                    <div
                        className="lyric-item lyric-bilingual-status"
                        role="button"
                        onClick={() => {
                            void retryBilingual();
                        }}
                    >
                        {bilingualState.status === "matching"
                            ? t("music_detail.auto_bilingual_matching")
                            : bilingualState.status === "disabled"
                                ? t("music_detail.auto_bilingual_disabled")
                                : t("music_detail.auto_bilingual_notfound")}
                    </div>
                </IfTruthy>
                {
                    <Condition
                        condition={lyricContext !== null}
                        falsy={<Loading></Loading>}
                    >
                        <Condition
                            condition={lyricParser}
                            falsy={
                                <>
                                    <div className="lyric-item">{t("music_detail.no_lyric")}</div>
                                    <div
                                        className="lyric-item search-lyric"
                                        role="button"
                                        onClick={() => {
                                            const currentMusic = trackPlayer.currentMusic;
                                            showModal("SearchLyric", {
                                                defaultTitle: currentMusic?.title,
                                                musicItem: currentMusic,
                                            });
                                        }}
                                    >
                                        {t("music_detail.search_lyric")}
                                    </div>
                                    <div
                                        className="lyric-item search-lyric"
                                        role="button"
                                        onClick={() => {
                                            showModal("SmartLyric", {
                                                musicItem: trackPlayer.currentMusic,
                                            });
                                        }}
                                    >
                                        {t("music_detail.smart_lyric")}
                                    </div>
                                    <div
                                        className="lyric-item search-lyric"
                                        role="button"
                                        onClick={() => {
                                            showModal("AudioRecognition", {
                                                musicItem: trackPlayer.currentMusic,
                                            });
                                        }}
                                    >
                                        {t("music_detail.audio_recognition")}
                                    </div>
                                </>
                            }
                        >
                            {lyricParser?.getLyricItems?.()?.map((lyricItem, index) => (
                                <>
                                    <div
                                        key={index}
                                        className="lyric-item"
                                        id={`lyric-item-id-${index}`}
                                        data-highlight={currentLrc?.index === index}
                                    >
                                        {lyricItem.lrc}
                                    </div>
                                    <IfTruthy
                                        condition={lyricParser?.hasTranslation && showTranslation}
                                    >
                                        <div
                                            key={"tr" + index}
                                            className="lyric-item lyric-item-translation"
                                            id={`tr-lyric-item-id-${index}`}
                                            data-highlight={currentLrc?.index === index}
                                        >
                                            {lyricItem.translation}
                                        </div>
                                    </IfTruthy>
                                </>
                            ))}
                        </Condition>
                    </Condition>
                }
            </div>
            {optionsComponent}
        </div>
    );
}

interface ILyricContextMenuProps {
    setLyricFontSize: (val: string) => void;
    lyricParser: LyricParser;
}

function LyricContextMenu(props: ILyricContextMenuProps) {
    const { setLyricFontSize, lyricParser } = props;

    const [fontSize, setFontSize] = useState<string | null>(
        getUserPreference("inlineLyricFontSize") ?? "13",
    );
    const [showTranslation, setShowTranslation] =
    useUserPreference("showTranslation");

    const [linkedLyricInfo, setLinkedLyricInfo] = useState<IMedia.IUnique>(null);

    const { t } = useTranslation();

    // 右键菜单关闭后组件仍然挂载，歌曲换了也得跟着换
    const currentMusic = useCurrentMusic();

    useEffect(() => {
        if (!currentMusic?.platform) {
            setLinkedLyricInfo(null);
            return;
        }
        let canceled = false;
        getLinkedLyric(currentMusic).then((linked) => {
            if (!canceled) {
                setLinkedLyricInfo(linked ?? null);
            }
        });
        return () => {
            canceled = true;
        };
    }, [currentMusic]);

    function handleFontSize(val: string | number) {
        if (val) {
            const nVal = +val;
            if (8 <= nVal && nVal <= 32) {
                setUserPreference("inlineLyricFontSize", `${val}`);
                setLyricFontSize(`${val}`);
            }
        }
    }

    async function downloadLyric(fileType: "lrc" | "txt") {
        let rawLrc = "";
        if (fileType === "lrc") {
            rawLrc = lyricParser.toString({
                withTimestamp: true,
            });
        } else {
            rawLrc = lyricParser.toString();
        }

        try {
            const result = await dialogUtil.showSaveDialog({
                title: t("music_detail.lyric_ctx_download_lyric"),
                defaultPath:
          (currentMusic?.title ?? "") +
          (fileType === "lrc" ? ".lrc" : ".txt"),
                filters: [
                    {
                        name: t("media.media_type_lyric"),
                        extensions: ["lrc", "txt"],
                    },
                ],
            });
            if (!result.canceled && result.filePath) {
                await fsUtil.writeFile(result.filePath, rawLrc, "utf-8");
                toast.success(t("music_detail.lyric_ctx_download_success"));
            } else {
                throw new Error();
            }
        } catch {
            toast.error(t("music_detail.lyric_ctx_download_fail"));
        }
    }

    return (
        <>
            <div className="lyric-ctx-menu--set-font-title">
                {t("music_detail.lyric_ctx_set_font_size")}
            </div>
            <div
                className="lyric-ctx-menu--font-container"
                onClick={(e) => e.stopPropagation()}
            >
                <div
                    role="button"
                    className="font-size-button"
                    onClick={() => {
                        if (fontSize) {
                            setFontSize((prev) => {
                                const newFontSize = +prev - 1;
                                handleFontSize(newFontSize);
                                if (newFontSize < 8) {
                                    return "8";
                                } else if (newFontSize > 32) {
                                    return "32";
                                }
                                return `${newFontSize}`;
                            });
                        }
                    }}
                >
                    <SvgAsset iconName="font-size-smaller"></SvgAsset>
                </div>
                <input
                    type="number"
                    max={32}
                    min={8}
                    value={fontSize}
                    onChange={(e) => {
                        const val = e.target.value;
                        handleFontSize(val);
                        setFontSize(e.target.value.trim());
                    }}
                ></input>
                <div
                    role="button"
                    className="font-size-button"
                    onClick={() => {
                        if (fontSize) {
                            setFontSize((prev) => {
                                const newFontSize = +prev + 1;
                                handleFontSize(newFontSize);
                                if (newFontSize < 8) {
                                    return "8";
                                } else if (newFontSize > 32) {
                                    return "32";
                                }
                                return `${newFontSize}`;
                            });
                        }
                    }}
                >
                    <SvgAsset iconName="font-size-larger"></SvgAsset>
                </div>
            </div>
            <div className="divider"></div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                data-disabled={!lyricParser?.hasTranslation}
                onClick={() => {
                    setShowTranslation(!showTranslation);
                }}
            >
                {showTranslation
                    ? t("music_detail.hide_translation")
                    : t("music_detail.show_translation")}
            </div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                onClick={async () => {
                    const result = await autoMatchBilingualLyric(
                        currentMusic,
                        lyricParser,
                        true,
                    );
                    if (result.status === "matched") {
                        toast.success(
                            t("music_detail.auto_bilingual_matched", {
                                count: result.alignedCount ?? 0,
                            }),
                        );
                    } else if (result.status === "notfound") {
                        toast.info(t("music_detail.auto_bilingual_notfound"));
                    }
                }}
            >
                {t("music_detail.auto_bilingual")}
            </div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                data-disabled={!lyricParser}
                onClick={() => {
                    downloadLyric("lrc");
                }}
            >
                {t("music_detail.lyric_ctx_download_lyric_lrc")}
            </div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                data-disabled={!lyricParser}
                onClick={() => {
                    downloadLyric("txt");
                }}
            >
                {t("music_detail.lyric_ctx_download_lyric_txt")}
            </div>
            <div className="divider"></div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                onClick={() => {
                    showModal("SearchLyric", {
                        defaultTitle: currentMusic?.title,
                        musicItem: currentMusic,
                    });
                }}
            >
                <span>
                    {linkedLyricInfo
                        ? `${t("music_detail.media_lyric_linked")} ${getMediaPrimaryKey(
                            linkedLyricInfo,
                        )}`
                        : t("music_detail.search_lyric")}
                </span>
            </div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                onClick={() => {
                    showModal("SmartLyric", {
                        musicItem: currentMusic,
                    });
                }}
            >
                {t("music_detail.smart_lyric")}
            </div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                onClick={() => {
                    showModal("AudioRecognition", {
                        musicItem: currentMusic,
                    });
                }}
            >
                {t("music_detail.audio_recognition")}
            </div>
            <div
                className="lyric-ctx-menu--row-container"
                role="button"
                data-disabled={!linkedLyricInfo}
                onClick={async () => {
                    try {
                        await unlinkLyric(currentMusic);
                        if (trackPlayer.isCurrentMusic(currentMusic)) {
                            trackPlayer.fetchCurrentLyric(true);
                        }
                        toast.success(t("music_detail.toast_media_lyric_unlinked"));
                    } catch {
                        // pass
                    }
                }}
            >
                {t("music_detail.unlink_media_lyric")}
            </div>
        </>
    );
}
