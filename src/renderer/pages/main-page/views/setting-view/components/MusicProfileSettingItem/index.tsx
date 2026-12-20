/**
 * 「歌曲 / 歌手档案」设置项（自包含）。
 *
 * 档案数据来自三个公开数据源，全部要求用户自带凭据（BYOK），
 * 项目不内置任何应用级 key：
 *
 * - MusicBrainz：无需 key；非商用免费，核心数据 CC0，商用须向 MetaBrainz 授权
 * - TheAudioDB：需要 apiKey；免费 key 约 30 次/分，**免费 key 不得用于上架应用商店**
 * - Last.fm：复用已配置的 lastfm.apiKey；非商用免费且需 Pro 账号，商用须书面许可
 * - AcoustID（可选）：需要 clientKey；用于本地歌曲的音频指纹识别
 *
 * 这里只做配置与引导；取数链路在 src/renderer/core/artist-profile 与 music-identify。
 */

import { useTranslation } from "react-i18next";

import CheckBoxSettingItem from "../CheckBoxSettingItem";
import InputSettingItem from "../InputSettingItem";
import useAppConfig from "@/hooks/useAppConfig";
import { shellUtil } from "@shared/utils/renderer";

import "./index.scss";

/** 申请 key 的入口（外链） */
const ACOUSTID_REGISTER_URL = "https://acoustid.org/new-application";
const THEAUDIODB_PRICING_URL = "https://www.theaudiodb.com/pricing";
const LASTFM_REGISTER_URL = "https://www.last.fm/api/account/create";

export default function MusicProfileSettingItem() {
    const { t } = useTranslation();
    const acoustidEnabled = !!useAppConfig("acoustid.enabled");
    const acoustidKey = String(useAppConfig("acoustid.clientKey") ?? "").trim();
    const adbKey = String(useAppConfig("theaudiodb.apiKey") ?? "").trim();
    const lastfmKey = String(useAppConfig("lastfm.apiKey") ?? "").trim();

    const openExternal = (url: string) => {
        shellUtil.openExternal(url);
    };

    return (
        <div className="setting-view--music-profile-item">
            <CheckBoxSettingItem
                label={t("settings.network.acoustid_enable")}
                keyPath="acoustid.enabled"
            ></CheckBoxSettingItem>

            <div className="music-profile-fields">
                <InputSettingItem
                    width="100%"
                    label={t("settings.network.acoustid_client_key")}
                    keyPath="acoustid.clientKey"
                    trim
                    disabled={!acoustidEnabled}
                ></InputSettingItem>
            </div>

            <div className="music-profile-fields">
                <InputSettingItem
                    width="100%"
                    label={t("settings.network.theaudiodb_api_key")}
                    keyPath="theaudiodb.apiKey"
                    trim
                ></InputSettingItem>
            </div>

            <div className="music-profile-status">
                <div className="music-profile-status-line">
                    <span>{t("settings.network.musicbrainz_status")}</span>
                    <span className="music-profile-status-value">
                        {t("settings.network.musicbrainz_status_value")}
                    </span>
                </div>
                <div className="music-profile-status-line">
                    <span>{t("settings.network.theaudiodb_status")}</span>
                    <span className="music-profile-status-value">
                        {adbKey
                            ? t("settings.network.key_configured")
                            : t("settings.network.key_missing")}
                    </span>
                </div>
                <div className="music-profile-status-line">
                    <span>{t("settings.network.lastfm_profile_status")}</span>
                    <span className="music-profile-status-value">
                        {lastfmKey
                            ? t("settings.network.key_configured")
                            : t("settings.network.key_missing")}
                    </span>
                </div>
                <div className="music-profile-status-line">
                    <span>{t("settings.network.acoustid_status")}</span>
                    <span className="music-profile-status-value">
                        {!acoustidEnabled
                            ? t("settings.network.acoustid_disabled")
                            : acoustidKey
                                ? t("settings.network.key_configured")
                                : t("settings.network.key_missing")}
                    </span>
                </div>
            </div>

            <div className="music-profile-divider"></div>

            <div className="music-profile-subtitle">
                {t("settings.network.baike_title")}
            </div>

            <CheckBoxSettingItem
                label={t("settings.network.baike_enable")}
                keyPath="baike.enabled"
            ></CheckBoxSettingItem>

            <div className="music-profile-hint">
                {t("settings.network.baike_hint")}
            </div>

            <CheckBoxSettingItem
                label={t("settings.network.wikipedia_enable")}
                keyPath="wikipedia.enabled"
            ></CheckBoxSettingItem>

            <div className="music-profile-hint">
                {t("settings.network.wikipedia_hint")}
            </div>

            <div className="music-profile-hint">
                {t("settings.network.music_profile_hint")}
            </div>

            <div className="music-profile-links">
                <div
                    className="music-profile-link"
                    role="button"
                    onClick={() => {
                        openExternal(ACOUSTID_REGISTER_URL);
                    }}
                >
                    {t("settings.network.acoustid_get_key")}
                </div>
                <div
                    className="music-profile-link"
                    role="button"
                    onClick={() => {
                        openExternal(THEAUDIODB_PRICING_URL);
                    }}
                >
                    {t("settings.network.theaudiodb_get_key")}
                </div>
                <div
                    className="music-profile-link"
                    role="button"
                    onClick={() => {
                        openExternal(LASTFM_REGISTER_URL);
                    }}
                >
                    {t("settings.network.lastfm_get_key")}
                </div>
            </div>

            <div className="music-profile-license">
                {t("settings.network.music_profile_license")}
            </div>
        </div>
    );
}
