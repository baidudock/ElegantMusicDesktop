/**
 * AcoustID 音频指纹客户端（装配层）。
 *
 * 职责：把一个本地音频文件的 Chromaprint 指纹查成 MusicBrainz 身份。
 * 纯逻辑（解析响应、择优）在 identity.pure.ts；这里只做两件事：
 *   1. 用注入的 fpcalc 生成 fingerprint + duration；
 *   2. 用注入的 post 发起 lookup，并把响应交给纯模块解析。
 *
 * 依赖全部注入，单测可完全离线验证参数表与解析，不需要真实网络/凭据。
 * 生产环境由 index.ts 注入 axios 与真实的 fpcalc 调用。
 *
 * 合规：client key 由用户自行在 acoustid.org 注册，不内置共享凭据；
 * 密钥走 HTTP 头 Acoustid-App-Key（官方推荐，避免出现在 URL/日志里）。
 */

import {
    pickAcoustIdIdentity,
    type IAcoustIdResult,
} from "./identity.pure.ts";

/** AcoustID lookup 端点（官方文档 https://acoustid.org/webservice） */
export const ACOUSTID_LOOKUP_URL = "https://api.acoustid.org/v2/lookup";

/** 指纹生成工具返回（对应 fpcalc -json 输出） */
export interface IFingerprint {
    /** Chromaprint 指纹串 */
    fingerprint: string;
    /** 音频时长（秒） */
    duration: number;
}

/** 注入依赖 */
export interface IAcoustIdDeps {
    /** 生成音频指纹（生产环境：调用 fpcalc；单测：返回固定值） */
    fingerprint: (filePath: string) => Promise<IFingerprint>;
    /** 发 POST，返回解析后的 JSON（生产环境：axios；单测：mock） */
    post: (
        url: string,
        form: Record<string, string>,
        headers: Record<string, string>,
    ) => Promise<unknown>;
}

/** AcoustID 客户端错误（与 lastfm 的 LastFmError 风格一致） */
export class AcoustIdError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "AcoustIdError";
    }
}

/** 一次 lookup 的最终身份（透传纯模块输出） */
export interface IAcoustIdMatch {
    recordingMbid: string;
    artistMbid?: string;
    releaseGroupMbid?: string;
    title?: string;
    artist?: string;
    score: number;
}

/**
 * 发起一次 AcoustID 指纹 lookup，返回分数最高且带 recording 的结果。
 * - clientKey 为空时抛 AcoustIdError，提示未配置。
 * - 响应状态非 ok 时抛 AcoustIdError。
 * - 无命中返回 null（不是错误，交给上层按 L4 降级处理）。
 */
export async function lookupAcoustId(
    deps: IAcoustIdDeps,
    filePath: string,
    clientKey: string,
): Promise<IAcoustIdMatch | null> {
    const key = String(clientKey ?? "").trim();
    if (!key) {
        throw new AcoustIdError("未配置 AcoustID 应用 key");
    }
    const fp = await deps.fingerprint(filePath);
    if (!fp || !fp.fingerprint || !(fp.duration > 0)) {
        throw new AcoustIdError("无法生成音频指纹");
    }

    const form: Record<string, string> = {
        duration: String(Math.round(fp.duration)),
        fingerprint: fp.fingerprint,
        meta: "recordings+releasegroups+isrcs",
    };
    const headers: Record<string, string> = {
        "Acoustid-App-Key": key,
    };

    let data: unknown;
    try {
        data = await deps.post(ACOUSTID_LOOKUP_URL, form, headers);
    } catch (e: any) {
        const message = e?.message ?? "AcoustID 请求失败";
        throw new AcoustIdError(String(message));
    }

    const payload = data as {
        status?: string;
        error?: { message?: string };
        results?: IAcoustIdResult[];
    };
    if (payload?.status === "error" || payload?.error) {
        throw new AcoustIdError(
            String(payload?.error?.message ?? "AcoustID 返回错误"),
        );
    }

    const identity = pickAcoustIdIdentity(payload?.results);
    if (!identity) {
        return null;
    }
    return {
        recordingMbid: identity.recordingMbid,
        artistMbid: identity.artistMbid,
        releaseGroupMbid: identity.releaseGroupMbid,
        title: identity.title || undefined,
        artist: identity.artist || undefined,
        score: identity.score,
    };
}

/**
 * 用 fpcalc 输出解析指纹（供生产装配层使用；纯函数便于单测）。
 * fpcalc -json 的输出形如 {"duration": 261.0, "fingerprint": "AQAD..."}。
 */
export function parseFpcalcOutput(stdout: string): IFingerprint | null {
    if (!stdout) {
        return null;
    }
    try {
        const parsed = JSON.parse(stdout);
        const fingerprint = String(parsed?.fingerprint ?? "").trim();
        const duration = Number(parsed?.duration ?? 0);
        if (!fingerprint || !(duration > 0)) {
            return null;
        }
        return { fingerprint, duration };
    } catch {
        return null;
    }
}
