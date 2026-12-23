import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    auditPluginEscapeRisk,
    findEscapePatterns,
    stripJsComments,
    summarizeEscapeLevel,
} from "./escape-audit.pure.ts";

describe("stripJsComments", () => {
    it("剥离单行与块注释", () => {
        const result = stripJsComments("const a = 1; // note\n/* block */ const b = 2;");
        assert.ok(!result.includes("note"));
        assert.ok(!result.includes("block"));
        assert.ok(result.includes("const a = 1;"));
        assert.ok(result.includes("const b = 2;"));
    });

    it("保留字符串字面量里的 // 与 /*（如 URL）", () => {
        const url = "https://example.com/a/*b*/c";
        assert.equal(stripJsComments(`const u = "${url}";`), `const u = "${url}";`);
    });

    it("保留单引号、模板字符串与转义引号", () => {
        const code = "const a = 'https://x'; const b = `a//b`; const c = 'it\\'s //ok';";
        assert.equal(stripJsComments(code), code);
    });

    it("空输入与非字符串输入安全返回空串", () => {
        assert.equal(stripJsComments(""), "");
        assert.equal(stripJsComments(null as any), "");
        assert.equal(stripJsComments(undefined as any), "");
    });
});

describe("findEscapePatterns", () => {
    it("识别全部 critical 逃逸路径", () => {
        const code = [
            "new Function('return process')()",
            "eval('1+1')",
            "import('module')",
            "process.mainModule.require('fs')",
            "process.binding('fs')",
            "({}).constructor.constructor('return 1')()",
            "globalThis.process",
        ].join("\n");
        const rules = findEscapePatterns(code).map((f) => f.rule);
        assert.deepEqual(rules, [
            "function-constructor",
            "direct-eval",
            "dynamic-import",
            "process-main-module",
            "process-binding",
            "constructor-reflect",
            "global-probe",
            "fs-require",
        ]);
    });

    it("识别 warning 级受限能力意图", () => {
        const code = "require('fs'); require('child_process');";
        const rules = findEscapePatterns(code).map((f) => f.rule);
        assert.deepEqual(rules, ["fs-require", "child-process"]);
    });

    it("记录每条规则的命中次数", () => {
        const code = "new Function('a'); new Function('b');";
        const found = findEscapePatterns(code).find((f) => f.rule === "function-constructor");
        assert.equal(found?.count, 2);
    });

    it("正常插件代码不命中", () => {
        const code = `
            module.exports = {
                platform: 'demo',
                async search(query) {
                    const axios = require('axios');
                    const r = await axios.get('https://api.example.com/search?q=' + query);
                    return { data: r.data };
                }
            };
        `;
        assert.deepEqual(findEscapePatterns(code), []);
    });
});

describe("summarizeEscapeLevel", () => {
    it("空命中为 clean", () => {
        assert.equal(summarizeEscapeLevel([]), "clean");
    });

    it("仅 warning 为 warning", () => {
        assert.equal(
            summarizeEscapeLevel([{ rule: "fs-require", level: "warning", label: "x", count: 1 }]),
            "warning",
        );
    });

    it("任一 critical 即 critical", () => {
        assert.equal(
            summarizeEscapeLevel([
                { rule: "fs-require", level: "warning", label: "x", count: 1 },
                { rule: "function-constructor", level: "critical", label: "y", count: 1 },
            ]),
            "critical",
        );
    });
});

describe("auditPluginEscapeRisk", () => {
    it("★ PlaylistOut 真实逃逸代码被判 critical（非理论风险）", () => {
        const snippet = `
            const realProcess = new Function('return typeof process !== "undefined" ? process : null')();
            if (realProcess && realProcess.mainModule) {
                const m = realProcess.mainModule.require('fs');
            }
            const dynImport = new Function('specifier', 'return import(specifier)');
        `;
        const result = auditPluginEscapeRisk(snippet);
        assert.equal(result.level, "critical");
        const rules = result.findings.map((f) => f.rule);
        assert.ok(rules.includes("function-constructor"));
        assert.ok(rules.includes("process-main-module"));
        assert.ok(rules.includes("dynamic-import"));
    });

    it("注释里描述逃逸手法不误报", () => {
        const code = `
            /**
             * 插件运行在 Function(...) 沙箱中；
             * 通过 new Function 逃逸 → process.mainModule.require('fs')
             */
            module.exports = { platform: 'demo' };
        `;
        assert.equal(auditPluginEscapeRisk(code).level, "clean");
    });

    it("审计结果只告知、不修改源码（零破坏契约）", () => {
        const code = "const p = new Function('return process')();";
        const result = auditPluginEscapeRisk(code);
        assert.equal(result.level, "critical");
        assert.ok(result.findings.length > 0);
        assert.ok(result.findings.every((f) => typeof f.label === "string" && f.count > 0));
    });
});
