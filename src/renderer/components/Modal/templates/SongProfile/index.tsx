import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import Base from "../Base";
import "./index.scss";
import Loading from "@/renderer/components/Loading";
import Empty from "@/renderer/components/Empty";
import { showModal } from "@renderer/components/Modal";
import { useSongProfile, useLastFmKeyMissing } from "@renderer/core/artist-profile/use-profile";
import { shellUtil } from "@shared/utils/renderer";

interface IProps {
    musicItem?: IMusic.IMusicItem;
    /**
     * 从歌手档案页返回时复用已解析的身份，跳过识别链。
     * 不传则按 musicItem 走正常识别流程。
     */
    resolvedRecordingMbid?: string;
    resolvedArtistMbid?: string;
    resolvedTitle?: string;
    resolvedArtist?: string;
}

/** 来源标注：把内部 source 映射成可读文案 */
function useSourceLabel() {
    const { t } = useTranslation();
    return useMemo(
        () => (source?: string) => {
            switch (source) {
                case "musicbrainz":
                    return t("modal.song_profile_source_musicbrainz");
                case "theaudiodb":
                    return t("modal.song_profile_source_theaudiodb");
                case "lastfm":
                    return t("modal.song_profile_source_lastfm");
                case "itunes":
                    return t("modal.song_profile_source_itunes");
                case "local":
                    return t("modal.song_profile_source_local");
                default:
                    return "";
            }
        },
        [t],
    );
}

export default function SongProfile(props: IProps) {
    const { musicItem } = props;
    const { t } = useTranslation();
    const sourceLabel = useSourceLabel();
    const { stage, data, artistMbid, recordingMbid, note, reload } =
        useSongProfile(musicItem, props);
    /** 未配置 Last.fm API Key → 该源整条不可用，给用户一句提示 */
    const lastfmKeyMissing = useLastFmKeyMissing();

    const writers = data?.writers ?? [];
    const genres = data?.genres ?? [];
    /**
     * 「查看歌手档案」的可用性：MBID 或歌手名任一存在即可跳转。
     * 歌手档案页已支持无 MBID 时按名称查 TheAudioDB，因此不必再被
     * 不稳定的 MusicBrainz 识别结果门控（否则 MB 503 时按钮常年灰色）。
     */
    const artistNameForProfile =
        data?.artist || musicItem?.artist || undefined;
    const canViewArtist = Boolean(artistMbid || artistNameForProfile);
    /** 有可用资料时显示来源分栏 */
    const hasSources =
        !!data &&
        (data.availability.musicbrainz ||
            data.availability.theaudiodb ||
            data.availability.lastfm ||
            data.availability.itunes);

    return (
        <Base defaultClose withBlur={false}>
            <div className="modal--song-profile-container shadow backdrop-color">
                <Base.Header>
                    <div className="header-title">{t("modal.song_profile")}</div>
                </Base.Header>
                <div className="song-profile-body">
                    {stage === "loading" ? (
                        <Loading></Loading>
                    ) : stage === "failed" || !data ? (
                        <>
                            <Empty></Empty>
                            <div className="hint">
                                {note === "not_matched"
                                    ? t("modal.song_profile_not_matched")
                                    : note === "artist_not_real"
                                        ? t("modal.song_profile_artist_not_real")
                                        : t("modal.song_profile_unavailable")}
                            </div>
                            <div className="hint hint--dim">
                                {note === "artist_not_real"
                                    ? t(
                                        "modal.song_profile_artist_not_real_hint",
                                    )
                                    : t("modal.song_profile_not_matched_hint")}
                            </div>
                        </>
                    ) : (
                        <>
                            <section className="profile-block">
                                <h3 className="block-title">
                                    {t("modal.song_profile_basic")}
                                </h3>
                                <div className="field">
                                    <span className="label">
                                        {t("modal.song_profile_title")}
                                    </span>
                                    <span className="value">{data.title || "-"}</span>
                                </div>
                                <div className="field">
                                    <span className="label">
                                        {t("modal.song_profile_artist")}
                                    </span>
                                    <span className="value">{data.artist || "-"}</span>
                                </div>
                                <div className="field">
                                    <span className="label">
                                        {t("modal.song_profile_year")}
                                    </span>
                                    <span className="value">
                                        {data.year
                                            ? String(data.year.value)
                                            : t("modal.song_profile_unknown")}
                                        {data.year ? (
                                            <span className="source">
                                                {sourceLabel(data.year.source)}
                                            </span>
                                        ) : null}
                                    </span>
                                </div>
                                <div className="field">
                                    <span className="label">
                                        {t("modal.song_profile_release_date")}
                                    </span>
                                    <span className="value">
                                        {data.releaseDate?.value ??
                                            t("modal.song_profile_unknown")}
                                    </span>
                                </div>
                            </section>

                            {genres.length ? (
                                <section className="profile-block">
                                    <h3 className="block-title">
                                        {t("modal.song_profile_genres")}
                                    </h3>
                                    <div className="tag-row">
                                        {genres.map((genre) => (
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

                            {writers.length ? (
                                <section className="profile-block">
                                    <h3 className="block-title">
                                        {t("modal.song_profile_writers")}
                                    </h3>
                                    <div className="tag-row">
                                        {writers.map((writer) => (
                                            <span className="tag" key={writer.value}>
                                                {writer.value}
                                            </span>
                                        ))}
                                    </div>
                                </section>
                            ) : null}

                            <section className="profile-block">
                                <h3 className="block-title">
                                    {t("modal.song_profile_background")}
                                </h3>
                                {data.background ? (
                                    <p className="paragraph">
                                        {data.background.value}
                                        <span className="source">
                                            {sourceLabel(data.background.source)}
                                        </span>
                                    </p>
                                ) : (
                                    <p className="paragraph paragraph--dim">
                                        {t("modal.song_profile_background_empty")}
                                    </p>
                                )}
                            </section>

                            <section className="profile-block">
                                <h3 className="block-title">
                                    {t("modal.song_profile_awards")}
                                </h3>
                                <p className="paragraph paragraph--dim">
                                    {t("modal.song_profile_awards_unavailable")}
                                </p>
                            </section>

                            {hasSources ? (
                                <section className="profile-block">
                                    <h3 className="block-title">
                                        {t("modal.song_profile_sources")}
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
                                    </div>
                                    {data.availability.lastfm ? (
                                        <div className="powered-by">
                                            {t("modal.song_profile_powered_by")}{" "}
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
                                                "modal.song_profile_lastfm_key_missing",
                                            )}
                                        </div>
                                    ) : null}
                                    <div className="data-notice">
                                        {t("modal.song_profile_data_notice")}
                                    </div>
                                </section>
                            ) : null}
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
                            {t("modal.song_profile_refresh")}
                        </div>
                        <div
                            className="action-button"
                            data-disabled={!canViewArtist}
                            role="button"
                            onClick={() => {
                                if (!canViewArtist) {
                                    return;
                                }
                                showModal("ArtistProfile", {
                                    artistMbid,
                                    artistName: artistNameForProfile,
                                    // 透传还原信息：歌手档案页据此提供「返回歌曲档案」
                                    backToSong: {
                                        musicItem,
                                        recordingMbid,
                                        artistMbid,
                                        resolvedTitle: data?.title || musicItem?.title,
                                        resolvedArtist:
                                            data?.artist || musicItem?.artist,
                                    },
                                });                            
                            }}
                        >
                            {t("modal.song_profile_view_artist")}
                        </div>
                    </div>
                </div>
            </div>
        </Base>
    );
}
