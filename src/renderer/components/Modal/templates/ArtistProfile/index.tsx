import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import Base from "../Base";
import "./index.scss";
import Loading from "@/renderer/components/Loading";
import Empty from "@/renderer/components/Empty";
import { showModal } from "@renderer/components/Modal";
import { useArtistProfile, useLastFmKeyMissing } from "@renderer/core/artist-profile/use-profile";
import { shellUtil } from "@shared/utils/renderer";
import { setFallbackAlbum } from "@renderer/utils/img-on-error";
import albumImg from "@/assets/imgs/album-cover.jpg";

interface IBackToSong {
    musicItem?: IMusic.IMusicItem;
    recordingMbid?: string;
    artistMbid?: string;
    resolvedTitle?: string;
    resolvedArtist?: string;
}

interface IProps {
    /** MusicBrainz artist MBID */
    artistMbid?: string;
    /** 歌手名（无 MBID 时按名称查询） */
    artistName?: string;
    /** 从歌曲档案页跳转过来时携带的还原信息，用于「返回歌曲档案」 */
    backToSong?: IBackToSong;
}

export default function ArtistProfile(props: IProps) {
    const { artistMbid, artistName, backToSong } = props;
    const { t } = useTranslation();
    const { stage, data, note, reload } = useArtistProfile(
        artistMbid,
        artistName,
    );
    /** 未配置 Last.fm API Key → 该源整条不可用，给用户一句提示 */
    const lastfmKeyMissing = useLastFmKeyMissing();

    const sourceLabel = useMemo(
        () => (source?: string) => {
            switch (source) {
                case "musicbrainz":
                    return t("modal.artist_profile_source_musicbrainz");
                case "theaudiodb":
                    return t("modal.artist_profile_source_theaudiodb");
                case "lastfm":
                    return t("modal.artist_profile_source_lastfm");
                case "itunes":
                    return t("modal.artist_profile_source_itunes");
                case "baike":
                    return t("modal.artist_profile_source_baike");
                case "wikipedia":
                    return t("modal.artist_profile_source_wikipedia");
                default:
                    return "";
            }
        },
        [t],
    );

    const cover = data?.images.find((img) => img.kind === "thumb")?.url;
    const fanart = data?.images.find((img) => img.kind === "fanart")?.url;

    const backToSongProfile = () => {
        if (!backToSong) {
            return;
        }
        showModal("SongProfile", {
            musicItem: backToSong.musicItem,
            resolvedRecordingMbid: backToSong.recordingMbid,
            resolvedArtistMbid: backToSong.artistMbid,
            resolvedTitle: backToSong.resolvedTitle,
            resolvedArtist: backToSong.resolvedArtist,
        });
    };

    return (
        <Base defaultClose withBlur={false}>
            <div className="modal--artist-profile-container shadow backdrop-color">
                <Base.Header>
                    <div className="header-title">
                        {data?.name || artistName || t("modal.artist_profile")}
                    </div>
                </Base.Header>
                <div className="artist-profile-body">
                    {stage === "loading" ? (
                        <Loading></Loading>
                    ) : stage === "failed" || !data ? (
                        <>
                            <Empty></Empty>
                            <div className="hint">
                                {note === "no_artist"
                                    ? t("modal.artist_profile_no_artist")
                                    : note === "artist_not_real"
                                        ? t(
                                            "modal.artist_profile_artist_not_real",
                                        )
                                        : t("modal.artist_profile_unavailable")}
                            </div>
                            {note === "artist_not_real" ? (
                                <div className="hint hint--dim">
                                    {t(
                                        "modal.artist_profile_artist_not_real_hint",
                                    )}
                                </div>
                            ) : null}
                        </>
                    ) : (
                        <>
                            {fanart ? (
                                <div
                                    className="artist-banner"
                                    style={{
                                        backgroundImage: `url(${fanart})`,
                                    }}
                                />
                            ) : null}
                            <div className="artist-header">
                                <img
                                    className="artist-avatar"
                                    src={cover ?? albumImg}
                                    onError={setFallbackAlbum}
                                ></img>
                                <div className="artist-meta">
                                    <div className="artist-name">
                                        {data.name || "-"}
                                    </div>
                                    {data.formedYear ? (
                                        <div className="artist-formed">
                                            {t("modal.artist_profile_formed")}{" "}
                                            {String(data.formedYear.value)}
                                            <span className="source">
                                                {sourceLabel(data.formedYear.source)}
                                            </span>
                                        </div>
                                    ) : null}
                                    {data.country ? (
                                        <div className="artist-country">
                                            {data.country.value}
                                            <span className="source">
                                                {sourceLabel(data.country.source)}
                                            </span>
                                        </div>
                                    ) : null}
                                    {data.listeners ? (
                                        <div className="artist-stat">
                                            {t("modal.artist_profile_listeners")}{" "}
                                            {String(data.listeners.value)}
                                            <span className="source">
                                                {sourceLabel(data.listeners.source)}
                                            </span>
                                        </div>
                                    ) : null}
                                </div>
                            </div>

                            <section className="profile-block">
                                <h3 className="block-title">
                                    {t("modal.artist_profile_bio")}
                                </h3>
                                {data.bio ? (
                                    <p className="paragraph">
                                        {data.bio.value}
                                        <span className="source">
                                            {sourceLabel(data.bio.source)}
                                        </span>
                                        {data.bio.link ? (
                                            <span
                                                className="source bio-link"
                                                role="button"
                                                onClick={() => {
                                                    shellUtil.openExternal(
                                                        data.bio?.link ?? "",
                                                    );
                                                }}
                                            >
                                                {t("modal.artist_profile_bio_link")}
                                            </span>
                                        ) : null}
                                    </p>
                                ) : (
                                    <p className="paragraph paragraph--dim">
                                        {t("modal.artist_profile_bio_empty")}
                                    </p>
                                )}
                            </section>

                            {data.genres.length ? (
                                <section className="profile-block">
                                    <h3 className="block-title">
                                        {t("modal.artist_profile_genres")}
                                    </h3>
                                    <div className="tag-row">
                                        {data.genres.map((genre) => (
                                            <span className="tag" key={genre.value}>
                                                {genre.value}
                                                <span className="source">
                                                    {sourceLabel(genre.source)}
                                                </span>
                                            </span>
                                        ))}
                                    </div>
                                </section>
                            ) : null}

                            {data.similar.length ? (
                                <section className="profile-block">
                                    <h3 className="block-title">
                                        {t("modal.artist_profile_similar")}
                                    </h3>
                                    <div className="similar-list">
                                        {data.similar.map((artist) => (
                                            <div
                                                className="similar-item"
                                                key={artist.name}
                                                role="button"
                                                onClick={() => {
                                                    showModal("ArtistProfile", {
                                                        artistMbid: artist.mbid,
                                                        artistName: artist.name,
                                                        // 透传返回链：相似艺人页也能回到原歌曲档案
                                                        backToSong,
                                                    });
                                                }}
                                            >
                                                {artist.name}
                                                <span className="source">
                                                    {sourceLabel(artist.source)}
                                                </span>
                                            </div>
                                        ))}
                                    </div>
                                </section>
                            ) : null}

                            {data.tags.length ? (
                                <section className="profile-block">
                                    <h3 className="block-title">
                                        {t("modal.artist_profile_tags")}
                                    </h3>
                                    <div className="tag-row">
                                        {data.tags.map((tag) => (
                                            <span className="tag" key={tag.value}>
                                                {tag.value}
                                            </span>
                                        ))}
                                    </div>
                                </section>
                            ) : null}

                            <section className="profile-block">
                                <h3 className="block-title">
                                    {t("modal.artist_profile_sources")}
                                </h3>
                                <div className="source-list">
                                    <span
                                        className="source-item"
                                        data-active={data.availability.musicbrainz}
                                    >
                                        MusicBrainz
                                    </span>
                                    <span
                                        className="source-item"
                                        data-active={data.availability.theaudiodb}
                                    >
                                        TheAudioDB
                                    </span>
                                    <span
                                        className="source-item"
                                        data-active={data.availability.lastfm}
                                    >
                                        Last.fm
                                    </span>
                                    <span
                                        className="source-item"
                                        data-active={data.availability.itunes}
                                    >
                                        iTunes
                                    </span>
                                    <span
                                        className="source-item"
                                        data-active={data.availability.baike}
                                    >
                                        {t("modal.artist_profile_source_baike")}
                                    </span>
                                    <span
                                        className="source-item"
                                        data-active={data.availability.wikipedia}
                                    >
                                        {t("modal.artist_profile_source_wikipedia")}
                                    </span>
                                </div>
                                {data.availability.lastfm ? (
                                    <div className="powered-by">
                                        {t("modal.artist_profile_powered_by")}{" "}
                                        <span
                                            className="powered-by-link"
                                            role="button"
                                            onClick={() => {
                                                shellUtil.openExternal(
                                                    "https://www.last.fm",
                                                );
                                            }}
                                        >
                                            last.fm
                                        </span>
                                    </div>
                                ) : null}
                                {lastfmKeyMissing ? (
                                    <div className="data-notice">
                                        {t(
                                            "modal.artist_profile_lastfm_key_missing",
                                        )}
                                    </div>
                                ) : null}
                                <div className="data-notice">
                                    {t("modal.artist_profile_data_notice")}
                                </div>
                            </section>
                        </>
                    )}

                    <div className="action-row">
                        <div
                            className="action-button"
                            role="button"
                            onClick={() => {
                                reload();
                            }}
                        >
                            {t("modal.artist_profile_refresh")}
                        </div>
                        {backToSong ? (
                            <div
                                className="action-button action-button--primary"
                                role="button"
                                onClick={backToSongProfile}
                            >
                                {t("modal.artist_profile_back_to_song")}
                            </div>
                        ) : null}
                    </div>
                </div>
            </div>
        </Base>
    );
}
