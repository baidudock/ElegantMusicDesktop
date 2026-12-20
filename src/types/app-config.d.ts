interface _IAppConfig {
    "$schema-version": number;
    "normal.closeBehavior": "exit_app" | "minimize";
    "normal.maxHistoryLength": number;
    "normal.checkUpdate": boolean;
    /** 是否把预发布版本也算作可更新版本 */
    "normal.checkPrerelease": boolean;
    "normal.autoLoadMore": boolean;
    "normal.taskbarThumb": "window" | "artwork";
    /** 主窗口是否始终置顶 */
    "normal.alwaysOnTop": boolean;
    "normal.musicListColumnsShown": Array<"duration" | "platform">;
    "normal.language": string;

    /** 歌单内搜索区分大小写 */
    "playMusic.caseSensitiveInSearch": boolean;
    /** 智能歌名提取：清洗音源噪声标题并统一歌手名 */
    "playMusic.smartTrackTitle": boolean;
    /** 默认播放音质 */
    "playMusic.defaultQuality": IMusic.IQualityKey;
    /** 默认播放音质缺失时 */
    "playMusic.whenQualityMissing": "higher" | "lower" | "skip";
    /** 双击音乐列表时 */
    "playMusic.clickMusicList": "normal" | "replace";
    /** 播放失败时 */
    "playMusic.playError": "pause" | "skip";
    /** 输出设备 */
    "playMusic.audioOutputDevice": MediaDeviceInfo | null;
    /** 设备变化时 */
    "playMusic.whenDeviceRemoved": "pause" | "play";
    /** 歌单随机子集播放的歌曲数，1–999；由 clampSubsetSize 钳制 */
    "playMusic.randomSubsetSize": number;

    /** 是否启用 Last.fm scrobble（关闭时完全不发网络请求） */
    "lastfm.enabled": boolean;
    /** 用户自行申请的 Last.fm API Key（不内置任何应用级凭据） */
    "lastfm.apiKey": string;
    /** 用户自行申请的 Last.fm API Secret，仅用于 api_sig 签名 */
    "lastfm.apiSecret": string;
    /** 桌面授权换取的 session key（sk），长期有效 */
    "lastfm.sessionKey": string;
    /** 授权返回的用户名，仅用于设置页展示连接状态 */
    "lastfm.username": string;

    /** 是否启用 AcoustID 音频指纹识别（关闭时不发指纹/查询请求） */
    "acoustid.enabled": boolean;
    /** 用户自行在 acoustid.org 注册的应用 API key（不内置共享凭据） */
    "acoustid.clientKey": string;
    /** 用户自行申请的 TheAudioDB API key（免费 key 不得用于上架应用商店） */
    "theaudiodb.apiKey": string;
    /** 百度百科传记源开关（默认开启；许可未开放，可关闭） */
    "baike.enabled": boolean;
    /** 维基百科传记源开关（默认关闭，需网络可达） */
    "wikipedia.enabled": boolean;

    /** 睡眠定时模式（倒计时在内存，重启不续跑） */
    "sleepTimer.mode": "off" | "duration" | "endOfQueue";
    /** 睡眠定时「指定时长」的分钟数，1–600 */
    "sleepTimer.durationMinutes": number;

    /** 均衡器 / crossfade 隔离骨架总开关（阶段 1 默认关闭、无设置页 UI 入口；打开也不会启用任何 DSP） */
    "audioDsp.enabled": boolean;

    /** [darwin only] 显示状态栏歌词 */
    "lyric.enableStatusBarLyric": boolean;
    /** 显示桌面歌词 */
    "lyric.enableDesktopLyric": boolean;
    /** 桌面歌词置顶 */
    "lyric.alwaysOnTop": boolean;
    /** 锁定桌面歌词 */
    "lyric.lockLyric": boolean;
    /** 字体 */
    "lyric.fontData": FontData;
    /** 字体颜色 */
    "lyric.fontColor": string;
    /** 字体大小 */
    "lyric.fontSize": number;
    /** 描边颜色 */
    "lyric.strokeColor": string;

    /** 歌词缺失时是否自动智能匹配 */
    "lyric.smartSearch.enabled": boolean;
    /** 智能匹配自动应用的得分阈值 */
    "lyric.smartSearch.autoApplyThreshold": number;
    /** 只有单语歌词时，详情页是否自动匹配双语字幕 */
    "lyric.bilingual.autoMatch": boolean;
    /** 声音识别服务（audd.io）的 token */
    "lyric.recognition.token": string;

    /** 是否启用本地快捷键 */
    "shortCut.enableLocal": boolean;
    /** 是否启用全局快捷键 */
    "shortCut.enableGlobal": boolean;
    /** 快捷键映射 */
    "shortCut.shortcuts": Partial<
        Record<
            | "play/pause"
            | "skip-previous"
            | "skip-next"
            | "seek-backward"
            | "seek-forward"
            | "seek-backward-long"
            | "seek-forward-long"
            | "toggle-desktop-lyric"
            | "volume-up"
            | "volume-down"
            | "toggle-mute"
            | "toggle-repeat-mode"
            | "like/dislike"
            | "toggle-main-window-visible"
            | "toggle-music-detail"
            | "toggle-play-list"
            | "toggle-minimode"
            | "search-full-version"
            | "search-mv"
            | "search-lyric"
            | "smart-lyric"
            | "audio-recognition",
            {
                local?: string[] | null;
                global?: string[] | null;
            }
        >
    >;

    /** 下载路径 */
    "download.path": string;
    /** 默认下载音质 */
    "download.defaultQuality": IMusic.IQualityKey;
    /** 默认下载音质缺失时 */
    "download.whenQualityMissing": "higher" | "lower";
    /** 最多同时下载 */
    "download.concurrency": number;

    /** 是否自动升级插件 */
    "plugin.autoUpdatePlugin": boolean;
    /** 是否不检测插件版本 */
    "plugin.notCheckPluginVersion": boolean;

    /** 是否启用代理 */
    "network.proxy.enabled": boolean;
    /** 是否启用智能分流（国内音乐直连、海外走代理；默认开启） */
    "network.proxy.smartEnabled"?: boolean;
    "network.proxy.host": string;
    "network.proxy.port": string;
    "network.proxy.username": string;
    "network.proxy.password": string;

    /** 恢复歌单时行为 */
    "backup.resumeBehavior": "append" | "overwrite";
    /** URL */
    "backup.webdav.url": string;
    /** 用户名 */
    "backup.webdav.username": string;
    /** 密码 */
    "backup.webdav.password": string;

    /**
     * Web 服务端地址。
     *
     * 桌面版仍然用本地 Dexie 存歌单，但启动时会把本地数据推到这个服务端，
     * 好让 Web 版能用上（见 src/renderer/core/web-sync）。
     * 留空就不推。
     */
    "webServer.url": string;

    /**
     * Web 服务端的中继令牌。
     *
     * 服务端配了 `MUSICFREE_RELAY_TOKEN` 时，桌面端必须带上同一个令牌，
     * 才会被允许代跑插件调用（见 src/server/relay.ts）。
     * 服务端没配就留空。
     */
    "webServer.token": string;

    /** 本地音乐配置 */
    "localMusic.watchDir": string[];

    /** 不需要用户配置的数据 */
    "private.mainWindowSize": ICommon.ISize;
    "private.lyricWindowPosition": ICommon.IPoint;
    "private.lyricWindowSize": ICommon.ISize;

    "private.minimodeWindowPosition": ICommon.IPoint;

    "private.pluginMeta": Record<string, IPlugin.IPluginMeta>;

    "private.minimode": boolean;

    /** 可视化窗口位置 */
    "private.visualizationWindowPosition": ICommon.IPoint;

    /** 可视化窗口尺寸（可拖边缘自由缩放后记住） */
    "private.visualizationWindowSize": ICommon.ISize;

    /** 可视化窗口是否开启 */
    "visualization.enabled": boolean;
    /** 可视化效果 id，或 "random" 表示每首歌随机切换 */
    "visualization.effect": string;

}

type PartialOrNull<T> = { [P in keyof T]?: T[P] | null };
export type IAppConfig = PartialOrNull<_IAppConfig>;
export type IAppConfigKey = keyof IAppConfig;
