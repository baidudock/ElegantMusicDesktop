declare namespace IMedia {
  export type SupportMediaItem = {
    music: IMusic.IMusicItem;
    album: IAlbum.IAlbumItem;
    artist: IArtist.IArtistItem;
    sheet: IMusic.IMusicSheetItem;
    lyric: ILyric.ILyricItem;
  };

  export type SupportMediaType = keyof SupportMediaItem;

  interface IUnique {
    /** 唯一id */
    id: string;
    $?: any;
    [k: string | number | symbol]: any;
  }

  /** 基础媒体类型 */
  interface IMediaBase extends IUnique {
    /** 媒体来源平台，如本地等 */
    platform: string;
    [k: string | number | symbol]: any;
  }
}

declare namespace IMusic {
  interface IMusicSource {
    /** 播放的http请求头 */
    headers?: Record<string, string>;
    /** 兜底播放 */
    url?: string;
    /** UA */
    userAgent?: string;
  }

  interface IMusicItem extends IMedia.IMediaBase {
    /** 作者 */
    artist: string;
    /** 歌曲标题 */
    title: string;
    /** 时长(s) */
    duration?: number;
    /** 专辑名 */
    album?: string;
    /** 专辑封面图 */
    artwork?: string;
    /** 默认音源 */
    url?: string;
    // todo: 格式化
    /** 歌词URL */
    lrc?: string;
    /** 歌词文本 */
    rawLrc?: string;
    // 其他
    [k: string | number | symbol]: any;
  }

  /** 用户手动改过的歌曲信息，只存被改过的字段 */
  interface IMusicMetaItem {
    platform: string;
    id: string;
    /** 歌曲标题 */
    title?: string;
    /** 作者 */
    artist?: string;
    /** 专辑名 */
    album?: string;
  }

  /** 歌曲挑定的 MV */
  interface IMusicMvItem {
    platform: string;
    id: string;
    /** 选中的 MV 条目 */
    mv: IMusicItem;
  }

  /** 校正后的歌曲时长（秒） */
  interface IMusicDurationItem {
    platform: string;
    id: string;
    /** 实际播放测得的时长（秒） */
    duration: number;
  }

  /**
   * 换源映射：失效的源 → 换上去的可用源。
   *
   * 源播不出来时（403/404/签名过期/防盗链），系统会跨平台找到同一首歌的
   * 另一个能播的源。这个映射把「换过源」这件事**记下来**，
   * 下次播到原来那个失效条目时直接用新源，不再重新搜一遍。
   */
  interface IMusicSourceMapItem {
    /** 失效条目的 platform */
    platform: string;
    /** 失效条目的 id */
    id: string;
    /** 换上去的条目的 platform */
    toPlatform: string;
    /** 换上去的条目的 id */
    toId: string;
    /** 换源原因（failed / preview / quality 等，用于排查） */
    reason?: string;
    /** 记录时间（毫秒时间戳） */
    at?: number;
  }

  /**
   * 本地歌曲 → MusicBrainz 身份识别结果（缓存）。
   *
   * localKey 由文件路径 + 大小 + mtime 哈希得到（identityCacheKey），
   * 同一文件不变则输出稳定；文件被替换则键变化、缓存自然失效。
   */
  interface IMusicIdentityItem {
    /** 身份缓存键（主键） */
    localKey: string;
    /** MusicBrainz recording MBID */
    recordingMbid?: string;
    /** MusicBrainz artist MBID */
    artistMbid?: string;
    /** 发行组（release group）MBID */
    releaseGroupMbid?: string;
    /** 采用的识别方法 */
    method?: "cache" | "isrc" | "acoustid" | "text" | "none";
    /** 置信度 0~1 */
    confidence?: number;
    /** 识别来源的本地文件路径（便于回查与重新识别） */
    filePath?: string;
    /** 记录时间（毫秒时间戳） */
    at?: number;
  }

  /**
   * 歌曲 / 歌手档案缓存（30 天 TTL）。
   *
   * cacheKey 有 MBID 时用 MBID，否则用归一化后的标题/歌手文本；
   * 同一档案不变则键稳定，可直接从缓存读，省去三源网络请求。
   * profile 存合并后的 ISongProfile / IArtistProfile —— 此处用 unknown
   * 避免 common 层的类型声明反向依赖 renderer 模块，由 store 层收窄。
   */
  interface IMusicProfileCacheItem {
    /** 缓存键（主键），形如 "song:mb:<id>" / "artist:text:<归一化名>" */
    cacheKey: string;
    /** 档案类型 */
    kind: "song" | "artist";
    /** 写入时间（毫秒时间戳），TTL 判定用 */
    at: number;
    /** 合并后的档案对象 */
    profile: unknown;
  }

  // 音乐的内部数据
  interface IMusicItemInternalData {
    downloadData?: {
      path: string;
      quality: IQualityKey;
      /**
       * 下载下来的文件明显不完整（时长远短于标称时长）。
       * 这种文件不能拿去播 —— 播到断点就没声音了，
       * 播放时会改用在线音源。
       */
      incomplete?: boolean;
    };
  }

  interface IMusicSheetItem extends IMedia.IMediaBase {
    /** 封面图 */
    artwork?: string;
    /** 标题 */
    title: string;
    /** 描述 */
    description?: string;
    /** 作品总数 */
    worksNum?: number;
    /** 播放次数 */
    playCount?: number;
    /** 播放列表 */
    musicList?: IMusicItem[];
    /** 歌单创建日期 */
    createAt?: number;
    // 歌单作者
    artist?: string;
  }

  /** 数据库中存储的歌单列表，其中音乐列表只存id */
  interface IDBMusicSheetItem extends IMusicSheetItem {
    musicList?: IMedia.IMediaBase[];
  }

  interface ILocalMusicList {
    folder: string;
    musicList: IMusic.IMusicItem[];
  }

  /** 歌单集合 */
  export interface IMusicSheetGroupItem {
    title?: string;
    data: Array<IMusicSheetItem>;
  }

  // 音质
  export type IQualityKey = "low" | "standard" | "high" | "super";

  type IMusicItemPartial = Partial<IMusicItem>;
}

declare namespace IAlbum {
  interface IAlbumItem extends IMusic.IMusicSheetItem {
    artwork?: string;
    title: string;
    date?: string;
    artist?: string;
    description: string;
    /** 专辑内有多少作品 */
    worksNum?: number;
    musicList?: IMusic.IMusicItem[];
  }
}

declare namespace IArtist {
  interface IArtistItem {
    name: string;
    id: string;
    fans?: number;
    description?: string;
    platform: string;
    avatar: string;
    musicList?: IMusic.IMusicItem[];
    albumList?: IAlbum.IAlbumItem[];
  }

  type ArtistMediaType = "music" | "album";
}

declare namespace ILyric {
  interface ILyricItem extends IMusic.IMusicItem {
    /** 歌词（无时间戳） */
    rawLrcTxt?: string;
  }

  interface ILyricSource {
    lrc?: string;
    rawLrc?: string;
    translation?: string;
    /**
     * 逐字歌词原文（带词级时间戳）
     * 格式支持增强型 LRC（<mm:ss.xx>）与 YRC/QRC（(start,duration,0)），
     * 没有时由应用侧按行均分生成伪逐字
     */
    wordLyric?: string;
  }
}

declare namespace IComment {
  interface ICommentItem {
    id?: string;
    // 用户名
    nickName: string;
    // 头像
    avatar?: string;
    // 评论内容
    comment: string;
    // 点赞数
    like?: number;
    // 评论时间
    createAt?: number;
    // 地址
    location?: string;
  }

  interface IComment extends ICommentItem {
    // 回复
    replies?: IComment[];
  }
}
