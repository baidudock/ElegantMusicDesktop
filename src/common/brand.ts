/**
 * 品牌名（显示层）。
 *
 * 本项目是 MusicFree 的衍生定制版，对外品牌为 **ElegantMusic**。
 *
 * 重要边界：**只改显示层，不改技术标识**。
 *
 * 以下标识保持原样，任何改动都会造成用户数据丢失或历史更新包失配：
 *
 * | 标识 | 取值 | 为什么不能改 |
 * | --- | --- | --- |
 * | 可执行文件名 | `MusicFree.exe` | 更新器资产命名硬契约，且覆盖安装按此名替换 |
 * | 深链协议 | `musicfree://` | 外部链接与插件约定 |
 * | 应用 ID | `fun.upup.musicfree` | 安装版身份，变了会与旧安装并存 |
 * | 用户数据目录 | `%APPDATA%\MusicFree` | 歌单、播放记录、设置都在这里 |
 * | 插件存储目录 | `musicfree-plugins` 等 | 同上 |
 * | `app.getName()` | `MusicFree` | 决定 userData 目录名，改名等于换用户数据目录 |
 *
 * 因此这里只提供「给人看的名字」，技术标识一律沿用旧值。
 */

/** 品牌英文名（英文界面、exe 之外的标识场景） */
export const brandNameEn = "ElegantMusic";

/** 品牌中文名（中文界面，带副名） */
export const brandNameZh = "ElegantMusic";

/**
 * 按语言取品牌名。
 *
 * @param lang 语言代码，如 `zh-CN`、`zh-TW`、`en-US`；传空或未知语言按英文处理
 */
export function getBrandName(lang?: string | null): string {
    if (!lang) {
        return brandNameEn;
    }
    const normalized = lang.toLowerCase();
    if (normalized.startsWith("zh")) {
        return brandNameZh;
    }
    return brandNameEn;
}
