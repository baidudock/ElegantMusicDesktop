/**
 * AB 片段导出的纯逻辑（零依赖，可被 node:test 直接加载）。
 *
 * 导出要解决的核心问题是「把 [A, B] 这段时间从整首歌里取出来」。
 *
 * 本项目**没有音频编码器**（依赖里没有 ffmpeg 绑定，也没有 lame/ffmpeg wasm），
 * 所以不能「解码 → 裁剪 → 重编码」。可行的只有**字节级区间裁剪**：
 * 按 A/B 映射到文件内的字节区间，只把那部分字节写进新文件。
 *
 * 这条路对**固定比特率**的容器（MP3 / AAC）是准确的；
 * 对 VBR（可变比特率）只能做到「大致」，因为「时间 → 字节」不是线性关系。
 * 此外起点/终点各留 FRAME_MARGIN_SEC 防切帧余量，产出片段会比所选区间
 * 长约 2 × FRAME_MARGIN_SEC（约 0.1s）—— **CBR 音源同样如此**。
 * 因此本模块的映射一律**保守取整**，宁可多给一点字节，
 * 也不要把区间切到内容中间 —— 多出来的部分仍然是合法音频帧，
 * 播放器会自己跳过，而少切会切掉半个帧导致爆音。
 *
 * 判定逻辑全部放这里，便于覆盖各种边界；
 * 实际取字节与写盘在 exporter.ts（依赖 DOM / Node API，不进单测）。
 */

/** 时间点取整精度（毫秒），与 AB 循环本身一致 */
const ROUND_MS = 1000;

/**
 * 防切帧余量（秒）：起点向前、终点向后各留这么多，
 * 避免把音频帧切在中间导致爆音。双向合计约 0.1 秒。
 *
 * 为什么是 0.05 而不是更早的 0.25：端到端实测（见
 * scripts/verify-ab-export.js）证明偏差**全部**来自这个余量，
 * 恒定且与区间长度无关，没有别的误差来源；0.05s 对 128kbps MP3
 * 约等于 2 个帧（单帧 ~26ms），足够防切帧，又不会让用户
 * 「选 10 秒导出 10.5 秒」。
 */
const FRAME_MARGIN_SEC = 0.05;

/** 允许的最大片段时长（秒）。超过这个值多半是时间轴算错了 */
export const AB_EXPORT_MAX_SPAN = 60 * 60;

/** 单个区间至少要有这么长（秒），比 AB 循环本身的 0.5s 宽松一点 */
export const AB_EXPORT_MIN_SPAN = 0.1;

/**
 * 导出区间（秒）。
 */
export interface IAbExportRange {
    /** 起点（秒） */
    a: number;
    /** 终点（秒） */
    b: number;
}

/**
 * 导出区间的有效跨度（秒）。
 *
 * 非 looping 态（还没设 B 点）返回 0 —— 没有可导出的区间。
 */
export function exportSpan(range: IAbExportRange | null | undefined): number {
    if (!range) {
        return 0;
    }
    const a = Number(range.a);
    const b = Number(range.b);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
        return 0;
    }
    const span = Math.round((b - a) * ROUND_MS) / ROUND_MS;
    return Number.isFinite(span) && span > 0 ? span : 0;
}

/**
 * 判定当前能不能导出。
 *
 * 必须同时满足：
 * - 区间存在且跨度不小于 AB_EXPORT_MIN_SPAN
 * - 跨度不超过 AB_EXPORT_MAX_SPAN
 *
 * @param range 待导出的区间
 * @param reason 不可导出时的原因码（用于给用户不同提示）
 */
export function canExportRange(
    range: IAbExportRange | null | undefined,
): { ok: boolean; reason?: "no-range" | "too-short" | "too-long" } {
    const span = exportSpan(range);
    if (span <= 0) {
        return { ok: false, reason: "no-range" };
    }
    if (span < AB_EXPORT_MIN_SPAN) {
        return { ok: false, reason: "too-short" };
    }
    if (span > AB_EXPORT_MAX_SPAN) {
        return { ok: false, reason: "too-long" };
    }
    return { ok: true };
}

/**
 * 把时间点换算成字节偏移。
 *
 * 前提是**恒定比特率**：每秒的字节数 = 文件大小 / 总时长。
 *
 * 对 VBR 音频这个映射只是近似 —— 所以：
 * - 起点向**前**取整到整秒以下，尽量保证不切掉内容开头
 * - 终点向**后**取整，保证不切掉内容结尾
 *
 * @param seconds 时间点（秒）
 * @param totalBytes 整首歌的字节数
 * @param duration 整首歌的时长（秒）
 * @returns 字节偏移；参数非法时返回 0
 */
export function timeToByteOffset(
    seconds: number,
    totalBytes: number,
    duration: number,
): number {
    const t = Number(seconds);
    const size = Number(totalBytes);
    const dur = Number(duration);
    if (
        !Number.isFinite(t) ||
        !Number.isFinite(size) ||
        !Number.isFinite(dur) ||
        size <= 0 ||
        dur <= 0
    ) {
        return 0;
    }
    const clamped = Math.min(Math.max(t, 0), dur);
    const ratio = size / dur;
    const offset = Math.floor(clamped * ratio);
    // 起点再往前让一点：宁可多给（开头多一点静音），不要切掉内容
    const margin = Math.floor(ratio * FRAME_MARGIN_SEC);
    return Math.min(Math.max(offset - margin, 0), size);
}

/**
 * 计算要裁剪的字节区间。
 *
 * @param range 导出区间（秒）
 * @param totalBytes 整首歌的字节数
 * @param duration 整首歌的时长（秒）
 * @returns 起止字节（含起不含止）；无法计算时返回 null
 */
export function computeByteRange(
    range: IAbExportRange | null | undefined,
    totalBytes: number,
    duration: number,
): { start: number; end: number } | null {
    const size = Number(totalBytes);
    const dur = Number(duration);
    if (
        !Number.isFinite(size) ||
        !Number.isFinite(dur) ||
        size <= 0 ||
        dur <= 0
    ) {
        return null;
    }
    const span = exportSpan(range);
    if (span <= 0) {
        return null;
    }
    // 起点向前让一点，终点向后让一点：
    // 宁可多给（多出来的仍是合法音频帧），也不要把内容切在中间。
    const ratio = size / dur;
    const start = timeToByteOffset(range!.a, size, dur);
    const end = Math.min(
        Math.ceil(range!.b * ratio + ratio * FRAME_MARGIN_SEC),
        size,
    );
    if (end <= start) {
        return null;
    }
    return { start, end };
}

/**
 * 构造导出文件的文件名（不含扩展名）。
 *
 * 复用下载器的文件名安全化规则 —— 歌名里有 `/ \ ? * " < > :` 会让写盘失败。
 *
 * 形如 `歌名-歌手 [12.3s-45.6s]`。
 */
export function buildExportFileName(
    title?: string | null,
    artist?: string | null,
    range?: IAbExportRange | null,
): string {
    const safe = (part?: string | null) =>
        (part ?? "")
            .replace(/[/\\?*"<>|:]/g, "_")
            .replace(/[. ]+$/, "")
            .trim();
    const base = `${safe(title) || "unknown"}-${safe(artist) || "unknown"}`;
    const span = exportSpan(range);
    if (span <= 0) {
        return base;
    }
    const a = Math.max(0, Number(range!.a) || 0).toFixed(1);
    const b = Math.max(0, Number(range!.b) || 0).toFixed(1);
    return `${base} [${a}s-${b}s]`;
}

/**
 * 判定这个音源能不能用字节裁剪的方式导出。
 *
 * @param url 音源地址
 * @param contentType 响应头里的 content-type（可选）
 */
export function isByteTrimmableSource(
    url?: string | null,
    contentType?: string | null,
): boolean {
    const target = (url ?? "").toLowerCase();
    const type = (contentType ?? "").toLowerCase();
    // HLS 是分片流，字节裁剪没有意义
    if (target.includes(".m3u8") || type.includes("mpegurl")) {
        return false;
    }
    // 已知可以按字节裁剪的容器
    if (
        target.includes(".mp3") ||
        target.includes(".m4a") ||
        target.includes(".mp4") ||
        target.includes(".aac") ||
        target.includes(".flac") ||
        target.includes(".wav") ||
        target.includes(".ogg") ||
        type.includes("audio/") ||
        type.includes("video/mp4")
    ) {
        return true;
    }
    // 认不出来时保守地不拦 —— 由实际拉取结果决定
    return true;
}

/**
 * 把字节数格式化成人类可读的体积。
 */
export function formatBytes(bytes: number): string {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) {
        return "0 B";
    }
    const units = ["B", "KB", "MB", "GB"];
    let value = n;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx += 1;
    }
    return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}
