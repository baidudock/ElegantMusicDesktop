import { getInternalData, resetMediaItem } from "@/common/media-util";
import { hasWordTimestamp } from "@/common/lyric-util";
import type { Plugin } from "./plugin";
import { localFilePathSymbol } from "@/common/constant";
import fs from "fs/promises";
import { delay } from "@/common/time-util";
import axios from "axios";
import { addFileScheme, safeStat } from "@/common/file-util";
import path from "path";

export default class PluginMethods implements IPlugin.IPluginInstanceMethods {
    private plugin;
    constructor(plugin: Plugin) {
        this.plugin = plugin;
    }

    /**
     * 透传插件自定义方法（2026-12-28，D 阶段 M1 补齐）。
     *
     * 背景：M1 把插件代码迁到子进程后，**插件实例不再在主进程里**，
     * 主进程只有 `PluginMethods` 这 20 个固定方法。
     * 插件若自定义了额外方法（比如探针、第三方扩展），
     * 主进程侧根本找不到对应实现 —— 表现为「方法调用返回 undefined」，
     * 而不是「方法不存在」的明确错误。
     *
     * 这里补一条兜底：类上找不到的方法名，转发给插件实例。
     * 子进程模式下实例方法已是转发代理（见 plugin.ts 的 applyRemoteMeta），
     * 所以这条路径天然打通；legacy 模式下则是直接调用实例上的自定义方法。
     */
    public forwardCustomMethod(method: string, args: unknown[]) {
        const fn = (this.plugin.instance as any)?.[method];
        if (typeof fn !== "function") {
            return undefined;
        }
        return fn.apply(this.plugin.instance, args ?? []);
    }
    /** 搜索 */
    async search<T extends IMedia.SupportMediaType>(
        query: string,
        page: number,
        type: T,
    ): Promise<IPlugin.ISearchResult<T>> {
        if (!this.plugin.instance.search) {
            return {
                isEnd: true,
                data: [],
            };
        }

        const result = await this.plugin.instance.search(query, page, type);
        console.log(result, this.plugin.instance.search, query, page, type);
        if (Array.isArray(result.data)) {
            result.data.forEach((_) => {
                resetMediaItem(_, this.plugin.name);
            });
            return {
                isEnd: result.isEnd ?? true,
                data: result.data,
            };
        }
        return {
            isEnd: true,
            data: [],
        };
    }

    /** 获取真实源 */
    async getMediaSource(
        musicItem: IMedia.IMediaBase,
        quality: IMusic.IQualityKey = "standard",
        retryCount = 1,
        notUpdateCache = false,
    ): Promise<IPlugin.IMediaSourceResult | null> {
    // TODO 2. url 缓存策略，先略过

        // 3 插件解析
        if (!this.plugin.instance.getMediaSource) {
            return { url: musicItem?.qualities?.[quality]?.url ?? musicItem.url };
        }
        try {
            const source: IPlugin.IMediaSourceResult =
                (await this.plugin.instance.getMediaSource(musicItem, quality)) ?? {
                    url: musicItem?.qualities?.[quality]?.url,
                };
            const { url, headers, duration } = source;
            if (!url) {
                throw new Error("NOT RETRY");
            }
            const result = {
                url,
                headers,
                userAgent: headers?.["user-agent"],
                // 插件算得出音源的真实时长就带上：应用层靠它判断
                // 「这条其实只有 30 秒」，不用等音频播出来才量
                ...(typeof duration === "number" && duration > 0 ? { duration } : {}),
            } as IPlugin.IMediaSourceResult;

            //   if (pluginCacheControl !== CacheControl.NoStore && !notUpdateCache) {
            //     Cache.update(musicItem, [
            //       ["headers", result.headers],
            //       ["userAgent", result.userAgent],
            //       [`qualities.${quality}.url`, url],
            //     ]);
            //   }

            return result;
        } catch (e: any) {
            console.log(e);
            if (retryCount > 0 && e?.message !== "NOT RETRY") {
                await delay(150);
                return this.plugin.methods.getMediaSource(
                    musicItem,
                    quality,
                    --retryCount,
                );
            }
            // devLog('error', '获取真实源失败', e, e?.message);
            return null;
        }
    }

    /** 获取视频源（MV 画面） */
    async getVideoSource(
        musicItem: IMedia.IMediaBase,
        quality: IMusic.IQualityKey = "standard",
    ): Promise<IPlugin.IMediaSourceResult | null> {
        if (!this.plugin.instance.getVideoSource) {
            return null;
        }
        try {
            const result = await this.plugin.instance.getVideoSource(
                resetMediaItem(musicItem, undefined, true),
                quality,
            );
            if (!result?.url) {
                return null;
            }
            return result;
        } catch (e: any) {
            console.log(e);
            return null;
        }
    }

    /** 获取可下载的视频文件（音视频合一） */
    async getVideoDownloadSource(
        musicItem: IMedia.IMediaBase,
        quality: IMusic.IQualityKey = "standard",
    ): Promise<IPlugin.IVideoDownloadSourceResult | null> {
        if (!this.plugin.instance.getVideoDownloadSource) {
            return null;
        }
        try {
            const result = await this.plugin.instance.getVideoDownloadSource(
                resetMediaItem(musicItem, undefined, true),
                quality,
            );
            if (!result?.url) {
                return null;
            }
            return result;
        } catch (e: any) {
            console.log(e);
            return null;
        }
    }

    /** 获取音乐详情 */
    async getMusicInfo(
        musicItem: IMedia.IMediaBase,
    ): Promise<Partial<IMusic.IMusicItem> | null> {
        if (!this.plugin.instance.getMusicInfo) {
            return null;
        }
        try {
            return (
                this.plugin.instance.getMusicInfo(
                    resetMediaItem(musicItem, undefined, true),
                ) ?? null
            );
        } catch (e: any) {
            // devLog('error', '获取音乐详情失败', e, e?.message);
            return null;
        }
    }

    /** 获取歌词 */
    async getLyric(
        musicItem: IMusic.IMusicItem,
    ): Promise<ILyric.ILyricSource | null> {
        let rawLrc = musicItem.rawLrc;
        let lrcUrl = musicItem.lrc;
        let translation: string;
        /** 逐字歌词，带词级时间戳 */
        let wordLrc: string | undefined;
        // 如果存在文本
        if (rawLrc) {
            return {
                rawLrc,
                lrc: lrcUrl,
                // 自带的歌词本来就带词级时间戳时，直接当逐字用
                wordLyric: hasWordTimestamp(rawLrc) ? rawLrc : undefined,
            };
        }
        // 2. 读取路径下的同名lrc文件
        const localPath =
      getInternalData<IMusic.IMusicItemInternalData>(musicItem, "downloadData")
          ?.path || musicItem.$$localPath;
        if (localPath) {
            const fileName = path.parse(localPath).name;
            const lrcPathWithoutExt = path.resolve(localPath, `../${fileName}`);
            const lrcTranslationPathWithoutExt = path.resolve(
                localPath,
                `../${fileName}-tr`,
            );
            const exts = [".lrc", ".LRC", ".txt"];

            for (const ext of exts) {
                const lrcFilePath = lrcPathWithoutExt + ext;
                if ((await safeStat(lrcFilePath))?.isFile()) {
                    rawLrc = await fs.readFile(lrcFilePath, "utf8");

                    if ((await safeStat(lrcTranslationPathWithoutExt + ext))?.isFile()) {
                        translation = await fs.readFile(
                            lrcTranslationPathWithoutExt + ext,
                            "utf8",
                        );
                    }

                    if (rawLrc) {
                        return {
                            rawLrc,
                            translation,
                            lrc: lrcUrl,
                            wordLyric: hasWordTimestamp(rawLrc)
                                ? rawLrc
                                : undefined,
                        };
                    }
                }
            }
        }
        // // 2.本地缓存
        // const localLrc =
        //     meta?.[internalSerializeKey]?.local?.localLrc ||
        //     cache?.[internalSerializeKey]?.local?.localLrc;
        // if (localLrc && (await exists(localLrc))) {
        //     rawLrc = await readFile(localLrc, 'utf8');
        //     return {
        //         rawLrc,
        //         lrc: lrcUrl,
        //     };
        // }
        // 3.优先使用url

        try {
            const lrcSource = await this.plugin.instance?.getLyric?.(
                resetMediaItem(musicItem, undefined, true),
            );

            rawLrc = lrcSource?.rawLrc;
            lrcUrl = lrcSource?.lrc || lrcUrl;
            translation = lrcSource?.translation;
            wordLrc = lrcSource?.wordLyric;

            if (rawLrc || translation) {
                if (!rawLrc) {
                    rawLrc = translation;
                    translation = undefined;
                }

                return {
                    rawLrc,
                    translation,
                    wordLyric: wordLrc ?? (hasWordTimestamp(rawLrc) ? rawLrc : undefined),
                };
            }
        } catch (e: any) {
            // trace('插件获取歌词失败', e?.message, 'error');
            // devLog('error', '插件获取歌词失败', e, e?.message);
        }

        if (lrcUrl) {
            try {
                rawLrc = (await axios.get(lrcUrl, { timeout: 5000 })).data;
                return {
                    rawLrc,
                    lrc: lrcUrl,
                    translation,
                    wordLyric: hasWordTimestamp(rawLrc) ? rawLrc : undefined,
                };
            } catch {
                lrcUrl = undefined;
            }
        }
        // // 6. 如果是本地文件
        // const isDownloaded = LocalMusicSheet.isLocalMusic(musicItem);
        // if (musicItem.platform !== localPluginPlatform && isDownloaded) {
        //     const res = await localFilePlugin.instance!.getLyric!(isDownloaded);
        //     if (res) {
        //         return res;
        //     }
        // }
        // devLog('warn', '无歌词');

        return null;
    }

    /**
     * 获取伴奏版音源。
     * 唱卡拉OK 时把原唱换成纯伴奏，歌单与队列不受影响
     */
    async getInstrumental(
        musicItem: IMusic.IMusicItem,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        if (!this.plugin.instance.getInstrumental) {
            return null;
        }
        try {
            return (
                (await this.plugin.instance.getInstrumental(
                    resetMediaItem(musicItem, undefined, true),
                )) ?? null
            );
        } catch (e: any) {
            // 插件报错就当作没有伴奏
            return null;
        }
    }

    /** 获取专辑信息 */
    async getAlbumInfo(
        albumItem: IAlbum.IAlbumItem,
        page = 1,
    ): Promise<IPlugin.IAlbumInfoResult | null> {
        if (!this.plugin.instance.getAlbumInfo) {
            return {
                albumItem,
                musicList: (albumItem?.musicList ?? []).map((it) =>
                    resetMediaItem(it, this.plugin.name),
                ),
                isEnd: true,
            };
        }
        try {
            const result = await this.plugin.instance.getAlbumInfo(
                resetMediaItem(albumItem, undefined, true),
                page,
            );
            if (!result) {
                throw new Error();
            }
            result?.musicList?.forEach((_) => {
                resetMediaItem(_, this.plugin.name);
                _.album = albumItem.title;
            });

            if (page <= 1) {
                // 合并信息
                return {
                    albumItem: { ...albumItem, ...(result?.albumItem ?? {}) },
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            } else {
                return {
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            }
        } catch (e: any) {
            // trace('获取专辑信息失败', e?.message);
            // devLog('error', '获取专辑信息失败', e, e?.message);

            return null;
        }
    }

    /** 获取歌单信息 */
    async getMusicSheetInfo(
        sheetItem: IMusic.IMusicSheetItem,
        page = 1,
    ): Promise<IPlugin.ISheetInfoResult | null> {
        if (!this.plugin.instance.getMusicSheetInfo) {
            return {
                sheetItem,
                musicList: sheetItem?.musicList ?? [],
                isEnd: true,
            };
        }
        try {
            const result = await this.plugin.instance?.getMusicSheetInfo?.(
                resetMediaItem(sheetItem, undefined, true),
                page,
            );
            if (!result) {
                throw new Error();
            }
            result?.musicList?.forEach((_) => {
                resetMediaItem(_, this.plugin.name);
            });

            if (page <= 1) {
                // 合并信息
                return {
                    sheetItem: { ...sheetItem, ...(result?.sheetItem ?? {}) },
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            } else {
                return {
                    isEnd: result.isEnd === false ? false : true,
                    musicList: result.musicList,
                };
            }
        } catch (e: any) {
            // trace('获取歌单信息失败', e, e?.message);
            // devLog('error', '获取歌单信息失败', e, e?.message);

            return null;
        }
    }

    /** 查询作者信息 */
    async getArtistWorks<T extends IArtist.ArtistMediaType>(
        artistItem: IArtist.IArtistItem,
        page: number,
        type: T,
    ): Promise<IPlugin.ISearchResult<T>> {
        if (!this.plugin.instance.getArtistWorks) {
            return {
                isEnd: true,
                data: [],
            };
        }
        try {
            const result = await this.plugin.instance.getArtistWorks(
                artistItem,
                page,
                type,
            );
            if (!result.data) {
                return {
                    isEnd: true,
                    data: [],
                };
            }
            result.data?.forEach((_) => resetMediaItem(_, this.plugin.name));
            return {
                isEnd: result.isEnd ?? true,
                data: result.data,
            };
        } catch (e: any) {
            // trace('查询作者信息失败', e?.message);
            // devLog('error', '查询作者信息失败', e, e?.message);
            console.log(e);
            throw e;
        }
    }

    /** 导入歌单 */
    async importMusicSheet(urlLike: string): Promise<IMusic.IMusicItem[]> {
        try {
            const result =
        (await this.plugin.instance?.importMusicSheet?.(urlLike)) ?? [];
            result.forEach((_) => resetMediaItem(_, this.plugin.name));
            return result;
        } catch (e: any) {
            console.log(e);
            // devLog('error', '导入歌单失败', e, e?.message);
            throw e instanceof Error ? e : new Error(String(e?.message ?? e));
        }
    }
    /** 导入单曲 */
    async importMusicItem(urlLike: string): Promise<IMusic.IMusicItem | null> {
        try {
            const result = await this.plugin.instance?.importMusicItem?.(urlLike);
            if (!result) {
                throw new Error("插件未能解析该链接对应的单曲");
            }
            resetMediaItem(result, this.plugin.name);
            return result;
        } catch (e: any) {
            console.log(e);
            // devLog('error', '导入单曲失败', e, e?.message);
            throw e instanceof Error ? e : new Error(String(e?.message ?? e));
        }
    }
    /** 获取榜单 */
    async getTopLists(): Promise<IMusic.IMusicSheetGroupItem[]> {
        try {
            const result = await this.plugin.instance?.getTopLists?.();
            if (!result) {
                throw new Error();
            }
            return result;
        } catch (e: any) {
            // devLog('error', '获取榜单失败', e, e?.message);
            return [];
        }
    }
    /** 获取榜单详情 */
    async getTopListDetail(
        topListItem: IMusic.IMusicSheetItem,
        page: number,
    ): Promise<IPlugin.ITopListInfoResult> {
        try {
            const result = await this.plugin.instance?.getTopListDetail?.(
                topListItem,
                page,
            );
            if (!result) {
                throw new Error();
            }
            if (result.musicList) {
                result.musicList.forEach((_) => resetMediaItem(_, this.plugin.name));
            }
            if (result.isEnd !== false) {
                result.isEnd = true;
            }
            return result;
        } catch (e: any) {
            // devLog('error', '获取榜单详情失败', e, e?.message);
            return {
                isEnd: true,
                topListItem,
                musicList: [],
            };
        }
    }

    /** 获取推荐歌单的tag */
    async getRecommendSheetTags(): Promise<IPlugin.IGetRecommendSheetTagsResult> {
        try {
            const result = await this.plugin.instance?.getRecommendSheetTags?.();
            if (!result) {
                throw new Error();
            }
            return result;
        } catch (e: any) {
            // devLog('error', '获取推荐歌单失败', e, e?.message);
            return {
                data: [],
            };
        }
    }
    /** 获取某个tag的推荐歌单 */
    async getRecommendSheetsByTag(
        tagItem: IMedia.IUnique,
        page?: number,
    ): Promise<ICommon.PaginationResponse<IMusic.IMusicSheetItem>> {
        try {
            const result = await this.plugin.instance?.getRecommendSheetsByTag?.(
                tagItem,
                page ?? 1,
            );
            if (!result) {
                throw new Error();
            }
            if (result.isEnd !== false) {
                result.isEnd = true;
            }
            if (!result.data) {
                result.data = [];
            }
            result.data.forEach((item) => resetMediaItem(item, this.plugin.name));

            return result;
        } catch (e: any) {
            // devLog('error', '获取推荐歌单详情失败', e, e?.message);
            return {
                isEnd: true,
                data: [],
            };
        }
    }

    async getMusicComments(musicItem: IMusic.IMusicItem, page = 1): Promise<IPlugin.IGetCommentResult> {
        try {
            const result = await this.plugin.instance?.getMusicComments?.(
                musicItem,
                page,
            );
            if (!result) {
                throw new Error();
            }
            return result;
        } catch (e: any) {
            return {
                isEnd: true,
                data: [],
            };
        }
    }

    /** 查找同一首歌的其他可完整播放版本 */
    async getMusicAlternatives(
        musicItem: IMusic.IMusicItem,
        page = 1,
        keyword?: string,
    ): Promise<IPlugin.IGetAlternativesResult> {
        try {
            const result = await this.plugin.instance?.getMusicAlternatives?.(
                resetMediaItem(musicItem, undefined, true),
                page,
                keyword,
            );
            if (!result || !Array.isArray(result.data)) {
                throw new Error();
            }
            result.data.forEach((item) => resetMediaItem(item, this.plugin.name));
            return {
                isEnd: result.isEnd ?? true,
                data: result.data,
            };
        } catch (e: any) {
            console.log(e);
            return {
                isEnd: true,
                data: [],
            };
        }
    }

    /**
     * 查找伴奏版本（唱卡拉OK 时用）。
     * 插件报错就当作没有伴奏
     */
    async getMusicInstrumentals(
        musicItem: IMusic.IMusicItem,
        page = 1,
        keyword?: string,
    ): Promise<IPlugin.IGetInstrumentalsResult | null> {
        if (!this.plugin.instance.getMusicInstrumentals) {
            return null;
        }
        try {
            return (
                (await this.plugin.instance.getMusicInstrumentals(
                    resetMediaItem(musicItem, undefined, true),
                    page,
                    keyword,
                )) ?? null
            );
        } catch (e: any) {
            return null;
        }
    }

    /** 查找这首歌对应的 MV 候选 */
    async getMusicVideoCandidates(
        musicItem: IMusic.IMusicItem,
        page = 1,
        keyword?: string,
    ): Promise<IPlugin.IGetVideoCandidatesResult> {
        try {
            const result = await this.plugin.instance?.getMusicVideoCandidates?.(
                resetMediaItem(musicItem, undefined, true),
                page,
                keyword,
            );
            if (!result || !Array.isArray(result.data)) {
                throw new Error();
            }
            // platform 改写成插件名，之后 getVideoSource 才能按 platform 找到插件
            result.data.forEach((item) => resetMediaItem(item, this.plugin.name));
            return {
                isEnd: result.isEnd ?? true,
                data: result.data,
            };
        } catch (e: any) {
            console.log(e);
            return {
                isEnd: true,
                data: [],
            };
        }
    }
}
