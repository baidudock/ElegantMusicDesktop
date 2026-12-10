/**
 * 窗口标题拼接的纯逻辑。
 *
 * 跟 i18n 解耦：传进来的品牌名与后缀决定最终标题，
 * 这样单测不必初始化 i18next。
 */

/** 窗口标题种类 */
export type WindowTitleKind = "main" | "visualization";

/** 品牌名缺失时的兜底 */
export const BRAND_FALLBACK = "ElegantMusic";

/** 可视化后缀缺失时的兜底 */
export const VISUALIZATION_FALLBACK = "可视化";

/**
 * 拼出窗口标题。
 *
 * @param brand 品牌名（来自 i18n 的 `common.app_name`）
 * @param kind 窗口类型
 * @param visualization 可视化窗口标题的后缀（来自 i18n）
 */
export function buildWindowTitle(
    brand?: string | null,
    kind: WindowTitleKind = "main",
    visualization?: string | null,
): string {
    const name = brand && brand.trim() ? brand : BRAND_FALLBACK;
    if (kind === "visualization") {
        const suffix =
            visualization && visualization.trim()
                ? visualization
                : VISUALIZATION_FALLBACK;
        return `${name} ${suffix}`;
    }
    return name;
}
