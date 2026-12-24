/**
 * 「搜索 MV」整合入口的纯决策逻辑（零依赖）。
 *
 * 第一次点某首歌的「搜索 MV」先跑自动匹配；若自动播出的 MV 不符合，
 * 再点同一首歌的「搜索 MV」就直接打开原来的候选搜索弹窗。
 * 状态按歌曲主键隔离，换一首歌仍可自动匹配。
 */

export type IMvSearchEntryAction = "auto-match" | "manual-search";

/** 已试过自动匹配的歌 → 手动搜索；否则 → 自动匹配 */
export function decideMvSearchEntry(
    triedKeys: ReadonlySet<string>,
    songKey: string,
): IMvSearchEntryAction {
    return triedKeys.has(songKey) ? "manual-search" : "auto-match";
}

/** 返回记下本次自动匹配后的新集合，不修改入参 */
export function withTriedMvSearchKey(
    triedKeys: ReadonlySet<string>,
    songKey: string,
): Set<string> {
    const next = new Set(triedKeys);
    next.add(songKey);
    return next;
}
