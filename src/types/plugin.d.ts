declare namespace IPlugin {
  export interface IMediaSourceResult {
    headers?: Record<string, string>;
    /** 兜底播放 */
    url?: string;
    /** UA */
    userAgent?: string;
    /** 音质 */
    quality?: IMusic.IQualityKey;
    /** 画面宽度 */
    width?: number;
    /** 画面高度 */
    height?: number;
    /**
     * 音源的**真实**时长（秒）。
     *
     * 平台给的条目时长常常写的是整首歌的长度（4:35），实际给的音频只有
     * 30 秒试听 —— 光看条目上的时长发现不了，得等音频播出来量才知道，
     * 而流式音源要等浏览器缓冲够、估算出时长，那已经是播到第 7 秒了。
     *
     * 插件在取链那一刻往往就知道真实长度（各家接口都带体积与码率），
     * 填上这个字段，应用层就能在播放开始的同时判定是不是试听片段，
     * 立刻去找完整版，不用等播放过去。
     */
    duration?: number;
  }

  export interface ISearchResult<T extends IMedia.SupportMediaType> {
    isEnd?: boolean;
    data: IMedia.SupportMediaItem[T][];
  }

  export type ISearchResultType = IMedia.SupportMediaType;

  type ISearchFunc = <T extends IMedia.SupportMediaType>(
    query: string,
    page: number,
    type: T
  ) => Promise<ISearchResult<T>>;

  type IGetArtistWorksFunc = <T extends IArtist.ArtistMediaType>(
    artistItem: IArtist.IArtistItem,
    page: number,
    type: T
  ) => Promise<ISearchResult<T>>;

  interface IUserVariable {
    /** 变量键名 */
    key: string;
    /** 变量名 */
    name?: string;
    /** 提示文案 */
    hint?: string;
  }

  interface IAlbumInfoResult {
    isEnd?: boolean;
    albumItem?: IAlbum.IAlbumItem;
    musicList?: IMusic.IMusicItem[];
  }

  interface ISheetInfoResult {
    isEnd?: boolean;
    sheetItem?: IMusic.IMusicSheetItem;
    musicList?: IMusic.IMusicItem[];
  }

  interface ITopListInfoResult {
    isEnd?: boolean;
    topListItem?: IMusic.IMusicSheetItem;
    musicList?: IMusic.IMusicItem[];
  }

  interface IGetRecommendSheetTagsResult {
    // 固定的tag
    pinned?: IMusic.IMusicSheetItem[];
    data?: IMusic.IMusicSheetGroupItem[];
  }

  interface IGetCommentResult {
    isEnd?: boolean;
    data?: IComment.IComment[];
  }

  interface IGetAlternativesResult {
    isEnd?: boolean;
    data: IMusic.IMusicItem[];
  }

  /** MV 候选：条目本身要能直接喂给 getVideoSource */
  interface IGetVideoCandidatesResult {
    isEnd?: boolean;
    data: IMusic.IMusicItem[];
  }

  /**
   * 伴奏候选条目。
   * 除了普通音乐条目的字段，还带几个用于挑选的标记
   */
  interface IMusicInstrumentalItem extends IMusic.IMusicItem {
    /** 是不是原唱歌手发布的伴奏 */
    isOriginArtist?: boolean;
    /** 与原曲的时长差（秒） */
    durationDelta?: number | null;
    /** 这个资源带不带 MV 画面 */
    hasMv?: boolean;
    /** 是不是卡拉OK伴唱（人声可分离） */
    isKaraoke?: boolean;
  }

  /** 伴奏候选结果 */
  interface IGetInstrumentalsResult {
    isEnd?: boolean;
    data: IMusicInstrumentalItem[];
  }

  /** 可直接下载的视频源，需要是音视频合一的单个文件 */
  interface IVideoDownloadSourceResult {
    url: string;
    headers?: Record<string, string>;
    /** 建议的文件名（含扩展名） */
    filename?: string;
    /** 文件大小（字节） */
    size?: number;
  }

  interface IPluginDefine {
    /** 来源名 */
    platform: string;
    /** 显示名，只影响界面展示；不填则用 platform */
    displayName?: string;
    /** 匹配的版本号 */
    appVersion?: string;
    /** 插件版本 */
    version?: string;
    /** 远程更新的url */
    srcUrl?: string;
    /** 主键，会被存储到mediameta中 */
    primaryKey?: string[];
    /** 默认搜索类型 */
    defaultSearchType?: IMedia.SupportMediaType;
    /** 有效搜索类型 */
    supportedSearchType?: ICommon.SupportMediaType[];
    /** 插件缓存控制 */
    cacheControl?: "cache" | "no-cache" | "no-store";
    /** 插件作者 */
    author?: string;
    /** 用户自定义输入 */
    userVariables?: IUserVariable[];
    /** 提示文本 */
    hints?: Record<string, string[]>;
    /** 搜索 */
    search?: ISearchFunc;
    /** 获取根据音乐信息获取url */
    getMediaSource?: (
      musicItem: IMusic.IMusicItemPartial,
      quality: IMusic.IQualityKey
    ) => Promise<IMediaSourceResult | null>;
    /** 根据主键去查询歌曲信息 */
    getMusicInfo?: (
      musicBase: IMedia.IMediaBase
    ) => Promise<Partial<IMusic.IMusicItem> | null>;
    /** 获取视频源（MV 画面），可选实现 */
    getVideoSource?: (
      musicItem: IMusic.IMusicItemPartial,
      quality: IMusic.IQualityKey
    ) => Promise<IMediaSourceResult | null>;
    /** 获取可下载的视频文件（音视频合一），可选实现 */
    getVideoDownloadSource?: (
      musicItem: IMusic.IMusicItemPartial,
      quality: IMusic.IQualityKey
    ) => Promise<IVideoDownloadSourceResult | null>;
    /** 获取歌词 */
    getLyric?: (
      musicItem: IMusic.IMusicItemPartial
    ) => Promise<ILyric.ILyricSource | null>;
    /**
     * 获取伴奏版音源（唱卡拉OK 时放纯伴奏），可选实现
     * 返回的音源应当与原曲等长、时间轴一致
     */
    getInstrumental?: (
      musicItem: IMusic.IMusicItemPartial
    ) => Promise<IMediaSourceResult | null>;
    /** 获取专辑信息，里面的歌曲分页 */
    getAlbumInfo?: (
      albumItem: IAlbum.IAlbumItem,
      page: number
    ) => Promise<IAlbumInfoResult | null>;
    /** 获取歌单信息，有分页 */
    getMusicSheetInfo?: (
      sheetItem: IMusic.IMusicSheetItem,
      page: number
    ) => Promise<ISheetInfoResult | null>;
    /** 获取作品，有分页 */
    getArtistWorks?: IGetArtistWorksFunc;
    /** 导入歌单 */
    // todo: 数据结构应该是IMusicSheetItem
    importMusicSheet?: (urlLike: string) => Promise<IMusic.IMusicItem[] | null>;
    /** 导入单曲 */
    importMusicItem?: (urlLike: string) => Promise<IMusic.IMusicItem | null>;
    /** 获取榜单 */
    getTopLists?: () => Promise<IMusic.IMusicSheetGroupItem[]>;
    /** 获取榜单详情 */
    getTopListDetail?: (
      topListItem: IMusic.IMusicSheetItem,
      page: number
    ) => Promise<ITopListInfoResult>;
    /** 获取热门歌单tag */
    getRecommendSheetTags?: () => Promise<IGetRecommendSheetTagsResult>;
    /** 歌单列表 */
    getRecommendSheetsByTag?: (
      tag: ICommon.IUnique,
      page?: number
    ) => Promise<ICommon.PaginationResponse<IMusic.IMusicSheetItem>>;
    /** 歌曲评论 */
    getMusicComments?: (musicItem: IMusic.IMusicItem, page?: number) => Promise<IGetCommentResult>
    /** 查找同一首歌的其他可完整播放版本 */
    getMusicAlternatives?: (
      musicItem: IMusic.IMusicItemPartial,
      page?: number,
      /** 自定义检索关键词，替换默认的歌名 */
      keyword?: string
    ) => Promise<IGetAlternativesResult | null>;
    /**
     * 查找这首歌的伴奏版本（唱卡拉OK 时用）
     * 返回的条目要能直接喂给 getMediaSource
     */
    getMusicInstrumentals?: (
      musicItem: IMusic.IMusicItemPartial,
      page?: number,
      /** 自定义检索关键词，替换默认的歌名 */
      keyword?: string
    ) => Promise<IGetInstrumentalsResult | null>;
    /** 查找这首歌对应的 MV 候选 */
    getMusicVideoCandidates?: (
      musicItem: IMusic.IMusicItemPartial,
      page?: number,
      /** 自定义检索关键词，替换默认的歌名 */
      keyword?: string
    ) => Promise<IGetVideoCandidatesResult | null>;
  }

  export interface IPluginInstance extends IPluginDefine {
    /** 内部属性 */
    /** 插件路径 */
    _path: string;

    /**
     * 宿主能力声明（2026-12-28，D 阶段 M0）。
     *
     * 插件要拿宿主能力（文件读写 / 文件选择 / 结果补救），
     * 必须在这里显式声明；宿主按「声明 + 逃逸审计等级」判定后授权。
     * 未声明 = 未授权，走正路拿不到任何宿主能力。
     *
     * 两种写法都认：
     *   - 数组：`capabilities: ["fs.read"]`
     *   - 对象：`capabilities: { capabilities: [...], allowedRoots: [...], write: true }`
     */
    capabilities?:
      | Array<
          | "fs.read"
          | "fs.write"
          | "dialog.showOpenDialog"
          | "resultRescue"
        >
      | {
          capabilities?: Array<
            | "fs.read"
            | "fs.write"
            | "dialog.showOpenDialog"
            | "resultRescue"
          >;
          /** 允许访问的根目录（绝对路径） */
          allowedRoots?: string[];
          /** 单次读写上限（字节），默认 2MB */
          maxBytes?: number;
          /** 允许的扩展名，默认 .json/.m3u/.m3u8/.txt */
          extensions?: string[];
          /** 是否允许写 */
          write?: boolean;
        };
  }

  type R = Required<IPluginInstance>;
  export type IPluginInstanceMethods = {
    [K in keyof R as R[K] extends (...args: any) => any ? K : never]: R[K];
  };

  /** 插件其他属性 */
  export type IPluginMeta = {
    order?: number;
    userVariables?: Record<string, string>;
  };

  export type IPluginDelegate = {
    // 除去函数
    [K in keyof R as R[K] extends (...args: any) => any ? never : K]: R[K];
  } & {
    supportedMethod: string[];
    hash: string;
    path: string;
  };
}
