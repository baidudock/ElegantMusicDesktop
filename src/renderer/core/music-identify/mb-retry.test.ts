import assert from "node:assert";
import { describe, it } from "node:test";

import { withMbRetry } from "./mb-retry.ts";

describe("MusicBrainz 重试执行器", () => {
    it("首次成功则不重试", async () => {
        let calls = 0;
        const result = await withMbRetry(
            async () => {
                calls++;
                return "ok";
            },
            { sleep: async () => undefined },
        );
        assert.equal(result, "ok");
        assert.equal(calls, 1);
    });

    it("503 后重试成功，并按 Retry-After 等待", async () => {
        let calls = 0;
        const waits: number[] = [];
        const result = await withMbRetry(
            async () => {
                calls++;
                if (calls < 3) {
                    throw { response: { status: 503, headers: { "retry-after": "1" } } };
                }
                return "recovered";
            },
            {
                sleep: async (ms) => {
                    waits.push(ms);
                },
            },
        );
        assert.equal(result, "recovered");
        assert.equal(calls, 3);
        assert.deepEqual(waits, [1000, 1000]);
    });

    it("404 不重试，直接抛出", async () => {
        let calls = 0;
        await assert.rejects(
            () =>
                withMbRetry(
                    async () => {
                        calls++;
                        throw { response: { status: 404 } };
                    },
                    { sleep: async () => undefined },
                ),
        );
        assert.equal(calls, 1);
    });

    it("重试耗尽后抛出最后一个错误", async () => {
        let calls = 0;
        await assert.rejects(
            () =>
                withMbRetry(
                    async () => {
                        calls++;
                        throw { response: { status: 503 } };
                    },
                    { sleep: async () => undefined },
                ),
        );
        assert.equal(calls, 3);
    });

    it("自定义错误归一化生效", async () => {
        let calls = 0;
        const result = await withMbRetry(
            async () => {
                calls++;
                if (calls === 1) {
                    throw new Error("network");
                }
                return "ok";
            },
            {
                normalizeError: () => ({ status: 429, retryAfterSeconds: 2 }),
                sleep: async () => undefined,
            },
        );
        assert.equal(result, "ok");
        assert.equal(calls, 2);
    });
});
