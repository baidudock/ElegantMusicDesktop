import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    assessQuality,
    evaluateAudioQuality,
    gradeRank,
    parseAudioHeader,
    type IAudioFormatInfo,
} from "./pure.ts";

/** 把 ASCII 写进字节数组 */
function str(bytes: Uint8Array, offset: number, text: string) {
    for (let i = 0; i < text.length; i++) {
        bytes[offset + i] = text.charCodeAt(i);
    }
}

/** 小端写 32 位（RIFF/WAV 用小端） */
function le32(bytes: Uint8Array, offset: number, value: number) {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
}

/** 构造一个 MP3 帧头（MPEG1 Layer3，指定码率索引与采样率索引） */
function mp3Frame(bitrateIndex: number, rateIndex: number, channels = 2): Uint8Array {
    const b = new Uint8Array(4);
    b[0] = 0xff;
    // version=11(MPEG1) layer=01(LayerIII) protection=1
    b[1] = 0xfb;
    b[2] = (bitrateIndex << 4) | (rateIndex << 2);
    b[3] = (channels === 1 ? 0xc0 : 0) | 0x00;
    return b;
}

describe("parseAudioHeader", () => {
    it("空输入落到 Unknown，不抛异常", () => {
        assert.equal(parseAudioHeader(null).container, "Unknown");
        assert.equal(parseAudioHeader(new Uint8Array(2)).container, "Unknown");
        assert.equal(parseAudioHeader(new Uint8Array(64)).container, "Unknown");
    });

    it("解析 CBR MP3：MPEG1 Layer3 320kbps 44.1kHz 立体声", () => {
        // 320kbps 索引 14，44100 索引 0
        const bytes = new Uint8Array(1024);
        bytes.set(mp3Frame(14, 0, 2), 0);
        const info = parseAudioHeader(bytes);
        assert.equal(info.container, "MP3");
        assert.equal(info.codec, "MPEG Layer III");
        assert.equal(info.sampleRate, 44100);
        assert.equal(info.bitrateKbps, 320);
        assert.equal(info.bitrateKind, "cbr");
        assert.equal(info.channels, 2);
        assert.equal(info.lossless, false);
    });

    it("跳过 ID3v2 标签后解析 MP3", () => {
        const bytes = new Uint8Array(2048);
        str(bytes, 0, "ID3");
        // synchsafe 每字节只用低 7 位：size=100 → 0x00 0x00 0x00 0x64
        bytes[6] = 0;
        bytes[7] = 0;
        bytes[8] = 0;
        bytes[9] = 0x64;
        bytes.set(mp3Frame(9, 0, 2), 110); // 10 + 100
        const info = parseAudioHeader(bytes);
        assert.equal(info.container, "MP3");
        assert.equal(info.bitrateKbps, 128);
    });

    it("解析 FLAC：采样率/声道/位深", () => {
        const bytes = new Uint8Array(64);
        str(bytes, 0, "fLaC");
        bytes[4] = 0x00; // STREAMINFO, not last
        bytes[5] = 0;
        bytes[6] = 0;
        bytes[7] = 34;
        const base = 8;
        const packed = base + 10;
        // 44100 = 0xAC44 → 20 bits；立体声 → channels-1=1；16bit → bits-1=15
        const sampleRate = 44100;
        const channelsMinus1 = 1;
        const bpsMinus1 = 15;
        // 8 字节打包字段：sampleRate(20) | channels-1(3) | bps-1(5) | totalSamples(36)
        // 用 BigInt 拼好再按大端逐字节写，避开 32 位位运算溢出
        const big =
            BigInt(sampleRate) * 2n ** 44n +
            BigInt(channelsMinus1) * 2n ** 41n +
            BigInt(bpsMinus1) * 2n ** 36n;
        for (let i = 0; i < 8; i++) {
            bytes[packed + i] = Number((big >> BigInt(8 * (7 - i))) & 0xffn);
        }
        const info = parseAudioHeader(bytes);
        assert.equal(info.container, "FLAC");
        assert.equal(info.codec, "FLAC");
        assert.equal(info.sampleRate, 44100);
        assert.equal(info.channels, 2);
        assert.equal(info.bitsPerSample, 16);
        assert.equal(info.lossless, true);
    });

    it("FLAC 头只有魔数时仍识别为无损（低置信度）", () => {
        const bytes = new Uint8Array(16);
        str(bytes, 0, "fLaC");
        const info = parseAudioHeader(bytes);
        assert.equal(info.container, "FLAC");
        assert.equal(info.lossless, true);
        assert.equal(info.sampleRate, undefined);
    });

    it("解析 WAV PCM：44.1kHz / 16bit / 立体声 / 1411kbps", () => {
        const bytes = new Uint8Array(128);
        str(bytes, 0, "RIFF");
        le32(bytes, 4, 100);
        str(bytes, 8, "WAVE");
        str(bytes, 12, "fmt ");
        le32(bytes, 16, 16);
        bytes[20] = 1; // PCM (le16)
        bytes[22] = 2; // channels (le16)
        le32(bytes, 24, 44100);
        le32(bytes, 28, 176400); // byte rate = 44100*2*2
        bytes[34] = 16; // bits (le16)
        const info = parseAudioHeader(bytes);
        assert.equal(info.container, "WAV");
        assert.equal(info.codec, "PCM");
        assert.equal(info.sampleRate, 44100);
        assert.equal(info.bitsPerSample, 16);
        assert.equal(info.bitrateKbps, 1411);
        assert.equal(info.lossless, true);
    });

    it("解析 AAC ADTS：AAC-LC 48kHz 立体声（无码率）", () => {
        const bytes = new Uint8Array(64);
        bytes[0] = 0xff;
        bytes[1] = 0xf1; // sync + layer 00
        bytes[2] = 0x4c; // profile=01(LC) rateIndex=0011(48000)
        bytes[3] = 0x80; // channel config 高位
        const info = parseAudioHeader(bytes);
        assert.equal(info.container, "AAC");
        assert.equal(info.codec, "AAC-LC");
        assert.equal(info.sampleRate, 48000);
        assert.equal(info.bitrateKbps, undefined);
        assert.equal(info.lossless, false);
    });

    it("解析 Opus OGG 与 Vorbis OGG", () => {
        const opus = new Uint8Array(64);
        str(opus, 0, "OggS");
        opus[26] = 1; // 1 个 segment
        // payload 起点 = 27(头) + 1(segment table) = 28
        str(opus, 28, "OpusHead");
        opus[28 + 9] = 2; // channels
        const opusInfo = parseAudioHeader(opus);
        assert.equal(opusInfo.codec, "Opus");
        assert.equal(opusInfo.channels, 2);

        const vorbis = new Uint8Array(64);
        str(vorbis, 0, "OggS");
        vorbis[26] = 1;
        vorbis[28] = 0x01;
        str(vorbis, 29, "vorbis");
        const vorbisInfo = parseAudioHeader(vorbis);
        assert.equal(vorbisInfo.codec, "Vorbis");
    });

    it("识别 M4A / WebM 容器", () => {
        const m4a = new Uint8Array(64);
        str(m4a, 4, "ftyp");
        assert.equal(parseAudioHeader(m4a).container, "M4A");

        const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
        assert.equal(parseAudioHeader(webm).container, "WebM");
    });
});

describe("assessQuality", () => {
    it("无损格式 → lossless / high 置信度", () => {
        const info: IAudioFormatInfo = {
            container: "FLAC",
            codec: "FLAC",
            sampleRate: 44100,
            lossless: true,
        };
        const result = assessQuality(info);
        assert.equal(result.grade, "lossless");
        assert.equal(result.confidence, "high");
        assert.equal(result.basis[0].kind, "lossless_container");
    });

    it("码率分档：300+ high，160+ medium，其余 low", () => {
        const mk = (kbps: number): IAudioFormatInfo => ({
            container: "MP3",
            bitrateKbps: kbps,
            bitrateKind: "cbr",
            lossless: false,
        });
        assert.equal(assessQuality(mk(320)).grade, "high");
        assert.equal(assessQuality(mk(192)).grade, "medium");
        assert.equal(assessQuality(mk(128)).grade, "low");
        assert.equal(assessQuality(mk(96)).grade, "low");
    });

    it("VBR / 估算码率降为 medium 置信度", () => {
        const vbr: IAudioFormatInfo = {
            container: "MP3",
            bitrateKbps: 256,
            bitrateKind: "vbr",
            lossless: false,
        };
        assert.equal(assessQuality(vbr).confidence, "high");
        assert.equal(assessQuality(vbr).basis[0].kind, "vbr_bitrate");

        const estimated: IAudioFormatInfo = { ...vbr, bitrateKind: "estimated" };
        assert.equal(assessQuality(estimated).confidence, "medium");
        assert.equal(assessQuality(estimated).basis[0].kind, "estimated_bitrate");
    });

    it("读不到码率时用插件档位兜底但降置信度", () => {
        const info: IAudioFormatInfo = {
            container: "AAC",
            codec: "AAC-LC",
            lossless: false,
        };
        const result = assessQuality(info, "super");
        assert.equal(result.grade, "high");
        assert.equal(result.confidence, "low");
        assert.ok(result.basis.some((b) => b.kind === "plugin_quality"));
    });

    it("完全无数据 → unknown / no_data", () => {
        const result = assessQuality({ container: "Unknown", lossless: false });
        assert.equal(result.grade, "unknown");
        assert.equal(result.confidence, "none");
        assert.equal(result.basis[0].kind, "no_data");
    });

    it("分级排序值递增", () => {
        assert.ok(gradeRank("lossless") > gradeRank("high"));
        assert.ok(gradeRank("high") > gradeRank("medium"));
        assert.ok(gradeRank("medium") > gradeRank("low"));
        assert.ok(gradeRank("low") > gradeRank("unknown"));
    });
});

describe("evaluateAudioQuality", () => {
    it("一步判定：真实码率优先于插件档位", () => {
        const bytes = new Uint8Array(64);
        bytes.set(mp3Frame(9, 0, 2), 0); // 128kbps → low
        const result = evaluateAudioQuality(bytes, "super");
        assert.equal(result.grade, "low");
        assert.equal(result.confidence, "high");
        assert.ok(!result.basis.some((b) => b.kind === "plugin_quality"));
    });
});
