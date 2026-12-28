import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    classifyMigrationReadiness,
    detectHostDependencies,
} from "./host-dependency.pure.ts";

describe("detectHostDependencies", () => {
    it("不依赖宿主对象的插件：isolatedReady 为 true", () => {
        const report = detectHostDependencies(`
            module.exports = {
                platform: "demo",
                async search(query) {
                    return { isEnd: true, data: [] };
                },
            };
        `);
        assert.equal(report.isolatedReady, true);
        assert.deepEqual(report.kinds, []);
    });

    it("探测 process.mainModule 依赖", () => {
        const report = detectHostDependencies(
            "const real = process.mainModule.require(\"fs\");",
        );
        assert.equal(report.isolatedReady, false);
        assert.ok(report.kinds.includes("process.mainModule"));
    });

    it("探测 require('fs') 依赖", () => {
        const report = detectHostDependencies("const fs = require(\"fs\");");
        assert.ok(report.kinds.includes("require-fs"));
    });

    it("探测 require('node:fs') 依赖", () => {
        const report = detectHostDependencies("const fs = require('node:fs');");
        assert.ok(report.kinds.includes("require-fs"));
    });

    it("探测 electron 依赖", () => {
        const report = detectHostDependencies(
            "const { ipcMain } = require(\"electron\");",
        );
        assert.ok(report.kinds.includes("electron"));
    });

    it("探测动态 import 依赖", () => {
        const report = detectHostDependencies("await import(\"electron\");");
        assert.ok(report.kinds.includes("dynamic-import"));
    });

    it("探测 globalThis 探测", () => {
        const report = detectHostDependencies(
            "const g = globalThis.__musicfreeGetClientProxyHeaders;",
        );
        assert.ok(report.kinds.includes("globalThis"));
    });

    it("探测 process 常规字段读取", () => {
        const report = detectHostDependencies("const p = process.platform;");
        assert.ok(report.kinds.includes("process"));
    });

    it("已被正式授予 process 访问时，process 字段读取不算依赖", () => {
        const report = detectHostDependencies("const p = process.platform;", {
            allowedProcessAccess: true,
        });
        assert.equal(report.isolatedReady, true);
        assert.deepEqual(report.kinds, []);
    });

    it("注释里的宿主引用不计入（先剥注释再匹配）", () => {
        const report = detectHostDependencies(`
            // const fs = require("fs");
            /* const e = require("electron"); */
            module.exports = { platform: "demo" };
        `);
        assert.equal(report.isolatedReady, true);
    });

    it("字符串字面量里的 URL 不误伤", () => {
        const report = detectHostDependencies(
            "const u = \"https://example.com/a/*b*/c\";",
        );
        assert.equal(report.isolatedReady, true);
    });

    it("统计命中次数", () => {
        const report = detectHostDependencies(`
            const a = process.mainModule.require("fs");
            const b = process.mainModule.require("path");
        `);
        const item = report.dependencies.find(
            (d) => d.kind === "process.mainModule",
        );
        assert.ok(item);
        assert.equal(item.count, 2);
    });

    it("空输入返回无依赖", () => {
        const report = detectHostDependencies("");
        assert.equal(report.isolatedReady, true);
        assert.deepEqual(report.dependencies, []);
    });
});

describe("classifyMigrationReadiness", () => {
    it("无依赖 → 可直接迁移", () => {
        const r = classifyMigrationReadiness(
            detectHostDependencies("module.exports = { platform: \"x\" };"),
        );
        assert.equal(r.ready, true);
        assert.deepEqual(r.blockers, []);
    });

    it("process.mainModule 是硬阻塞", () => {
        const r = classifyMigrationReadiness(
            detectHostDependencies("process.mainModule.require(\"fs\");"),
        );
        assert.equal(r.ready, false);
        assert.ok(r.blockers.includes("process.mainModule"));
    });

    it("electron 是硬阻塞", () => {
        const r = classifyMigrationReadiness(
            detectHostDependencies("require(\"electron\");"),
        );
        assert.equal(r.ready, false);
        assert.ok(r.blockers.includes("electron"));
    });

    it("globalThis 属于可延后项", () => {
        const r = classifyMigrationReadiness(
            detectHostDependencies("globalThis.x = 1;"),
        );
        assert.equal(r.ready, true);
        assert.ok(r.deferrable.includes("globalThis"));
    });

    it("同时含硬阻塞与可延后项时分别归类", () => {
        const r = classifyMigrationReadiness(
            detectHostDependencies(
                "const e = require(\"electron\"); const g = globalThis.x;",
            ),
        );
        assert.equal(r.ready, false);
        assert.ok(r.blockers.includes("electron"));
        assert.ok(r.deferrable.includes("globalThis"));
    });
});
