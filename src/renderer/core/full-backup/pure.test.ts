import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    buildFullBackupPayload,
    CONFIG_RESTORE_EXCLUDED_KEYS,
    CONFIG_RESTORE_EXCLUDED_PREFIXES,
    FULL_BACKUP_VERSION,
    InvalidFullBackupError,
    JIANGUOYUN_WEBDAV_URL,
    parseFullBackup,
    selectRestorableConfig,
    serializeFullBackup,
} from "./pure.ts";

const SHEETS = [
    { id: "a", title: "歌单A", musicList: [{ platform: "qq", id: "1" }] },
    { id: "b", title: "歌单B" },
];

const CONFIG: Record<string, unknown> = {
    "$schema-version": 1,
    "normal.language": "zh-CN",
    "playMusic.smartTrackTitle": true,
    "lyric.fontSize": 54,
    "network.proxy.password": "proxy-secret",
    "webServer.url": "https://music.example.com",
    "webServer.token": "relay-token",
    "backup.webdav.url": "https://dav.example.com/dav/",
    "backup.webdav.password": "webdav-secret",
    "private.mainWindowSize": { width: 800, height: 600 },
    "shortCut.shortcuts": { "play/pause": { local: ["Space"], global: null } },
    "playMusic.audioOutputDevice": null,
};

const PLAY_STATS: Record<string, unknown> = {
    version: 1,
    updatedAt: 1766320000000,
    tracks: {
        "qq|1": {
            platform: "qq",
            id: "1",
            title: "Song A",
            artist: "Artist A",
            playCount: 3,
            totalSeconds: 420.5,
            lastPlayedAt: 1766320000000,
        },
    },
    days: { "2026-12-21": { playCount: 3, totalSeconds: 420.5 } },
};

describe("完整备份载荷", () => {
    it("坚果云地址与版本常量符合契约", () => {
        assert.equal(JIANGUOYUN_WEBDAV_URL, "https://dav.jianguoyun.com/dav/");
        assert.equal(FULL_BACKUP_VERSION, 1);
    });

    it("构建载荷：带版本、时间戳、歌单、设置和播放统计", () => {
        const now = new Date("2026-12-21T12:34:56.000Z");
        const payload = buildFullBackupPayload(SHEETS, CONFIG, {
            playStats: PLAY_STATS,
            now,
        });
        assert.equal(payload.version, FULL_BACKUP_VERSION);
        assert.equal(payload.createdAt, "2026-12-21T12:34:56.000Z");
        assert.deepEqual(payload.musicSheets, SHEETS);
        assert.deepEqual(payload.appConfig, CONFIG);
        assert.deepEqual(payload.playStats, PLAY_STATS);
    });

    it("构建载荷：没有播放统计时为 null，非对象输入也归为 null", () => {
        assert.equal(buildFullBackupPayload(SHEETS, CONFIG).playStats, null);
        assert.equal(
            buildFullBackupPayload(SHEETS, CONFIG, { playStats: [] }).playStats,
            null,
        );
        assert.equal(
            buildFullBackupPayload(SHEETS, CONFIG, { playStats: "bad" }).playStats,
            null,
        );
    });

    it("构建载荷：设置是快照，后续改动不回写", () => {
        const config = { ...CONFIG };
        const payload = buildFullBackupPayload(SHEETS, config);
        config["normal.language"] = "en-US";
        assert.equal((payload.appConfig as any)["normal.language"], "zh-CN");
    });

    it("构建载荷：歌单不是数组时退化为数组", () => {
        const payload = buildFullBackupPayload(undefined as any, CONFIG);
        assert.deepEqual(payload.musicSheets, []);
    });

    it("序列化后可以完整往返", () => {
        const payload = buildFullBackupPayload(SHEETS, CONFIG, {
            playStats: PLAY_STATS,
            now: new Date("2026-12-21T00:00:00.000Z"),
        });
        const parsed = parseFullBackup(serializeFullBackup(payload));
        assert.equal(parsed.version, FULL_BACKUP_VERSION);
        assert.deepEqual(parsed.sheets, SHEETS);
        assert.deepEqual(parsed.config, CONFIG);
        assert.deepEqual(parsed.playStats, PLAY_STATS);
    });
});

describe("完整备份解析", () => {
    it("兼容旧格式（只有 musicSheets）", () => {
        const parsed = parseFullBackup(JSON.stringify({ musicSheets: SHEETS }));
        assert.equal(parsed.version, 0);
        assert.equal(parsed.config, null);
        assert.equal(parsed.playStats, null);
        assert.deepEqual(parsed.sheets, SHEETS);
    });

    it("兼容上一版格式（musicSheets + appConfig，没有 playStats）", () => {
        const parsed = parseFullBackup(
            JSON.stringify({ version: 1, musicSheets: SHEETS, appConfig: CONFIG }),
        );
        assert.deepEqual(parsed.config, CONFIG);
        assert.equal(parsed.playStats, null);
    });

    it("接受对象入参", () => {
        const parsed = parseFullBackup({
            musicSheets: SHEETS,
            appConfig: CONFIG,
            playStats: PLAY_STATS,
        });
        assert.deepEqual(parsed.config, CONFIG);
        assert.deepEqual(parsed.playStats, PLAY_STATS);
    });

    it("兼容带 UTF-8 BOM 的文本", () => {
        const parsed = parseFullBackup("\uFEFF{\"musicSheets\": []}");
        assert.deepEqual(parsed.sheets, []);
    });

    it("拒绝非法 JSON", () => {
        assert.throws(() => parseFullBackup("{ not json"), InvalidFullBackupError);
    });

    it("拒绝非对象内容", () => {
        assert.throws(() => parseFullBackup("[]"), InvalidFullBackupError);
        assert.throws(() => parseFullBackup("null"), InvalidFullBackupError);
    });

    it("拒绝缺少 musicSheets", () => {
        assert.throws(
            () => parseFullBackup(JSON.stringify({ appConfig: CONFIG })),
            InvalidFullBackupError,
        );
    });

    it("拒绝 musicSheets 不是数组", () => {
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: {} })),
            InvalidFullBackupError,
        );
    });

    it("拒绝歌单项不是对象 / 标题不是字符串 / musicList 不是数组", () => {
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [null] })),
            InvalidFullBackupError,
        );
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [{ title: 123 }] })),
            InvalidFullBackupError,
        );
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [{ musicList: "nope" }] })),
            InvalidFullBackupError,
        );
    });

    it("拒绝 appConfig 不是对象", () => {
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [], appConfig: [] })),
            InvalidFullBackupError,
        );
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [], appConfig: "x" })),
            InvalidFullBackupError,
        );
    });

    it("拒绝 playStats 不是对象", () => {
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [], playStats: [] })),
            InvalidFullBackupError,
        );
        assert.throws(
            () => parseFullBackup(JSON.stringify({ musicSheets: [], playStats: 123 })),
            InvalidFullBackupError,
        );
    });

    it("拒绝高于当前版本的备份", () => {
        assert.throws(
            () =>
                parseFullBackup(
                    JSON.stringify({
                        version: FULL_BACKUP_VERSION + 1,
                        musicSheets: [],
                        appConfig: {},
                    }),
                ),
            InvalidFullBackupError,
        );
    });

    it("version 不是数字时按旧格式处理", () => {
        const parsed = parseFullBackup(
            JSON.stringify({ version: "oops", musicSheets: [], appConfig: {} }),
        );
        assert.equal(parsed.version, 0);
        assert.deepEqual(parsed.config, {});
    });
});

describe("恢复设置的键过滤", () => {
    it("排除前缀与自维护键的常量符合契约", () => {
        assert.deepEqual(CONFIG_RESTORE_EXCLUDED_PREFIXES, [
            "private.",
            "backup.webdav.",
        ]);
        assert.deepEqual(CONFIG_RESTORE_EXCLUDED_KEYS, ["$schema-version"]);
    });

    it("排除设备态、当前 WebDAV 凭据与 schema 版本，保留其余设置", () => {
        const picked = selectRestorableConfig(CONFIG);
        assert.equal(picked["normal.language"], "zh-CN");
        assert.equal(picked["playMusic.smartTrackTitle"], true);
        assert.equal(picked["lyric.fontSize"], 54);
        assert.equal(picked["network.proxy.password"], "proxy-secret");
        assert.equal(picked["webServer.url"], "https://music.example.com");
        assert.equal(picked["webServer.token"], "relay-token");
        assert.equal(picked["playMusic.audioOutputDevice"], null);
        assert.ok(!("$schema-version" in picked));
        assert.ok(!("backup.webdav.url" in picked));
        assert.ok(!("backup.webdav.password" in picked));
        assert.ok(!("private.mainWindowSize" in picked));
        assert.deepEqual(picked["shortCut.shortcuts"], {
            "play/pause": { local: ["Space"], global: null },
        });
    });

    it("knownKeys 白名单：不认识的配置键不写回", () => {
        const picked = selectRestorableConfig(
            { "normal.language": "en-US", "unknown.key": "x", "backup.webdav.url": "u" },
            ["normal.language", "unknown.key2", "backup.webdav.url"],
        );
        assert.deepEqual(picked, { "normal.language": "en-US" });
    });

    it("跳过不可序列化的值与 NaN/Infinity", () => {
        const picked = selectRestorableConfig({
            "normal.language": "zh-CN",
            bad: undefined,
            fn: () => 1,
            nan: Number.NaN,
            inf: Number.POSITIVE_INFINITY,
            nested: [1, "two", null, { ok: true }],
        });
        assert.deepEqual(picked, {
            "normal.language": "zh-CN",
            nested: [1, "two", null, { ok: true }],
        });
    });

    it("输入为空或非对象时返回空对象，且结果是新对象", () => {
        assert.deepEqual(selectRestorableConfig(null), {});
        assert.deepEqual(selectRestorableConfig([] as any), {});
        const picked = selectRestorableConfig(CONFIG);
        assert.notEqual(picked, CONFIG);
    });
});
