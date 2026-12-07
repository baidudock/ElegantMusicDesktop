declare namespace IUserPreference {
  interface IType {
    /** 重复模式 */
    repeatMode: string;
    /** 当前进度 */
    currentMusic: IMusic.IMusicItem;
    currentProgress: number;
    currentQuality: IMusic.IQualityKey;
    /** 当前音量 */
    volume: number;
    /** 倍速 */
    speed: number;
    /** 订阅 */
    subscription: Array<{
      title?: string;
      srcUrl: string;
    }>;
    skipVersion: string;
    inlineLyricFontSize: string;
    /** 展示翻译 */
    showTranslation: boolean;
  }

  interface IDBType {
    /** 当前播放队列 */
    playList: IMusic.IMusicItem[];
    /** 最近播放队列 */
    recentlyPlayList: IMusic.IMusicItem[];
    /** 已下载列表 */
    downloadedList: IMedia.IMediaBase[];
    /** 本地音乐监听列表 */
    localWatchDir: string[];
    /** 本地音乐勾选的监听列表 */
    localWatchDirChecked: string[];
    /** 收藏的歌单 */
    starredMusicSheets: IMedia.IMediaBase[];
    /** 搜索历史 */
    searchHistory: string[];
    /** 插件数据 */
    pluginMeta: Record<string, IPlugin.IPluginMeta>;
    /**
     * 可视化使用强度统计，见 core/visualization-usage/pure.ts
     * 只记会话数与使用时长，不记任何内容
     */
    visualizationUsage: {
      version: number;
      updatedAt: number;
      days: Record<string, { sessions: number; durationMs: number }>;
      totalSessions: number;
      totalDurationMs: number;
      lastUsedAt: number;
    };
    /** 播放统计（听歌记录），见 core/play-stats/pure.ts */
    playStats: {
      version: number;
      updatedAt: number;
      tracks: Record<string, {
        platform: string;
        id: string;
        title: string;
        artist: string;
        playCount: number;
        totalSeconds: number;
        lastPlayedAt: number;
      }>;
      days: Record<string, { playCount: number; totalSeconds: number }>;
    };
  }
}
