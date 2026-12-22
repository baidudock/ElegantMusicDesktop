import "./index.scss";
import MusicSheet from "@/renderer/core/music-sheet";
import { toast } from "react-toastify";
import RadioGroupSettingItem from "../../components/RadioGroupSettingItem";
import InputSettingItem from "../../components/InputSettingItem";
import { AuthType, createClient } from "webdav";
import BackupResume from "@/renderer/core/backup-resume";
import { InvalidBackupPayloadError } from "@/renderer/core/backup-resume/pure";
import { buildExportFileName } from "@/renderer/core/music-sheet/common/export-util";
import {
    getPlayStatsSnapshot,
    restorePlayStats,
} from "@/renderer/core/play-stats";
import { getUserPreferenceIDB } from "@/renderer/utils/user-perference";
import {
    buildFullBackupPayload,
    InvalidFullBackupError,
    JIANGUOYUN_WEBDAV_URL,
    parseFullBackup,
    selectRestorableConfig,
    serializeFullBackup,
} from "@/renderer/core/full-backup/pure";
import { IAppConfig } from "@/types/app-config";
import { useTranslation } from "react-i18next";
import AppConfig from "@shared/app-config/renderer";
import { dialogUtil, fsUtil } from "@shared/utils/renderer";

/** 远端备份目录与文件名沿用旧版，保证已存在的备份仍能被恢复 */
const WEBDAV_BACKUP_DIR = "/MusicFree";
const WEBDAV_BACKUP_FILE = "/MusicFree/MusicFreeBackup.json";

/** 三项配置缺一不可，返回 null 时由调用方提示用户补全 */
function createWebdavClient() {
    const url = AppConfig.getConfig("backup.webdav.url");
    const username = AppConfig.getConfig("backup.webdav.username");
    const password = AppConfig.getConfig("backup.webdav.password");
    if (!(url && username && password)) {
        return null;
    }
    return createClient(url, {
        authType: AuthType.Password,
        username,
        password,
    });
}

/**
 * 完整备份内容：歌单 + 全部应用设置（含 webServer.url / token）+ 播放统计。
 * 文件备份与 WebDAV 在线备份共用这一份格式。
 */
async function buildFullBackupData() {
    const sheetDetails = await MusicSheet.frontend.exportAllSheetDetails();
    // 优先取持久化值；runtime 尚未挂载或首次启动为空时用内存快照兜底
    const playStats =
        (await getUserPreferenceIDB("playStats")) ?? getPlayStatsSnapshot();
    return serializeFullBackup(
        buildFullBackupPayload(sheetDetails, { ...AppConfig.getAllConfig() }, { playStats }),
    );
}

/**
 * 从备份内容恢复：歌单沿用 BackupResume 的原子恢复；
 * 备份里带 appConfig / playStats 时再恢复设置与播放统计。
 * 旧格式（只有 musicSheets）也能走这条路径，只恢复歌单。
 */
async function resumeFromBackupData(
    raw: string | Record<string, any>,
    overwrite: boolean,
) {
    const parsed = parseFullBackup(raw);
    await BackupResume.resume(raw, overwrite);
    if (parsed.config) {
        const patch = selectRestorableConfig(
            parsed.config,
            Object.keys(AppConfig.getAllConfig()),
        );
        if (Object.keys(patch).length > 0) {
            AppConfig.setConfig(patch as IAppConfig);
        }
    }
    restorePlayStats(parsed.playStats);
}

export default function Backup() {
    const { t } = useTranslation();

    function showResumeError(e: any) {
        if (
            e instanceof InvalidBackupPayloadError ||
            e instanceof InvalidFullBackupError
        ) {
            // 备份文件结构不对 —— 现有歌单一个都没动
            toast.error(t("side_bar.import_sheet_invalid"));
            return;
        }
        toast.error(
            t("settings.backup.resume_fail", {
                reason: e?.message,
            }),
        );
    }

    async function onBackupClick() {
        const client = createWebdavClient();
        if (!client) {
            toast.error(t("settings.backup.webdav_data_not_complete"));
            return;
        }
        try {
            const backUp = await buildFullBackupData();
            if (!(await client.exists(WEBDAV_BACKUP_DIR))) {
                await client.createDirectory(WEBDAV_BACKUP_DIR);
            }
            await client.putFileContents(WEBDAV_BACKUP_FILE, backUp, {
                overwrite: true,
            });
            toast.success(t("settings.backup.backup_success"));
        } catch (e) {
            toast.error(
                t("settings.backup.backup_fail", {
                    reason: e?.message,
                }),
            );
        }
    }

    async function onResumeClick() {
        const client = createWebdavClient();
        if (!client) {
            toast.error(t("settings.backup.webdav_data_not_complete"));
            return;
        }
        try {
            if (!(await client.exists(WEBDAV_BACKUP_FILE))) {
                throw new Error(
                    t("settings.backup.webdav_backup_file_not_exist"),
                );
            }
            const resumeData = (await client.getFileContents(
                WEBDAV_BACKUP_FILE,
                {
                    format: "text",
                },
            )) as string;
            await resumeFromBackupData(
                resumeData,
                AppConfig.getConfig("backup.resumeBehavior") === "overwrite",
            );
            toast.success(t("settings.backup.resume_success"));
        } catch (e) {
            showResumeError(e);
        }
    }

    return (
        <div className="setting-view--backup-container">
            <RadioGroupSettingItem
                keyPath="backup.resumeBehavior"
                options={[
                    "append",
                    "overwrite",
                ]}
                renderItem={(item) => t("settings.backup.resume_mode_" + item)}
            ></RadioGroupSettingItem>
            <div className={"label-container"}>
                {t("settings.backup.backup_by_file")}
            </div>
            <div className="backup-hint">
                {t("settings.backup.file_backup_hint")}
            </div>
            <div className="setting-row backup-row">
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={async () => {
                        try {
                            const result = await dialogUtil.showSaveDialog({
                                // 与「我的歌单 → 导出全部歌单」同一套命名规则：
                                // ElegantMusic-备份-YYYY-MM-DD.json，用户仍可自行改名
                                defaultPath: buildExportFileName(
                                    t("settings.backup.backup_file_default_name"),
                                ),
                                properties: ["showOverwriteConfirmation", "createDirectory"],
                                filters: [
                                    {
                                        name: t("settings.backup.musicfree_backup_file"),
                                        extensions: ["json", "txt"],
                                    },
                                ],
                                title: t("settings.backup.backup_to"),
                            });
                            if (!result.canceled && result.filePath) {
                                const backUp = await buildFullBackupData();
                                await fsUtil.writeFile(result.filePath, backUp, "utf-8");
                                toast.success(t("settings.backup.backup_success"));
                            }
                        } catch (e) {
                            toast.error(
                                t("settings.backup.backup_fail", {
                                    reason: e?.message,
                                }),
                            );
                        }
                    }}
                >
                    {t("settings.backup.backup_all_data")}
                </div>
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={async () => {
                        const result = await dialogUtil.showOpenDialog({
                            properties: ["openFile"],
                            filters: [
                                {
                                    name: t("settings.backup.musicfree_backup_file"),
                                    extensions: ["json", "txt"],
                                },
                            ],
                            title: t("common.open"),
                        });
                        if (!result.canceled && result.filePaths) {
                            try {
                                const rawSheets = (await fsUtil.readFile(
                                    result.filePaths[0],
                                    "utf-8",
                                )) as string;

                                await resumeFromBackupData(
                                    rawSheets,
                                    AppConfig.getConfig("backup.resumeBehavior") === "overwrite",
                                );

                                toast.success(
                                    t("settings.backup.resume_success"),
                                );
                            } catch (e) {
                                showResumeError(e);
                            }
                        }
                    }}
                >
                    {t("settings.backup.resume_all_data")}
                </div>
            </div>
            <div className={"label-container setting-row"}>
                {t("settings.backup.backup_by_webdav")}
            </div>
            <div className="backup-hint">
                {t("settings.backup.full_backup_hint")}
            </div>
            <div className="backup-hint">
                {t("settings.backup.restore_excluded_hint")}
            </div>
            <div className="setting-row backup-shortcut-row">
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={() => {
                        AppConfig.setConfig({
                            "backup.webdav.url": JIANGUOYUN_WEBDAV_URL,
                        });
                        toast.success(t("settings.backup.jianguoyun_filled"));
                    }}
                >
                    {t("settings.backup.use_jianguoyun")}
                </div>
                <span className="backup-hint">
                    {t("settings.backup.jianguoyun_hint")}
                </span>
            </div>
            <div className="webdav-backup-container">
                <InputSettingItem
                    width="100%"
                    label={t("settings.backup.webdav_server_url")}
                    trim
                    keyPath="backup.webdav.url"
                ></InputSettingItem>
                <InputSettingItem
                    width="100%"
                    label={t("settings.backup.username")}
                    trim
                    keyPath="backup.webdav.username"
                ></InputSettingItem>
                <InputSettingItem
                    width="100%"
                    label={t("settings.backup.password")}
                    type="password"
                    trim
                    keyPath="backup.webdav.password"
                ></InputSettingItem>
            </div>
            <div className="setting-row backup-row">
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={onBackupClick}
                >
                    {t("settings.backup.backup_all_data")}
                </div>
                <div
                    role="button"
                    data-type="normalButton"
                    onClick={onResumeClick}
                >
                    {t("settings.backup.resume_all_data")}
                </div>
            </div>
        </div>
    );
}
