/**
 * 「搜索 MV」整合入口的装配层。
 *
 * 把原「自动匹配 MV」和「搜索 MV」合成一个入口：
 *   - 第一次点：跑自动匹配（命中则绑定并播放，低置信度则弹候选列表）；
 *   - 同一首歌再点：直接打开原来的「搜索 MV」候选弹窗，供人工改选。
 *
 * 状态按歌曲主键记在会话内存里，重启应用后回到首次自动匹配。
 */

import { getMediaPrimaryKey } from "@/common/media-util";
import { showModal } from "@renderer/components/Modal";
import {
    decideMvSearchEntry,
    withTriedMvSearchKey,
} from "./search-entry.pure";
import { runAutoMatchMv } from "./run";
import type { IMvAutoMatchResult } from "./index";

let autoMatchTriedKeys: ReadonlySet<string> = new Set();

/** 仅供诊断/重置使用 */
export function resetMvSearchEntryState(): void {
    autoMatchTriedKeys = new Set();
}

export async function handleSearchMv(
    musicItem: IMusic.IMusicItem,
): Promise<IMvAutoMatchResult | null> {
    const key = getMediaPrimaryKey(musicItem);
    if (decideMvSearchEntry(autoMatchTriedKeys, key) === "auto-match") {
        autoMatchTriedKeys = withTriedMvSearchKey(autoMatchTriedKeys, key);
        return runAutoMatchMv(musicItem);
    }
    showModal("MusicVideoSearch", { musicItem });
    return null;
}
