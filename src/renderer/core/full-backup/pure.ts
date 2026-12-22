/**
 * 完整备份（歌单 + 应用设置）的纯逻辑。
 *
 * 背景：
 *   设置页「备份与恢复」原先只序列化 `{ musicSheets: [...] }`，
 *   WebDAV 在线备份与文件备份都只带歌单，config.json 里的全部设置
 *   （播放、歌词、快捷键、网络、网页版服务端地址 webServer.url/token 等）
 *   以及 IndexedDB 里的播放统计（playStats）都不会进备份。
 *   本次把备份内容扩展为「歌单 + 应用设置 + 播放统计」，并保留对
 *   旧格式（只有 musicSheets，或只有 musicSheets + appConfig）的兼容。
 *
 * 本模块只做数据形状的处理，不碰数据库、不碰文件系统、不碰网络，
 * 零依赖以便 node:test 直接加载。
 */

/**
 * 坚果云 WebDAV 服务器地址。
 *
 * 坚果云通过 WebDAV 提供第三方应用授权：网页端【账户信息】→【安全选项】
 * →【第三方应用管理】生成「应用密码」，账号用注册邮箱，密码用应用密码
 * （不是登录密码）。来源：坚果云帮助中心《坚果云第三方应用授权WebDAV开启方法》
 * https://help.jianguoyun.com/?p=2064 与该站《如何在WPS中启用WebDAV连接到坚果云?》，
 * 2026-12-21 核实；官方给出的地址为 https://dav.jianguoyun.com/dav/ 。
 */
export const JIANGUOYUN_WEBDAV_URL = "https://dav.jianguoyun.com/dav/";

/** 完整备份格式版本；旧版（无 version 字段）视为 0 */
export const FULL_BACKUP_VERSION = 1;

/** 备份里的一首歌（只要求主键，其余字段原样保留） */
export interface IFullBackupMusicItem {
    platform: string;
    id: string;
    [k: string]: any;
}

/** 备份里的一张歌单 */
export interface IFullBackupSheet {
    id?: string;
    title?: string;
    musicList?: any[];
    [k: string]: any;
}

/** 完整备份的载荷 */
export interface IFullBackupPayload {
    version: number;
    /** ISO 8601 时间戳，仅作参考信息，恢复时不用它做判断 */
    createdAt: string;
    musicSheets: IFullBackupSheet[];
    /** 应用设置（含 webServer.url / webServer.token）；缺省表示只含歌单的旧格式备份 */
    appConfig?: Record<string, unknown>;
    /** 播放统计原始数据（userPerferenceDB 的 playStats 项）；缺省表示未提供 */
    playStats?: Record<string, unknown> | null;
}

/** 解析结果 */
export interface IParsedFullBackup {
    sheets: IFullBackupSheet[];
    /** 备份里的设置；旧格式备份为 null */
    config: Record<string, unknown> | null;
    /** 备份里的播放统计；未提供时为 null */
    playStats: Record<string, unknown> | null;
    /** 备份格式版本；旧格式为 0 */
    version: number;
}

/** 备份结构不合法 */
export class InvalidFullBackupError extends Error {
    readonly code = "INVALID_FULL_BACKUP";

    constructor(reason?: string) {
        super(reason ? `INVALID_FULL_BACKUP: ${reason}` : "INVALID_FULL_BACKUP");
        this.name = "InvalidFullBackupError";
    }
}

/**
 * 恢复设置时要跳过的前缀。
 *
 * - `private.*`：窗口尺寸/位置、插件元数据等由本机会话产生的状态，
 *   跨设备恢复会让窗口跑到屏幕外或把插件元数据覆盖成旧值；
 * - `backup.webdav.*`：当前正在用的在线备份连接凭据。恢复过程中把它
 *   换成备份里的旧值，会让刚恢复完的客户端立刻失去与网盘的连接。
 */
export const CONFIG_RESTORE_EXCLUDED_PREFIXES = ["private.", "backup.webdav."];

/** 由应用自身维护、不参与恢复的配置键 */
export const CONFIG_RESTORE_EXCLUDED_KEYS = ["$schema-version"];

/** 判断一个值能否安全写回 config.json */
function isConfigValue(value: unknown): boolean {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return true;
    }
    if (typeof value === "number") {
        return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
        return value.every(isConfigValue);
    }
    return Boolean(value && typeof value === "object");
}

/**
 * 构建完整备份载荷。
 *
 * @param sheets 已导出、已清洗的歌单详情
 * @param config 应用设置（一般是 AppConfig.getAllConfig()）
 * @param options.playStats 播放统计原始数据（getUserPreferenceIDB("playStats")）
 * @param options.now 生成时间，便于单测固定时间戳
 */
export function buildFullBackupPayload(
    sheets: IFullBackupSheet[],
    config: Record<string, unknown>,
    options: { playStats?: unknown; now?: Date } = {},
): IFullBackupPayload {
    const stats = options.playStats;
    const playStats =
        stats && typeof stats === "object" && !Array.isArray(stats)
            ? { ...(stats as Record<string, unknown>) }
            : null;
    return {
        version: FULL_BACKUP_VERSION,
        createdAt: (options.now ?? new Date()).toISOString(),
        musicSheets: Array.isArray(sheets) ? sheets : [],
        appConfig: config && typeof config === "object" ? { ...config } : {},
        playStats,
    };
}

/** 序列化完整备份载荷 */
export function serializeFullBackup(payload: IFullBackupPayload): string {
    return JSON.stringify(payload);
}

/**
 * 校验并解析备份内容。
 *
 * 兼容三种来源：
 *   - 最早格式：只有 `{ musicSheets: [...] }`；
 *   - 上一版格式：`{ version, createdAt, musicSheets, appConfig }`；
 *   - 当前格式：再加 `playStats`。
 *
 * 校验口径与 `backup-resume/pure.ts` 的 parseBackupPayload 保持一致
 * （零依赖约束下不跨模块引用），以便同一份内容交给两条恢复路径都成立。
 *
 * @throws InvalidFullBackupError 结构不合法，或版本高于本程序支持的版本
 */
export function parseFullBackup(raw: string | Record<string, any>): IParsedFullBackup {
    let data: any;

    if (typeof raw === "string") {
        // 用码点判断并去掉开头的 UTF-8 BOM
        const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
        try {
            data = JSON.parse(text);
        } catch {
            throw new InvalidFullBackupError("不是合法的 JSON");
        }
    } else {
        data = raw;
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new InvalidFullBackupError("备份内容不是对象");
    }

    const version =
        typeof data.version === "number" && Number.isFinite(data.version)
            ? data.version
            : 0;
    if (version > FULL_BACKUP_VERSION) {
        throw new InvalidFullBackupError("备份版本高于当前程序支持的版本");
    }

    const sheets = data.musicSheets;
    if (!Array.isArray(sheets)) {
        throw new InvalidFullBackupError("缺少 musicSheets 数组");
    }
    for (const sheet of sheets) {
        if (!sheet || typeof sheet !== "object" || Array.isArray(sheet)) {
            throw new InvalidFullBackupError("歌单项不是对象");
        }
        if (sheet.title != null && typeof sheet.title !== "string") {
            throw new InvalidFullBackupError("歌单标题不是字符串");
        }
        if (sheet.musicList != null && !Array.isArray(sheet.musicList)) {
            throw new InvalidFullBackupError("歌单的 musicList 不是数组");
        }
    }

    let config: Record<string, unknown> | null = null;
    if (data.appConfig != null) {
        if (typeof data.appConfig !== "object" || Array.isArray(data.appConfig)) {
            throw new InvalidFullBackupError("appConfig 不是对象");
        }
        config = data.appConfig as Record<string, unknown>;
    }

    let playStats: Record<string, unknown> | null = null;
    if (data.playStats != null) {
        if (typeof data.playStats !== "object" || Array.isArray(data.playStats)) {
            throw new InvalidFullBackupError("playStats 不是对象");
        }
        playStats = data.playStats as Record<string, unknown>;
    }

    return {
        sheets: sheets as IFullBackupSheet[],
        config,
        playStats,
        version,
    };
}

/**
 * 从备份里的设置中挑出可以写回当前配置的键。
 *
 * 过滤三层：
 *   1. 排除设备/会话态与当前在线连接凭据（见 CONFIG_RESTORE_EXCLUDED_PREFIXES）；
 *   2. 排除由应用自身维护的键（见 CONFIG_RESTORE_EXCLUDED_KEYS）；
 *   3. 传入 knownKeys 时，只保留当前程序认识的配置键，
 *      避免损坏的备份往 config.json 里塞任意字段。
 *
 * @param config 备份里的 appConfig
 * @param knownKeys 当前程序已知的配置键；不传则不做白名单过滤
 */
export function selectRestorableConfig(
    config: Record<string, unknown> | null,
    knownKeys?: readonly string[],
): Record<string, unknown> {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
        return {};
    }
    const known = knownKeys ? new Set(knownKeys) : null;
    const result: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(config)) {
        if (CONFIG_RESTORE_EXCLUDED_KEYS.includes(key)) {
            continue;
        }
        if (CONFIG_RESTORE_EXCLUDED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
            continue;
        }
        if (known && !known.has(key)) {
            continue;
        }
        if (!isConfigValue(value)) {
            continue;
        }
        result[key] = value;
    }
    return result;
}
