import "./index.scss";
import RadioGroupSettingItem from "../../components/RadioGroupSettingItem";
import CheckBoxSettingItem from "../../components/CheckBoxSettingItem";
import { useOutputAudioDevices } from "@/hooks/useMediaDevices";
import ListBoxSettingItem from "../../components/ListBoxSettingItem";
import trackPlayer from "@renderer/core/track-player";
import { useTranslation } from "react-i18next";
import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import InputSettingItem from "../../components/InputSettingItem";
import { clampMinutes, SleepTimerMode } from "@renderer/core/sleep-timer/pure";
import { clampSubsetSize } from "@renderer/core/playlist-subset/pure";
import SourceMapSettingItem from "../../components/SourceMapSettingItem";


export default function PlayMusic() {
    const audioDevices = useOutputAudioDevices();
    const { t } = useTranslation();
    const sleepTimerMode = useAppConfig("sleepTimer.mode");

    return (
        <div className="setting-view--play-music-container">
            <CheckBoxSettingItem
                keyPath="playMusic.caseSensitiveInSearch"
                label={t("settings.play_music.case_sensitive_in_search")}
            ></CheckBoxSettingItem>
            <CheckBoxSettingItem
                keyPath="playMusic.smartTrackTitle"
                label={t("settings.play_music.smart_track_title")}
            ></CheckBoxSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.default_play_quality")}
                keyPath="playMusic.defaultQuality"
                options={[
                    "low",
                    "standard",
                    "high",
                    "super",
                ]}
                renderItem={it => t("media.music_quality_" + it)}

            ></RadioGroupSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.when_quality_missing")}
                keyPath="playMusic.whenQualityMissing"
                options={["lower", "higher", "skip"]}
                renderItem={it => t("settings.play_music.play_" + it + "_quality_version")}
            ></RadioGroupSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.when_play_error")}
                keyPath="playMusic.playError"
                options={["pause", "skip"]}
                renderItem={it => {
                    if (it === "pause") {
                        return t("settings.play_music.pause");
                    } else {
                        return t("settings.play_music.skip_to_next");
                    }
                }}
            ></RadioGroupSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.double_click_music_list")}
                keyPath="playMusic.clickMusicList"
                options={["normal", "replace"]}
                renderItem={it => {
                    if (it === "normal") {
                        return t("settings.play_music.add_music_to_playlist");
                    } else {
                        return t("settings.play_music.replace_playlist_with_musiclist");
                    }
                }}

            ></RadioGroupSettingItem>
            <ListBoxSettingItem
                label={t("settings.play_music.audio_output_device")}
                keyPath="playMusic.audioOutputDevice"
                renderItem={(item) => {
                    return item ? item.label : t("common.default");
                }}
                width={"320px"}
                onChange={async (evt, item) => {
                    evt.preventDefault();
                    await trackPlayer.setAudioOutputDevice(item.deviceId);
                    AppConfig.setConfig({
                        "playMusic.audioOutputDevice": item.toJSON(),
                    });
                }}
                options={audioDevices}
            ></ListBoxSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.when_device_removed")}
                keyPath="playMusic.whenDeviceRemoved"
                renderItem={it => {
                    if (it === "pause") {
                        return t("settings.play_music.pause");
                    } else {
                        return t("settings.play_music.continue_playing");
                    }
                }}
                options={["pause", "play"]}
            ></RadioGroupSettingItem>
            <RadioGroupSettingItem
                label={t("settings.play_music.sleep_timer")}
                keyPath="sleepTimer.mode"
                options={["off", "duration", "endOfQueue"] as SleepTimerMode[]}
                renderItem={it => {
                    if (it === "off") {
                        return t("settings.play_music.sleep_timer_off");
                    } else if (it === "duration") {
                        return t("settings.play_music.sleep_timer_duration");
                    } else {
                        return t("settings.play_music.sleep_timer_end_of_queue");
                    }
                }}
            ></RadioGroupSettingItem>
            {sleepTimerMode === "duration" ? (
                <InputSettingItem
                    label={t("settings.play_music.sleep_timer_minutes")}
                    keyPath="sleepTimer.durationMinutes"
                    type="number"
                    width={120}
                    onChange={(event, value) => {
                        // 钳制到 1–600；非法值回退默认。InputSettingItem 原生会写字符串，
                        // 这里 preventDefault 后自己写数字，保证 config 类型正确。
                        event.preventDefault();
                        AppConfig.setConfig({
                            "sleepTimer.durationMinutes": clampMinutes(value),
                        });
                    }}
                ></InputSettingItem>
            ) : null}
            <InputSettingItem
                label={t("settings.play_music.random_subset_size")}
                keyPath="playMusic.randomSubsetSize"
                type="number"
                width={120}
                onChange={(event, value) => {
                    // 钳制到 1–999；非法值回退默认 20。
                    // preventDefault 后自己写数字，保证 config 类型正确。
                    event.preventDefault();
                    AppConfig.setConfig({
                        "playMusic.randomSubsetSize": clampSubsetSize(value),
                    });
                }}
            ></InputSettingItem>

            {/* 换源映射表维护：手动清理指向已失效目标的僵尸映射 */}
            <SourceMapSettingItem />
        </div>
    );
}
