/**
 * MusicBrainz 重试决策（零依赖纯逻辑）。
 *
 * MB 服务偶发 503（实测 6 次里 2 次），且响应带 `Retry-After: 1`，
 * 说明这类失败是暂时性的——自动重试即可恢复，无需用户手动刷新多次。
 *
 * 本模块只做「是否重试 / 等多久」的判定，不含任何网络或定时器逻辑，
 * 便于 node:test 离线覆盖边界。调用方（两处 mbGet）在串行限流链内重试，
 * 保证仍满足 MB 官方 ≤1 req/s 的要求。
 */

/** 最多尝试次数（含首次请求）；即最多重试 MAX_MB_ATTEMPTS - 1 次 */
export const MAX_MB_ATTEMPTS = 3;

/** 指数退避基数（毫秒）：第 n 次重试等待 base * 2^(n-1) */
export const MB_RETRY_BASE_MS = 1000;

/** 退避上限（毫秒），防止无限增长 */
export const MB_RETRY_MAX_MS = 8000;

/** Retry-After 可接受上限（秒），超过则忽略，避免服务端异常值导致长时间卡死 */
export const MB_MAX_RETRY_AFTER_S = 30;

/**
 * 是否应该重试。
 * - status 缺失（网络错误 / 超时）：重试，网络抖动多为暂时性
 * - 408 请求超时、429 限流、5xx 服务端错误：重试
 * - 其它（4xx 语义错误如 404）：不重试，重试也不会改变结果
 */
export function shouldRetry(status?: number): boolean {
    if (status === undefined) {
        return true;
    }
    return status === 408 || status === 429 || (status >= 500 && status < 600);
}

/**
 * 计算第 attempt 次重试的等待毫秒数（attempt 从 1 开始）。
 * - 服务端给了合法 Retry-After（秒）则优先采用（MB 503 常返回 1）
 * - 否则用指数退避，并夹在 [base, max] 区间
 */
export function retryDelayMs(
    attempt: number,
    retryAfterSeconds?: number,
): number {
    const n = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 1;

    if (
        retryAfterSeconds !== undefined &&
        Number.isFinite(retryAfterSeconds) &&
        retryAfterSeconds >= 0 &&
        retryAfterSeconds <= MB_MAX_RETRY_AFTER_S
    ) {
        return retryAfterSeconds * 1000;
    }

    const backoff = MB_RETRY_BASE_MS * Math.pow(2, n - 1);
    return Math.min(Math.max(backoff, MB_RETRY_BASE_MS), MB_RETRY_MAX_MS);
}
