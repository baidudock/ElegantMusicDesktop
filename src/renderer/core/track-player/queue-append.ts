/**
 * 「把一批歌追加到播放队列末尾」的纯逻辑。
 *
 * 单独成文件是为了让 node:test 能直接加载：
 * 零依赖，不碰 Electron 与浏览器全局。
 *
 * 与 `addNext` 的区别（两者语义不同，别混用）：
 * - `addNext`：插到**当前歌曲之后**，并把当前曲顶到最前 ——
 *   对应「下一首播放这个」。
 * - 本模块的 `appendToQueue`：追加到**队尾**、**不打断当前播放** ——
 *   对应「把这张歌单加到播放列表后面」。
 */

/** 一首歌的最小身份信息：平台 + id 唯一确定一首歌 */
export interface IQueueMediaIdentity {
    platform: string;
    id: string;
}

/** 追加结果：真正入队的歌，以及被跳过的重复歌 */
export interface IAppendToQueueResult<T> {
    /** 实际追加进去的歌（已去掉重复项） */
    appended: T[];
    /** 因为已在队列里而被跳过的歌 */
    skipped: T[];
}

/**
 * 一首歌的身份键。
 *
 * 与项目里其它地方保持一致（`createUniqueMap` / `isSameMedia`）：
 * 同一首歌在不同歌单里是同一个对象，靠 platform + id 判定。
 */
export function getQueueIdentityKey(item: IQueueMediaIdentity): string {
    return `${item.platform}::${item.id}`;
}

/**
 * 把一批歌追加到队列末尾，跳过已在队列里的歌。
 *
 * 规则：
 * 1. **只在「旧队列 + 本批」之间去重**：本批内部也去重，
 *    同一次追加里不会出现两首一样的歌。
 * 2. 已在队列里的歌**跳过**而不是重复添加 —— 队列面板按
 *    platform + id 标识条目，重复项会让用户删不干净。
 * 3. **不改变当前播放位置**：追加只动队尾，前面的条目原样保留，
 *    当前曲的下标自然也不变。
 *
 * @param oldQueue 现有队列
 * @param newItems 要追加的歌
 */
export function appendToQueue<T extends IQueueMediaIdentity>(
    oldQueue: T[],
    newItems: T[],
): IAppendToQueueResult<T> {
    const seen = new Set<string>();
    for (const item of oldQueue) {
        seen.add(getQueueIdentityKey(item));
    }

    const appended: T[] = [];
    const skipped: T[] = [];
    for (const item of newItems) {
        if (!item) {
            continue;
        }
        const key = getQueueIdentityKey(item);
        if (seen.has(key)) {
            skipped.push(item);
            continue;
        }
        seen.add(key);
        appended.push(item);
    }

    return { appended, skipped };
}
