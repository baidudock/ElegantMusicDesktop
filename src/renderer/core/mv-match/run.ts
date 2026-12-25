/**
 * 自动匹配 MV 的完整动作：检索 → 评分 → 命中则写绑定并播放 → 给可纠正的反馈。
 *
 * 判定链路（只读）在 index.ts / pure.ts，这里集中放副作用，
 * 便于详情页按钮、右键菜单和诊断桥共用同一套行为。
 */

import { toast } from "react-toastify";
import { i18n } from "@/shared/i18n/renderer";
import { isSameMedia } from "@/common/media-util";
import { showModal } from "@renderer/components/Modal";
import { showMVPlayer } from "@renderer/components/Modal/templates/MVPlayer/store";
import { setMusicMv } from "@renderer/core/music-mv";
import trackPlayer from "@renderer/core/track-player";
import { autoMatchMv, setMvMatchRunner, type IMvAutoMatchResult } from "./index";

/** 打开候选列表（人工改选 / 纠正自动匹配结果） */
function openMvCandidates(
    musicItem: IMusic.IMusicItem,
    result?: IMvAutoMatchResult,
    /** 是否带「请手动选择」提示条；只有低置信度那种情况才带 */
    hint = true,
) {
    showModal("MusicVideoSearch", {
        musicItem,
        // 低置信度时把刚才算好的候选按顺序带过去，避免再检索一次
        initialItems: result?.ranked.map((ranked) => ranked.item),
        autoMatchHint: hint,
    });
}

/**
 * 点「自动匹配 MV」时调用。
 * 命中：写绑定 + 播放 + 提示条（点提示条可改选）；
 * 低置信度 / 没搜到 / 没插件：弹候选列表或提示，交给人处理。
 */
export async function runAutoMatchMv(
    musicItem: IMusic.IMusicItem,
): Promise<IMvAutoMatchResult | null> {
    const loading = toast.info(
        i18n.t("modal.music_video_search_auto_matching"),
        { autoClose: false, closeOnClick: false },
    );
    try {
        const result = await autoMatchMv(musicItem);
        toast.dismiss(loading);
        if (result.status === "unsupported") {
            toast.info(i18n.t("modal.music_video_search_unsupported"));
            // 没有插件支持时也要把候选列表打开：
            // 用户点第一次「搜索 MV」就该拿到能操作的东西，
            // 不能只留一句提示、逼他再点一次才有画面。
            openMvCandidates(musicItem, result, false);
            return result;
        }
        if (result.status === "empty") {
            toast.info(i18n.t("modal.music_video_search_empty"));
            openMvCandidates(musicItem, result, false);
            return result;
        }
        if (result.status === "low-confidence") {
            toast.info(i18n.t("modal.music_video_search_auto_match_low"));
            openMvCandidates(musicItem, result);
            return result;
        }
        const best = result.best;
        if (!best) {
            return result;
        }
        // 画面是这首的 MV，音频也得是它，否则音画对不上
        if (!isSameMedia(trackPlayer.currentMusic, musicItem)) {
            trackPlayer.playMusic(musicItem);
        }
        // 与手动选一样记住绑定，下次「观看 MV」直接用；改选会覆盖它
        await setMusicMv(musicItem, best.item);
        showMVPlayer({ musicItem, videoItem: best.item });
        toast.success(
            i18n.t("modal.music_video_search_auto_matched", {
                title: best.item.title,
                score: Math.round(best.score.score * 100),
            }),
            {
                onClick: () => {
                    openMvCandidates(musicItem);
                },
            },
        );
        return result;
    } catch (e) {
        toast.dismiss(loading);
        toast.error(
            i18n.t("modal.music_video_search_auto_match_fail", {
                reason: e?.message ?? "",
            }),
        );
        // 自动匹配中途失败（插件抛错、检索超时等）同样不留空白：
        // 打开候选列表，用户至少能改关键词重搜或从列表里挑。
        try {
            openMvCandidates(musicItem, undefined, false);
        } catch {
            // 弹窗都开不出来就只能靠上面那句错误提示了
        }
        return null;
    }
}

// 诊断桥通过它跑完整动作（写盘/播放/弹窗），index.ts 保持零 UI 依赖
setMvMatchRunner(runAutoMatchMv);
