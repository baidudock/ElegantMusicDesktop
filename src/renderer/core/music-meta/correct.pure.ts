/**
 * 「自动矫正歌曲名 / 歌手」的决策逻辑（零依赖纯模块）。
 *
 * 矫正结果落到 `music-meta` 覆盖层，展示层（歌单列表、播放栏、播放统计）
 * 自然统一；原始条目与插件数据一字不改，随时可恢复。
 *
 * 这里只回答两个问题：
 *   1. 这首歌的哪些字段该写进覆盖层（改了什么）
 *   2. 写进去的完整 override 是什么（`setMusicMeta` 的语义是
 *      「没放的字段表示恢复原始」，所以必须把已有覆盖原样带上）
 *
 * 判定输入里的 effective 来自 `resolveEffectiveMusic`：它已经优先尊重
 * 用户手动改过的信息，因此本模块不需要再判断来源，只比较显示值即可。
 */

export type ICorrectionField = "title" | "artist";

/** 覆盖层里可能出现的字段（与 setMusicMeta 保持一致） */
export interface ICorrectionOverride {
    title?: string;
    artist?: string;
    album?: string;
}

export interface ICorrectionInput {
    /** 原始条目里的值 */
    rawTitle?: unknown;
    rawArtist?: unknown;
    /** 统一解析后的建议值 */
    effectiveTitle?: unknown;
    effectiveArtist?: unknown;
    /** 已经存在的覆盖信息（含用户手动改过的字段） */
    existing?: ICorrectionOverride | null;
}

export interface ICorrectionDecision {
    /** 传给 setMusicMeta 的完整覆盖；null 表示无需写盘 */
    override: ICorrectionOverride | null;
    changedFields: ICorrectionField[];
    reason: "unchanged" | "corrected";
}

type IOverrideSnapshot = [string, string, string];

function text(value: unknown): string {
    if (typeof value === "string") {
        return value.normalize("NFKC").trim().replace(/\s+/g, " ");
    }
    if (typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    return "";
}

function snapshot(override: ICorrectionOverride): IOverrideSnapshot {
    return [
        text(override.title),
        text(override.artist),
        text(override.album),
    ];
}

function sameSnapshot(a: IOverrideSnapshot, b: IOverrideSnapshot): boolean {
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

/**
 * 决定是否矫正，并产出可直接交给 setMusicMeta 的完整 override。
 *
 * 契约：
 * - 建议值与当前显示值相同 → 不写盘（幂等，重复点右键不会有副作用）
 * - 建议值为空 → 不写盘（宁可保留原值，也不把歌名/歌手清掉）
 * - 已有覆盖（用户手动改过）的字段不会被自动改写成解析值
 * - album 等无关字段原样保留，不会因为批量矫正被「恢复原始」
 */
export function decideMusicMetaCorrection(
    input: ICorrectionInput,
): ICorrectionDecision {
    const rawTitle = text(input.rawTitle);
    const rawArtist = text(input.rawArtist);
    const effectiveTitle = text(input.effectiveTitle);
    const effectiveArtist = text(input.effectiveArtist);
    const existing = input.existing ?? {};

    const override: ICorrectionOverride = {};
    if (text(existing.title)) {
        override.title = text(existing.title);
    }
    if (text(existing.artist)) {
        override.artist = text(existing.artist);
    }
    if (text(existing.album)) {
        override.album = text(existing.album);
    }
    const before = snapshot(override);

    // 当前实际显示的值（applyMusicMeta 之后）
    const shownTitle = override.title ?? rawTitle;
    const shownArtist = override.artist ?? rawArtist;

    const changedFields: ICorrectionField[] = [];
    if (effectiveTitle && effectiveTitle !== shownTitle) {
        override.title = effectiveTitle;
        changedFields.push("title");
    }
    if (effectiveArtist && effectiveArtist !== shownArtist) {
        override.artist = effectiveArtist;
        changedFields.push("artist");
    }

    if (!changedFields.length || sameSnapshot(before, snapshot(override))) {
        return {
            override: null,
            changedFields: [],
            reason: "unchanged",
        };
    }
    return {
        override,
        changedFields,
        reason: "corrected",
    };
}
