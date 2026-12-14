import SvgAsset from "@/renderer/components/SvgAsset";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import "./index.scss";

import Tag from "@/renderer/components/Tag";
import { secondsToDuration } from "@/common/time-util";
import MusicFavorite from "@/renderer/components/MusicFavorite";
import MusicDetail, { useMusicDetailShown } from "@/renderer/components/MusicDetail";
import albumImg from "@/assets/imgs/album-cover.jpg";
import { useTranslation } from "react-i18next";
import { useCurrentMusic, useProgress } from "@renderer/core/track-player/hooks";
import { hidePanel, showPanel } from "@renderer/components/Panel";
import MusicDownloaded from "@renderer/components/MusicDownloaded";
import PluginManager, { usePluginDisplayName } from "@shared/plugin-manager/renderer";
import { useMemo } from "react";
import { useMusicMeta } from "@/renderer/core/music-meta";
import { resolveMusicItem, useTitleCorpusVersion } from "@renderer/core/track-title";
import AudioQualityBadge from "../AudioQualityBadge";

export default function MusicInfo() {
    const musicItem = useCurrentMusic();
    const musicDetailShown = useMusicDetailShown();
    const musicMeta = useMusicMeta();
    const corpusVersion = useTitleCorpusVersion();
    /** 展示用：与播放统计共用同一套解析口径（语料库 + 启发式 + 用户手动改过的信息） */
    const effective = useMemo(
        () => (musicItem ? resolveMusicItem(musicItem) : null),
        [musicItem, musicMeta, corpusVersion],
    );

    const { t } = useTranslation();

    const effectiveTitle = effective?.title ?? "";
    const effectiveArtist = effective?.artist ?? "";
    /** 改写过才提示原始值，保证原始信息始终可查 */
    const originalTooltip = effective
        ? [
            effective.title !== effective.originalTitle
                ? t("music_bar.original_title", { title: effective.originalTitle })
                : "",
            effective.artist !== effective.originalArtist
                ? t("music_bar.original_artist", { artist: effective.originalArtist })
                : "",
        ].filter(Boolean).join("\n")
        : "";

    const platformDisplayName = usePluginDisplayName(musicItem?.platform);

    function toggleMusicDetail() {
        if (musicDetailShown) {
            MusicDetail.hide();
        } else {
            MusicDetail.show();
            hidePanel();
        }
    }

    return (
        <div className="music-info-outer-container">
            <div data-detail-shown={musicDetailShown} className="music-info-content-container">
                <div className="music-info-container">
                    {!musicItem ? null : (
                        <>
                            <img
                                role="button"
                                className="music-cover"
                                src={musicItem.artwork ?? albumImg}
                                onError={setFallbackAlbum}
                            ></img>

                            <div
                                className="open-detail"
                                role="button"
                                title={musicDetailShown ? t("music_bar.close_music_detail_page") : t("music_bar.open_music_detail_page")}
                                onClick={toggleMusicDetail}
                            >
                                <SvgAsset
                                    iconName={
                                        musicDetailShown ? "chevron-double-down" : "chevron-double-up"
                                    }
                                ></SvgAsset>
                            </div>
                            <div className="music-info">
                                <div className="music-title">
                                    <span role="button" onClick={toggleMusicDetail}
                                        title={originalTooltip || effectiveTitle}>{effectiveTitle}</span>
                                    <Tag
                                        fill
                                        style={{
                                            fontSize: "0.9rem",
                                        }}
                                    >
                                        {platformDisplayName}
                                    </Tag>
                                    <AudioQualityBadge></AudioQualityBadge>
                                </div>
                                <div className="music-artist">
                                    <div className="artist" title={originalTooltip || effectiveArtist}>{effectiveArtist}</div>
                                    <Progress></Progress>
                                    <MusicFavorite musicItem={musicItem} size={18}></MusicFavorite>
                                </div>
                            </div>
                        </>
                    )}
                </div>
            </div>
            <div data-detail-shown={musicDetailShown}
                className="music-info-content-container music-info-operations-container">
                <div
                    className="open-detail"
                    role="button"
                    title={musicDetailShown ? t("music_bar.close_music_detail_page") : t("music_bar.open_music_detail_page")}
                    onClick={toggleMusicDetail}
                >
                    <SvgAsset
                        iconName={
                            musicDetailShown ? "chevron-double-down" : "chevron-double-up"
                        }
                    ></SvgAsset>
                </div>
                <MusicFavorite musicItem={musicItem} size={22}></MusicFavorite>
                <MusicDownloaded musicItem={musicItem} size={22}></MusicDownloaded>
                <div role="button"
                    data-disabled={!PluginManager.isSupportFeatureMethod(musicItem?.platform, "getMusicComments")}
                    onClick={() => {
                        showPanel("MusicComment", {
                            musicItem: musicItem,
                            coverHeader: true,
                        });
                    }}>
                    <SvgAsset iconName="chat-bubble-left-ellipsis" size={22}></SvgAsset>
                </div>
                <div className="music-info-operation-divider"></div>
                <Progress></Progress>
            </div>
        </div>
    );
}

function Progress() {
    const { currentTime, duration } = useProgress();
    return (
        <div className="progress">
            {isFinite(duration)
                ? `${secondsToDuration(currentTime)}/${secondsToDuration(duration)}`
                : null}
        </div>
    );
}
