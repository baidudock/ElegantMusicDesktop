/**
 * iTunes 曲目检索的「两轮」编排（纯逻辑层）。
 *
 * ## 为什么需要两轮
 *
 * iTunes 的曲目搜索是模糊匹配，歌名越常见，前排候选越被同名歌占满。
 * 实测（2026-12-25）：`term=Team` 返回的前 20 条全是别人的同名歌
 * （Lorde / Cara / Ed Sheeran / Bon Iver / Iggy Azalea …），
 * 唱《Team》的 Natania 根本不在其中 —— 于是每条候选都因歌手不符被拒，
 * 整条 iTunes 兜底落空，背景信息一片空白。
 * 而 `term=Team Natania` 第一条即命中目标作品。
 *
 * 所以：先按纯歌名搜一轮（保持原有召回，不动既有命中），
 * 仍无结果再把歌手拼进搜索词搜一轮。
 *
 * ## 为什么不直接查「歌名+歌手」
 *
 * 纯歌名搜索对「歌名唯一」的场景召回更宽（可能命中同名的正确版本），
 * 拼歌手反而可能把带后缀的合法写法（如 `Fix You (Live)`）挤掉。
 * 因此保留两轮：先宽后窄。
 */

import type { IItunesTrackRaw } from "./profile-merge.pure.ts";

/**
 * 在候选歌名上跑「先纯歌名、后带歌手」的两轮检索。
 *
 * @param search        实际的检索回调；`artistInTerm` 为 true 时应把歌手拼进搜索词
 * @param titleCandidates 候选歌名（由调用方按「括号拆分 / 去噪」等规则给出）
 * @param artist        歌手名；为空时只跑第一轮
 * @returns 首个命中的曲目；两轮都没命中时返回 undefined
 */
export async function searchItunesTrackByCandidates(
    search: (
        candidate: string,
        artistInTerm: boolean,
    ) => Promise<IItunesTrackRaw | null>,
    titleCandidates: string[],
    artist?: string,
): Promise<IItunesTrackRaw | undefined> {
    // 第一轮：只搜歌名（歌手仅用于结果校验，不进搜索词）
    for (const candidate of titleCandidates) {
        const hit = await search(candidate, false);
        if (hit) {
            return hit;
        }
    }
    // 第二轮：带上歌手再搜一轮（歌名过于常见时的兜底）
    if (!String(artist ?? "").trim()) {
        return undefined;
    }
    for (const candidate of titleCandidates) {
        const hit = await search(candidate, true);
        if (hit) {
            return hit;
        }
    }
    return undefined;
}
