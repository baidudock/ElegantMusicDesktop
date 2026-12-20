import AnimatedDiv from "../AnimatedDiv";
import "./index.scss";
import albumImg from "@/assets/imgs/album-cover.jpg";
import Tag from "../Tag";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import Header from "./widgets/Header";
import Lyric from "./widgets/Lyric";
import Condition from "../Condition";
import { useTranslation } from "react-i18next";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import { useEffect, useMemo } from "react";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import { showModal } from "@renderer/components/Modal";
import { showMVPlayer } from "@renderer/components/Modal/templates/MVPlayer/store";
import { useSupportedPlugin, usePluginDisplayName } from "@shared/plugin-manager/renderer";
import SvgAsset from "@renderer/components/SvgAsset";
import { applyMusicMeta, useMusicMeta } from "@renderer/core/music-meta";
import { useMusicMv } from "@renderer/core/music-mv";
import { runAutoMatchMv } from "@renderer/core/mv-match/run";
import { getMediaPrimaryKey } from "@/common/media-util";
import isLocalMusic from "@renderer/utils/is-local-music";

export const isMusicDetailShown = musicDetailShownStore.getValue;
export const useMusicDetailShown = musicDetailShownStore.useValue;

function MusicDetail() {
    const musicItem = useCurrentMusic();
    const musicDetailShown = musicDetailShownStore.useValue();
    const musicMeta = useMusicMeta();
    /** 展示用：套用用户手动改过的信息，插件调用仍用原始条目 */
    const displayItem = useMemo(
        () => (musicItem ? applyMusicMeta(musicItem) : null),
        [musicItem, musicMeta],
    );

    const { t } = useTranslation();

    const mvPlugins = useSupportedPlugin("getVideoSource");
    /** 这首歌挑过的 MV，有它就不用再搜一遍 */
    const boundMv = useMusicMv()[musicItem ? getMediaPrimaryKey(musicItem) : ""];
    const canWatchMv =
        (!!musicItem?.platform &&
            mvPlugins.some((plugin) => plugin.platform === musicItem.platform)) ||
        !!boundMv;

    // 找完整播放版本不挑来源，任何支持该方法的插件都能给候选
    const alternativePlugins = useSupportedPlugin("getMusicAlternatives");
    const canSearchFullVersion = !!musicItem && alternativePlugins.length > 0;

    // 按歌曲找 MV，候选来自所有支持该方法的插件
    const mvSearchPlugins = useSupportedPlugin("getMusicVideoCandidates");
    const canSearchMv = !!musicItem && mvSearchPlugins.length > 0;

    // 本地音乐的信息来自文件标签，不支持改
    const canEditMeta = !!musicItem && !isLocalMusic(musicItem);

    // 歌曲档案与歌手档案：任何条目都能查（本地曲库走识别，线上条目走 MBID/文本搜索）
    const canShowProfile = !!musicItem;

    const platformDisplayName = usePluginDisplayName(musicItem?.platform);

    useEffect(() => {
        const escHandler = (evt: KeyboardEvent) => {
            if (evt.code === "Escape") {
                evt.preventDefault();
                musicDetailShownStore.setValue(false);
            }
        };
        window.addEventListener("keydown", escHandler);

        return () => {
            window.removeEventListener("keydown", escHandler);
        };
    }, []);

    /**
     * 给 body 挂一个「详情页打开中」的标记。
     *
     * 详情页是整屏浮层，窄屏（网页版）里顶栏的搜索框会跟它抢位置——
     * iPhone 上搜索框正好压住「关闭歌曲详情页」按钮。
     * 网页版的窄屏样式看到这个标记就把顶栏藏掉：
     * 顶栏本来就被浮层完全盖住，藏掉只是把「盖住」换成「不存在」，
     * 视觉上没差别，但再也不会有层级打架。
     */
    useEffect(() => {
        document.body.classList.toggle("music-detail-open", musicDetailShown);
        return () => {
            document.body.classList.remove("music-detail-open");
        };
    }, [musicDetailShown]);


    return (
        <AnimatedDiv
            showIf={musicDetailShown}
            className="music-detail--container animate__animated background-color"
            mountClassName="animate__slideInUp"
            unmountClassName="animate__slideOutDown"
            onAnimationEnd={() => {
                // hack logic: https://github.com/electron/electron/issues/32341
                // force reflow to refresh drag region
                setTimeout(() => {
                    document.body.style.width = "0";
                    document.body.getBoundingClientRect();
                    document.body.style.width = "";
                }, 200);
            }}
        >
            <div
                className="music-detail-background"
                style={{
                    backgroundImage: `url(${musicItem?.artwork ?? albumImg})`,
                }}
            ></div>
            <Header></Header>
            <div className="music-title" title={displayItem?.title}>
                {displayItem?.title || t("media.unknown_title")}
            </div>
            <div className="music-info">
                <span>
                    <Condition condition={displayItem?.artist}>
                        {displayItem?.artist}
                    </Condition>
                    <Condition condition={displayItem?.album}>
                        {" "}
                        - {displayItem?.album}
                    </Condition>
                </span>
                {musicItem?.platform ? (
                    <Tag fill>{platformDisplayName}</Tag>
                ) : null}
            </div>
            <div className="music-body">
                <div className="music-album-options">
                    <img
                        className="music-album shadow"
                        onError={setFallbackAlbum}
                        src={musicItem?.artwork ?? albumImg}
                    ></img>
                    {canWatchMv || canSearchFullVersion || canSearchMv || canEditMeta || canShowProfile ? (
                        <div className="music-options">
                            {canWatchMv ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.watch_mv")}
                                    onClick={() => {
                                        showMVPlayer({
                                            musicItem,
                                            videoItem: boundMv,
                                        });
                                    }}
                                >
                                    <SvgAsset iconName="motion-play"></SvgAsset>
                                    <span>{t("music_detail.watch_mv")}</span>
                                </div>
                            ) : null}
                            {canSearchFullVersion ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.search_full_version")}
                                    onClick={() => {
                                        showModal("MusicAlternatives", { musicItem });
                                    }}
                                >
                                    <SvgAsset iconName="magnifying-glass"></SvgAsset>
                                    <span>{t("music_detail.search_full_version")}</span>
                                </div>
                            ) : null}
                            {canSearchMv ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.search_mv")}
                                    onClick={() => {
                                        showModal("MusicVideoSearch", { musicItem });
                                    }}
                                >
                                    <SvgAsset iconName="film"></SvgAsset>
                                    <span>{t("music_detail.search_mv")}</span>
                                </div>
                            ) : null}
                            {canSearchMv ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.auto_match_mv")}
                                    onClick={() => {
                                        void runAutoMatchMv(musicItem);
                                    }}
                                >
                                    <SvgAsset iconName="sparkles"></SvgAsset>
                                    <span>{t("music_detail.auto_match_mv")}</span>
                                </div>
                            ) : null}
                            {canEditMeta ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.edit_music_meta")}
                                    onClick={() => {
                                        showModal("EditMusicMeta", { musicItem });
                                    }}
                                >
                                    <SvgAsset iconName="pencil-square"></SvgAsset>
                                    <span>{t("music_detail.edit_music_meta")}</span>
                                </div>
                            ) : null}
                            {canShowProfile ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.song_profile")}
                                    onClick={() => {
                                        /**
                                         * 传 `displayItem`（已套用用户手动改过的歌名/歌手/专辑），
                                         * 与下面「歌手资料」入口保持一致 ——
                                         * 否则歌曲档案仍会用原始条目里的旧歌手名去检索，
                                         * 用户明明改对了名字却查不到资料。
                                         */
                                        showModal("SongProfile", {
                                            musicItem: displayItem ?? musicItem,
                                        });
                                    }}
                                >
                                    <SvgAsset iconName="identification"></SvgAsset>
                                    <span>{t("music_detail.song_profile")}</span>
                                </div>
                            ) : null}
                            {canShowProfile ? (
                                <div
                                    className="music-option-button"
                                    role="button"
                                    title={t("music_detail.artist_profile")}
                                    onClick={() => {
                                        showModal("ArtistProfile", {
                                            artistName: displayItem?.artist,
                                        });
                                    }}
                                >
                                    <SvgAsset iconName="user"></SvgAsset>
                                    <span>{t("music_detail.artist_profile")}</span>
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>

                <Lyric></Lyric>
            </div>
        </AnimatedDiv>
    );
}

MusicDetail.show = () => {
    musicDetailShownStore.setValue(true);
};

MusicDetail.hide = () => {
    musicDetailShownStore.setValue(false);
};

export default MusicDetail;
