/**
 * 音质判定的纯逻辑：输入音频文件的头部字节，输出编码格式与音质分级。
 *
 * 设计约束：
 * - 零运行时依赖，Node 可直接跑单测（见 pure.test.ts）；
 * - 只读字节，不碰 <audio>、不碰音量模型、不碰音频链路（AGENTS.md 红线 4）；
 * - 分级必须带置信度与依据：读得到码率就说码率，读不到就明确落 unknown，
 *   绝不用插件的「播放档位」冒充真实码率，也不编造精确数字。
 *
 * i18n 边界：本模块只输出结构化的 grade / basis.kind / 数值，
 * 文案映射交给 UI 层，避免把中文写死在纯模块里。
 */

export type QualityGrade = "lossless" | "high" | "medium" | "low" | "unknown";
export type Confidence = "high" | "medium" | "low" | "none";

/** 依据种类，UI 层按 kind 翻译，value 填入具体数值 */
export type BasisKind =
    | "lossless_container"
    | "cbr_bitrate"
    | "vbr_bitrate"
    | "estimated_bitrate"
    | "codec_only"
    | "plugin_quality"
    | "no_data";

export interface IBasis {
    kind: BasisKind;
    value?: number | string;
}

/** 从文件头读出的编码信息，字段缺失表示无法从头部确定 */
export interface IAudioFormatInfo {
    /** 容器：MP3 / FLAC / WAV / AAC / M4A / OGG / WebM / Unknown */
    container: string;
    /** 编码：MPEG Layer III / FLAC / PCM / AAC-LC / Opus / Vorbis 等 */
    codec?: string;
    /** 采样率 Hz */
    sampleRate?: number;
    /** 声道数 */
    channels?: number;
    /** 位深（仅无损格式可靠） */
    bitsPerSample?: number;
    /** 码率 kbps */
    bitrateKbps?: number;
    /** 码率来源 */
    bitrateKind?: "cbr" | "vbr" | "estimated";
    /** 是否无损编码 */
    lossless: boolean;
}

export interface IQualityAssessment {
    grade: QualityGrade;
    confidence: Confidence;
    format: IAudioFormatInfo;
    basis: IBasis[];
}

/** MPEG 音频版本位 */
const MPEG_VERSIONS: ReadonlyArray<number | null> = [2.5, null, 2, 1];
/** layer 位（值 1=Layer III, 2=Layer II, 3=Layer I） */
const MPEG_LAYERS: ReadonlyArray<number | null> = [null, 3, 2, 1];

/** 码率表 kbps，索引为 header 里的 bitrate index（1–14） */
const MPEG1_LAYER3_BITRATES = [
    0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const MPEG2_LAYER3_BITRATES = [
    0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];
/** 采样率表 Hz */
const MPEG1_RATES = [44100, 48000, 32000];
const MPEG2_RATES = [22050, 24000, 16000];
const MPEG25_RATES = [11025, 12000, 8000];

/** 读取 ASCII 字符串 */
function ascii(bytes: Uint8Array, offset: number, length: number): string {
    let result = "";
    for (let i = 0; i < length; i++) {
        result += String.fromCharCode(bytes[offset + i] ?? 0);
    }
    return result;
}

/** 大端 32 位整数 */
function be32(bytes: Uint8Array, offset: number): number {
    return (
        ((bytes[offset] ?? 0) << 24) |
        ((bytes[offset + 1] ?? 0) << 16) |
        ((bytes[offset + 2] ?? 0) << 8) |
        (bytes[offset + 3] ?? 0)
    ) >>> 0;
}

/** 小端 16 位整数（RIFF/WAV 全部用小端） */
function le16(bytes: Uint8Array, offset: number): number {
    return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

/** 小端 32 位整数 */
function le32(bytes: Uint8Array, offset: number): number {
    return (
        ((bytes[offset + 3] ?? 0) << 24) |
        ((bytes[offset + 2] ?? 0) << 16) |
        ((bytes[offset + 1] ?? 0) << 8) |
        (bytes[offset] ?? 0)
    ) >>> 0;
}

/** ID3v2 标签头长度（synchsafe，每字节只用低 7 位） */
function id3v2Size(bytes: Uint8Array): number {
    const a = bytes[6] ?? 0;
    const b = bytes[7] ?? 0;
    const c = bytes[8] ?? 0;
    const d = bytes[9] ?? 0;
    return ((a & 0x7f) << 21) | ((b & 0x7f) << 14) | ((c & 0x7f) << 7) | (d & 0x7f);
}

/** 判断是否为合法 MPEG 帧头，并解析出参数 */
function parseMpegFrame(bytes: Uint8Array, offset: number) {
    if (
        offset < 0 ||
        offset + 4 > bytes.length ||
        bytes[offset] !== 0xff ||
        (bytes[offset + 1] & 0xe0) !== 0xe0
    ) {
        return null;
    }
    const versionBits = (bytes[offset + 1] >> 3) & 0x03;
    const layerBits = (bytes[offset + 1] >> 1) & 0x03;
    const version = MPEG_VERSIONS[versionBits];
    const layer = MPEG_LAYERS[layerBits];
    if (version === null || layer === null || layer !== 3) {
        return null;
    }
    const bitrateIndex = (bytes[offset + 2] >> 4) & 0x0f;
    const rateIndex = (bytes[offset + 2] >> 2) & 0x03;
    const padding = (bytes[offset + 2] >> 1) & 0x01;
    const channelBits = (bytes[offset + 3] >> 6) & 0x03;
    if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
        return null;
    }
    const rates =
        version === 1
            ? MPEG1_RATES
            : version === 2
                ? MPEG2_RATES
                : MPEG25_RATES;
    const sampleRate = rates[rateIndex];
    const bitrateKbps =
        version === 1
            ? MPEG1_LAYER3_BITRATES[bitrateIndex]
            : MPEG2_LAYER3_BITRATES[bitrateIndex];
    if (!sampleRate || !bitrateKbps) {
        return null;
    }
    const samplesPerFrame = version === 1 ? 1152 : 576;
    const frameLength =
        Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
    return {
        version,
        sampleRate,
        bitrateKbps,
        channels: channelBits === 3 ? 1 : 2,
        samplesPerFrame,
        frameLength,
    };
}

/** 读 Xing/Info 头里的 VBR 平均码率（返回 kbps） */
function readXingBitrate(
    bytes: Uint8Array,
    frameOffset: number,
    frame: NonNullable<ReturnType<typeof parseMpegFrame>>,
): number | null {
    // Xing 的位置 = 帧头 4 字节 + 边信息（CRC 不存在时）
    // MPEG1: stereo 32 / mono 17；MPEG2: stereo 17 / mono 9
    const sideInfo = frame.version === 1 ? (frame.channels === 1 ? 17 : 32) : frame.channels === 1 ? 9 : 17;
    const base = frameOffset + 4 + sideInfo;
    if (base + 12 > bytes.length) {
        return null;
    }
    const tag = ascii(bytes, base, 4);
    if (tag !== "Xing" && tag !== "Info") {
        return null;
    }
    const flags = be32(bytes, base + 4);
    if (!(flags & 0x01) || !(flags & 0x02)) {
        return null;
    }
    const frames = be32(bytes, base + 8);
    const byteCount = be32(bytes, base + 12);
    if (!frames || !byteCount) {
        return null;
    }
    const duration = (frames * frame.samplesPerFrame) / frame.sampleRate;
    if (!duration) {
        return null;
    }
    return Math.round((byteCount * 8) / duration / 1000);
}

/** MP3：跳过 ID3，解析第一帧 + Xing + 连续帧平均 */
function parseMp3(bytes: Uint8Array): IAudioFormatInfo | null {
    let start = 0;
    if (ascii(bytes, 0, 3) === "ID3") {
        start = 10 + id3v2Size(bytes);
    }
    // 容错：标签后可能有少量填充字节，向前找 8KB
    let frameOffset = -1;
    let frame: ReturnType<typeof parseMpegFrame> = null;
    const limit = Math.min(bytes.length - 4, start + 8192);
    for (let i = start; i <= limit; i++) {
        const parsed = parseMpegFrame(bytes, i);
        if (parsed) {
            frameOffset = i;
            frame = parsed;
            break;
        }
    }
    if (!frame || frameOffset < 0) {
        return null;
    }
    const info: IAudioFormatInfo = {
        container: "MP3",
        codec: "MPEG Layer III",
        sampleRate: frame.sampleRate,
        channels: frame.channels,
        bitrateKbps: frame.bitrateKbps,
        bitrateKind: "cbr",
        lossless: false,
    };
    const xing = readXingBitrate(bytes, frameOffset, frame);
    if (xing && xing > 0) {
        info.bitrateKbps = xing;
        info.bitrateKind = "vbr";
        return info;
    }
    // 扫描后续帧：全部相同 → CBR，不同 → 估算平均（VBR）
    let sum = 0;
    let count = 0;
    let varied = false;
    let offset = frameOffset;
    while (count < 8 && offset + 4 <= bytes.length) {
        const parsed = parseMpegFrame(bytes, offset);
        if (!parsed || parsed.frameLength <= 0) {
            break;
        }
        sum += parsed.bitrateKbps;
        count++;
        if (parsed.bitrateKbps !== frame.bitrateKbps) {
            varied = true;
        }
        offset += parsed.frameLength;
    }
    if (count > 1) {
        info.bitrateKbps = Math.round(sum / count);
        info.bitrateKind = varied ? "estimated" : "cbr";
    }
    return info;
}

/** FLAC：STREAMINFO 里直接有采样率、声道、位深 */
function parseFlac(bytes: Uint8Array): IAudioFormatInfo | null {
    if (ascii(bytes, 0, 4) !== "fLaC") {
        return null;
    }
    // 第一个 metadata block 头：1 字节（末块标志 + 类型）+ 3 字节长度
    const type = bytes[4] & 0x7f;
    const length = ((bytes[5] ?? 0) << 16) | ((bytes[6] ?? 0) << 8) | (bytes[7] ?? 0);
    if (type !== 0 || length < 34 || 8 + 34 > bytes.length) {
        return { container: "FLAC", codec: "FLAC", lossless: true };
    }
    const base = 8;
    // STREAMINFO: min/max block(2+2), min/max frame(3+3) = 10 字节后是 8 字节打包字段
    const packed = bytes.slice(base + 10, base + 18);
    const sampleRate = (packed[0] << 12) | (packed[1] << 4) | ((packed[2] ?? 0) >> 4);
    const channels = (((packed[2] ?? 0) >> 1) & 0x07) + 1;
    const bitsPerSample = ((((packed[2] ?? 0) & 0x01) << 4) | ((packed[3] ?? 0) >> 4)) + 1;
    return {
        container: "FLAC",
        codec: "FLAC",
        sampleRate: sampleRate || undefined,
        channels,
        bitsPerSample,
        lossless: true,
    };
}

/** WAV：fmt chunk 里有采样率、位深、byte rate */
function parseWav(bytes: Uint8Array): IAudioFormatInfo | null {
    if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") {
        return null;
    }
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const id = ascii(bytes, offset, 4);
        const size = le32(bytes, offset + 4);
        const data = offset + 8;
        if (id === "fmt " && data + 16 <= bytes.length) {
            const audioFormat = le16(bytes, data);
            const channels = le16(bytes, data + 2);
            const sampleRate = le32(bytes, data + 4);
            const byteRate = le32(bytes, data + 8);
            const bitsPerSample = le16(bytes, data + 14);
            const pcm = audioFormat === 1 || audioFormat === 0xfffe;
            return {
                container: "WAV",
                codec: pcm ? "PCM" : `WAV format ${audioFormat}`,
                sampleRate: sampleRate || undefined,
                channels: channels || undefined,
                bitsPerSample: bitsPerSample || undefined,
                bitrateKbps: pcm && byteRate ? Math.round((byteRate * 8) / 1000) : undefined,
                bitrateKind: pcm && byteRate ? "cbr" : undefined,
                lossless: pcm,
            };
        }
        offset = data + size + (size % 2);
    }
    return { container: "WAV", lossless: false };
}

/** AAC ADTS：syncword + 采样率索引 + 声道配置（ADTS 不含码率） */
function parseAdts(bytes: Uint8Array): IAudioFormatInfo | null {
    if (bytes.length < 7 || bytes[0] !== 0xff || (bytes[1] & 0xf0) !== 0xf0) {
        return null;
    }
    // layer 必须为 00
    if (((bytes[1] >> 1) & 0x03) !== 0) {
        return null;
    }
    const profileIndex = (bytes[2] >> 6) & 0x03;
    const rateIndex = (bytes[2] >> 2) & 0x0f;
    const channels = ((bytes[2] & 0x01) << 2) | ((bytes[3] >> 6) & 0x03);
    const rates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    const sampleRate = rateIndex < rates.length ? rates[rateIndex] : undefined;
    const profile = ["Main", "LC", "SSR", "LTP"][profileIndex] ?? "LC";
    return {
        container: "AAC",
        codec: `AAC-${profile}`,
        sampleRate,
        channels: channels || undefined,
        lossless: false,
    };
}

/** OGG：OpusHead / Vorbis 识别头 */
function parseOgg(bytes: Uint8Array): IAudioFormatInfo | null {
    if (ascii(bytes, 0, 4) !== "OggS") {
        return null;
    }
    // 第一页 header 类型 + 段表在 offset 26/27，找到 payload 起点后比对识别头
    const segments = bytes[26] ?? 0;
    const payload = 27 + segments;
    if (ascii(bytes, payload, 8) === "OpusHead") {
        const channels = bytes[payload + 9] ?? 0;
        const rate = be32(bytes, payload + 12);
        return {
            container: "OGG",
            codec: "Opus",
            channels: channels || undefined,
            sampleRate: rate || 48000,
            lossless: false,
        };
    }
    // Vorbis identification header: 0x01 "vorbis"
    if (bytes[payload] === 0x01 && ascii(bytes, payload + 1, 6) === "vorbis") {
        const channels = bytes[payload + 11] ?? 0;
        const rate = bytes[payload + 12] | (bytes[payload + 13] << 8) | (bytes[payload + 14] << 16) | ((bytes[payload + 15] ?? 0) << 24);
        return {
            container: "OGG",
            codec: "Vorbis",
            channels: channels || undefined,
            sampleRate: rate || undefined,
            lossless: false,
        };
    }
    return { container: "OGG", lossless: false };
}

/** MP4/M4A：ftyp 只说明容器，码率在 moov/esds 里，头部短读不可靠 */
function parseMp4(bytes: Uint8Array): IAudioFormatInfo | null {
    if (ascii(bytes, 4, 4) !== "ftyp") {
        return null;
    }
    return { container: "M4A", codec: "AAC (container)", lossless: false };
}

/** WebM/Matroska：EBML 魔数 */
function parseWebM(bytes: Uint8Array): IAudioFormatInfo | null {
    if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
        return { container: "WebM", lossless: false };
    }
    return null;
}

/**
 * 从音频头部字节解析编码格式。解析不出来时返回 container=Unknown 的对象，
 * 不抛异常 —— 抓字节失败和格式罕见都不该让界面崩。
 */
export function parseAudioHeader(bytes: Uint8Array | null | undefined): IAudioFormatInfo {
    if (!bytes || bytes.length < 4) {
        return { container: "Unknown", lossless: false };
    }
    // 魔数明确的容器必须先于 MP3：MP3 靠扫描 sync 字节识别，
    // 在 WAV/FLAC 的数据区里可能碰巧命中 0xFFE 而误判成 MP3。
    const detectors = [parseFlac, parseWav, parseOgg, parseMp4, parseWebM, parseAdts, parseMp3];
    for (const detect of detectors) {
        const info = detect(bytes);
        if (info) {
            return info;
        }
    }
    return { container: "Unknown", lossless: false };
}

/** 码率 → 等级（无损优先，然后按 kbps 分档） */
function gradeFromBitrate(format: IAudioFormatInfo): QualityGrade {
    if (format.lossless) {
        return "lossless";
    }
    const kbps = format.bitrateKbps;
    if (!kbps) {
        return "unknown";
    }
    if (kbps >= 300) {
        return "high";
    }
    if (kbps >= 160) {
        return "medium";
    }
    return "low";
}

/** 插件的播放档位 → 兜底等级（仅在没有真实码率时使用） */
function gradeFromPluginQuality(quality?: string): QualityGrade {
    switch (quality) {
        case "super":
            return "high";
        case "high":
            return "medium";
        case "standard":
            return "medium";
        case "low":
            return "low";
        default:
            return "unknown";
    }
}

/**
 * 综合判级：真实码率优先，插件档位兜底且降置信度。
 * 依据逐条列出，UI 可展示“为什么给这个等级”。
 */
export function assessQuality(
    format: IAudioFormatInfo,
    pluginQuality?: string,
): IQualityAssessment {
    const basis: IBasis[] = [];
    let grade: QualityGrade = "unknown";
    let confidence: Confidence = "none";

    if (format.lossless) {
        grade = "lossless";
        confidence = format.sampleRate ? "high" : "medium";
        basis.push({ kind: "lossless_container", value: format.container });
    } else if (format.bitrateKbps) {
        grade = gradeFromBitrate(format);
        confidence = format.bitrateKind === "estimated" ? "medium" : "high";
        const kind: BasisKind =
            format.bitrateKind === "vbr"
                ? "vbr_bitrate"
                : format.bitrateKind === "estimated"
                    ? "estimated_bitrate"
                    : "cbr_bitrate";
        basis.push({ kind, value: format.bitrateKbps });
    } else if (format.codec) {
        confidence = "low";
        basis.push({ kind: "codec_only", value: format.codec });
        const fallback = gradeFromPluginQuality(pluginQuality);
        if (fallback !== "unknown") {
            grade = fallback;
            basis.push({ kind: "plugin_quality", value: pluginQuality });
        }
    } else if (pluginQuality) {
        grade = gradeFromPluginQuality(pluginQuality);
        confidence = "low";
        basis.push({ kind: "plugin_quality", value: pluginQuality });
    }

    if (basis.length === 0) {
        basis.push({ kind: "no_data" });
    }
    return { grade, confidence, format, basis };
}

/** 一步判定：头字节 + 插件档位 → 完整评估 */
export function evaluateAudioQuality(
    bytes: Uint8Array | null | undefined,
    pluginQuality?: string,
): IQualityAssessment {
    return assessQuality(parseAudioHeader(bytes), pluginQuality);
}

/** 等级排序值，供“同曲多版本优选”等功能比较（越大越好） */
export function gradeRank(grade: QualityGrade): number {
    switch (grade) {
        case "lossless":
            return 4;
        case "high":
            return 3;
        case "medium":
            return 2;
        case "low":
            return 1;
        default:
            return 0;
    }
}
