import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    ACOUSTID_LOOKUP_URL,
    AcoustIdError,
    lookupAcoustId,
    parseFpcalcOutput,
    type IAcoustIdDeps,
} from "./acoustid.ts";

function makeDeps(
    postResult: unknown,
): IAcoustIdDeps & { calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    return {
        calls,
        async fingerprint() {
            return { fingerprint: "AQADfp", duration: 261.4 };
        },
        async post(url, form, headers) {
            calls.push({ url, form, headers });
            return postResult;
        },
    };
}

describe("lookupAcoustId：请求参数与解析", () => {
    it("携带 Acoustid-App-Key 头、meta=recordings+releasegroups+isrcs、duration 取整", async () => {
        const deps = makeDeps({ status: "ok", results: [] });
        await lookupAcoustId(deps, "/music/a.flac", "CLIENT_KEY");
        const call = deps.calls[0] as {
            url: string;
            form: Record<string, string>;
            headers: Record<string, string>;
        };
        assert.equal(call.url, ACOUSTID_LOOKUP_URL);
        assert.equal(call.headers["Acoustid-App-Key"], "CLIENT_KEY");
        assert.equal(call.form.meta, "recordings+releasegroups+isrcs");
        assert.equal(call.form.duration, "261");
        assert.equal(call.form.fingerprint, "AQADfp");
    });

    it("命中时返回 recording/artist/发行组 MBID", async () => {
        const deps = makeDeps({
            status: "ok",
            results: [
                {
                    score: 0.95,
                    recordings: [
                        {
                            id: "rec-1",
                            title: "晴天",
                            artists: [{ id: "art-1", name: "周杰伦" }],
                            releasegroups: [{ id: "rg-1", title: "叶惠美" }],
                        },
                    ],
                },
            ],
        });
        const match = await lookupAcoustId(deps, "/music/a.flac", "KEY");
        assert.deepEqual(match, {
            recordingMbid: "rec-1",
            artistMbid: "art-1",
            releaseGroupMbid: "rg-1",
            title: "晴天",
            artist: "周杰伦",
            score: 0.95,
        });
    });

    it("无命中（results 空）返回 null，不抛错", async () => {
        const deps = makeDeps({ status: "ok", results: [] });
        assert.equal(await lookupAcoustId(deps, "/music/a.flac", "KEY"), null);
    });

    it("clientKey 为空抛 AcoustIdError，且不发请求", async () => {
        const deps = makeDeps({ status: "ok", results: [] });
        await assert.rejects(
            () => lookupAcoustId(deps, "/music/a.flac", " "),
            AcoustIdError,
        );
        assert.equal(deps.calls.length, 0);
    });

    it("服务端返回 error 时抛 AcoustIdError", async () => {
        const deps = makeDeps({
            status: "error",
            error: { message: "invalid client key" },
        });
        await assert.rejects(
            () => lookupAcoustId(deps, "/music/a.flac", "KEY"),
            /invalid client key/,
        );
    });

    it("无法生成指纹时抛 AcoustIdError", async () => {
        const deps: IAcoustIdDeps = {
            async fingerprint() {
                return { fingerprint: "", duration: 0 };
            },
            async post() {
                return { status: "ok", results: [] };
            },
        };
        await assert.rejects(
            () => lookupAcoustId(deps, "/music/a.flac", "KEY"),
            AcoustIdError,
        );
    });
});

describe("parseFpcalcOutput", () => {
    it("解析 fpcalc -json 输出", () => {
        const out = parseFpcalcOutput(
            "{\"duration\": 261.0, \"fingerprint\": \"AQADZLx...\"}",
        );
        assert.deepEqual(out, { fingerprint: "AQADZLx...", duration: 261 });
    });

    it("非法或空输出返回 null", () => {
        assert.equal(parseFpcalcOutput(""), null);
        assert.equal(parseFpcalcOutput("not json"), null);
        assert.equal(parseFpcalcOutput("{\"fingerprint\":\"\",\"duration\":0}"), null);
    });
});
