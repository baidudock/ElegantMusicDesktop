/**
 * MusicBrainz 请求重试执行器。
 *
 * 与 mb-retry.pure.ts 配合：pure 负责「是否重试 / 等多久」的判定，
 * 本文件负责执行重试循环。调用方把单次请求（含串行限流）作为回调传入，
 * 因此每一次重试仍然遵守 MB 官方 ≤1 req/s 的限流要求。
 */

import {
    MAX_MB_ATTEMPTS,
    retryDelayMs,
    shouldRetry,
} from "./mb-retry.pure.ts";

export interface IMbRetryErrorInfo {
    status?: number;
    retryAfterSeconds?: number;
}

/** 默认从 axios 风格错误里提取状态码与 Retry-After 秒数 */
function defaultNormalizeError(error: unknown): IMbRetryErrorInfo {
    const e = error as {
        response?: {
            status?: number;
            headers?: Record<string, unknown>;
        };
    };
    const status = e?.response?.status;
    const raw = e?.response?.headers?.["retry-after"];
    const parsed = typeof raw === "string" ? Number(raw) : undefined;
    return {
        status,
        retryAfterSeconds:
            typeof parsed === "number" && Number.isFinite(parsed)
                ? parsed
                : undefined,
    };
}

const defaultSleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface IWithMbRetryOptions {
    /** 把未知错误转成重试判定所需信息 */
    normalizeError?: (error: unknown) => IMbRetryErrorInfo;
    /** 注入等待函数（测试可用）；默认 setTimeout */
    sleep?: (ms: number) => Promise<void>;
}

/**
 * 带重试地执行一次请求。
 * 成功直接返回；可重试错误退避后再试；不可重试或次数用尽则抛出最后一个错误。
 */
export async function withMbRetry<T>(
    request: () => Promise<T>,
    options: IWithMbRetryOptions = {},
): Promise<T> {
    const normalize = options.normalizeError ?? defaultNormalizeError;
    const sleep = options.sleep ?? defaultSleep;

    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_MB_ATTEMPTS; attempt++) {
        try {
            return await request();
        } catch (error) {
            lastError = error;
            if (attempt >= MAX_MB_ATTEMPTS) {
                break;
            }
            const { status, retryAfterSeconds } = normalize(error);
            if (!shouldRetry(status)) {
                break;
            }
            await sleep(retryDelayMs(attempt, retryAfterSeconds));
        }
    }
    // lastError 必然已赋值（至少执行一次 request）
    throw lastError;
}
