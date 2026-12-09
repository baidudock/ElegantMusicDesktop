import { memo } from "react";

export type SvgAssetIconNames =
    | "album"
    | "ab-loop"
    | "array-download-tray"
    | "arrow-left-end-on-rectangle"
    | "arrows-pointing-in"
    | "arrows-pointing-out"
    | "cd"
    | "chat-bubble-left-ellipsis"
    | "check"
    | "check-circle"
    | "chevron-double-down"
    | "chevron-double-up"
    | "chevron-down"
    | "chevron-left"
    | "chevron-right"
    | "clock"
    | "cloud-arrow-down"
    | "code-bracket-square"
    | "cog-8-tooth"
    | "dashboard-speed"
    | "document-plus"
    | "film"
    | "fire"
    | "folder-open"
    | "font-size-larger"
    | "font-size-smaller"
    | "hand-thumb-up"
    | "headphone"
    | "heart-outline"
    | "heart"
    | "identification"
    | "language"
    | "list-bullet"
    | "lock-closed"
    | "lock-open"
    | "logo"
    | "lyric"
    | "lyric-en"
    | "magnifying-glass"
    | "microphone"
    | "minus"
    | "motion-play"
    | "musical-note"
    | "pause"
    | "pencil-square"
    | "picture-in-picture-line"
    | "play"
    | "playlist"
    | "plus"
    | "plus-circle"
    | "question-mark-circle"
    | "repeat-song-1"
    | "repeat-song"
    | "rolling-1s"
    | "shuffle"
    | "skip-left"
    | "skip-right"
    | "sort"
    | "sort-asc"
    | "sort-desc"
    | "sparkles"
    | "speaker-wave"
    | "speaker-x-mark"
    | "square"
    | "trash"
    | "trophy"
    | "t-shirt-line"
    | "user"
    | "visualizer"
    | "lq"
    | "sd"
    | "hq"
    | "sq"
    | "x-mark";

interface IProps {
    iconName: SvgAssetIconNames;
    size?: number;
    title?: string;
    color?: string;
}
/**
 *
 * @param props
 * @returns
 */
function SvgAsset(props: IProps) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const Svg = require(`@/assets/icons/${props.iconName}.svg`);

    return (
        <Svg.default
            title={props.title}
            style={{
                width: props.size,
                height: props.size,
                color: props.color,
            }}
        ></Svg.default>
    );
}

/**
 * 比较所有会影响渲染结果的 props。
 *
 * 早期只比较 iconName，导致 title / size / color 变化时不重渲染——
 * 例如 AB 循环按钮的 tooltip 会一直停留在初次挂载时的文案。
 */
export default memo(
    SvgAsset,
    (prev, curr) =>
        prev.iconName === curr.iconName &&
        prev.title === curr.title &&
        prev.size === curr.size &&
        prev.color === curr.color,
);
