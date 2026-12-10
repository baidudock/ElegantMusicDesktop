/**
 * 窗口标题的显示层处理。
 *
 * 标题里的品牌名要走 i18n —— 中文界面显示「ElegantMusic」，
 * 英文界面显示「ElegantMusic」。HTML 里的静态 `<title>` 只是首屏兜底，
 * i18n 初始化完成后由本函数覆盖。
 *
 * 拼接逻辑放在 `pure.ts`（零依赖、可单测），这里只负责接 i18n。
 */

import i18n from "i18next";
import {
    buildWindowTitle as buildTitle,
    WindowTitleKind,
} from "./pure.ts";

export type { WindowTitleKind };
export { buildWindowTitle as buildWindowTitlePure } from "./pure.ts";

function translate(key: string): string | undefined {
    try {
        const value = i18n.t(key) as unknown as string;
        return typeof value === "string" && value ? value : undefined;
    } catch {
        return undefined;
    }
}

/**
 * 按当前语言拼出窗口标题。
 *
 * @param kind 窗口类型
 */
export function buildWindowTitle(kind: WindowTitleKind = "main"): string {
    return buildTitle(
        translate("common.app_name"),
        kind,
        translate("common.app_title_visualization"),
    );
}

/** 把当前语言下的标题写进 document.title */
export function applyWindowTitle(kind: WindowTitleKind = "main") {
    try {
        document.title = buildWindowTitle(kind);
    } catch {
        // 文档不可用时忽略：标题只是显示层，不该影响启动
    }
}
