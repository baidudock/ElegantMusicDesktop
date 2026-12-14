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
    /**
     * 原歌手是明显噪声（UP主/歌单名）且语料里没有可信歌手候选时置 true，
     * 表示「把歌手清空」。仅在歌名已被可靠矫正的前提下由装配层设置。
     * 用户手动改过的歌手不受影响（下方用 existing.artist 判定）。
     */
    clearNoiseArtist?: boolean;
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
 * - 建议值为空 → 不写盘（宁可保留原值），除非 clearNoiseArtist 明确要求清空
 * - 已有覆盖（用户手动改过）的字段不会被自动改写成解析值，也不会被清空
 * - clearNoiseArtist 仅在歌手是明显噪声且无可信候选时置位，写入 artist:"" 清空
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
    let clearedArtist = false;
    if (effectiveArtist && effectiveArtist !== shownArtist) {
        override.artist = effectiveArtist;
        changedFields.push("artist");
    } else if (
        input.clearNoiseArtist &&
        existing?.artist === undefined && // 只处理从没写过歌手覆盖的条目；用户手动改过的绝不清空
        shownArtist && // 本来就空歌手无需写盘
        (!effectiveArtist || effectiveArtist === rawArtist) // 语料没给出可信替代（回退成原值）
    ) {
        // 歌名已被可靠矫正、歌手却是噪声名且语料无候选：显式写空字符串清空。
        // 用独立标志绕过 sameSnapshot——text()("")==text(undefined)==""，快照看不出差异。
        // 幂等：清空后 existing.artist === ""（不再 undefined），下次进入条件不成立。
        override.artist = "";
        changedFields.push("artist");
        clearedArtist = true;
    }

    if (!changedFields.length || (!clearedArtist && sameSnapshot(before, snapshot(override)))) {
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
