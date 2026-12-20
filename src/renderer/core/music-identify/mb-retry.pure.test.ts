import assert from "node:assert";
import { describe, it } from "node:test";

import {
    MAX_MB_ATTEMPTS,
    MB_RETRY_BASE_MS,
    MB_RETRY_MAX_MS,
    MB_MAX_RETRY_AFTER_S,
    shouldRetry,
    retryDelayMs,
} from "./mb-retry.pure.ts";

describe("MusicBrainz 重试决策", () => {
    it("导出上限常量有合理取值", () => {
        assert.equal(MAX_MB_ATTEMPTS, 3);
        assert.equal(MB_RETRY_BASE_MS, 1000);
        assert.equal(MB_RETRY_MAX_MS, 8000);
        assert.equal(MB_MAX_RETRY_AFTER_S, 30);
    });

    it("可重试：网络错误与限流/服务端错误", () => {
        assert.equal(shouldRetry(undefined), true);
        assert.equal(shouldRetry(408), true);
        assert.equal(shouldRetry(429), true);
        assert.equal(shouldRetry(500), true);
        assert.equal(shouldRetry(502), true);
        assert.equal(shouldRetry(503), true);
        assert.equal(shouldRetry(504), true);
    });

    it("不可重试：语义错误的 4xx 与成功", () => {
        assert.equal(shouldRetry(200), false);
        assert.equal(shouldRetry(400), false);
        assert.equal(shouldRetry(401), false);
        assert.equal(shouldRetry(404), false);
        assert.equal(shouldRetry(600), false);
    });

    it("指数退避：1s / 2s / 4s，且不超上限", () => {
        assert.equal(retryDelayMs(1), 1000);
        assert.equal(retryDelayMs(2), 2000);
        assert.equal(retryDelayMs(3), 4000);
        assert.equal(retryDelayMs(20), MB_RETRY_MAX_MS);
    });

    it("尊重 Retry-After（MB 503 常返回 1 秒）", () => {
        assert.equal(retryDelayMs(1, 1), 1000);
        assert.equal(retryDelayMs(1, 3), 3000);
    });

    it("忽略非法 Retry-After，回退到指数退避", () => {
        assert.equal(retryDelayMs(1, -1), 1000);
        assert.equal(retryDelayMs(1, 31), 1000);
        assert.equal(retryDelayMs(2, Infinity), 2000);
        assert.equal(retryDelayMs(2, NaN), 2000);
    });

    it("非法 attempt 归 1", () => {
        assert.equal(retryDelayMs(0), 1000);
        assert.equal(retryDelayMs(-3), 1000);
        assert.equal(retryDelayMs(NaN), 1000);
    });
});
