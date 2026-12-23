/**
 * 插件执行边界风险审计（纯逻辑，零依赖）。
 *
 * 背景（docs/review-2026-12-16.md §1.1）：
 *   插件代码通过 `Function(...)` 在主进程求值。`Function` 包裹的是普通函数作用域，
 *   不是真沙箱 —— 插件可以通过 `new Function(...)`、`process.mainModule`、
 *   动态 `import(...)`、`globalThis` 等反射路径逃逸到真实主进程全局作用域。
 *
 *   2026-12-23 实测：用户实际安装的 PlaylistOut 官方插件就在用
 *   `new Function('return typeof process !== "undefined" ? process : null')()`
 *   获取真实 `process.mainModule.require('fs')` 以读取本地歌单 JSON。
 *   即逃逸**不是理论风险，而是现网已发生的事实**。
 *
 * 本模块的定位（重要）：
 *   **只做审计与告知，不做阻断**。直接拦截这些特征会让 PlaylistOut 等
 *   依赖逃逸实现合理功能的插件立即失效；真正的边界收口需要进程隔离 +
 *   受控能力通道（见 §1.1 D 阶段）。在这之前，至少要让「装进来的插件
 *   是否具备逃逸能力」可见、可追溯、可核对。
 *
 * 约定：
 *   - 零依赖，可被 node:test 直接加载；
 *   - 先剥离注释再匹配，避免插件文档里描述逃逸手法的注释造成误报；
 *   - 规则保守、精确，宁可漏报也不误伤正常插件。
 */

export type EscapeRiskLevel = "clean" | "warning" | "critical";

export interface IEscapeFinding {
    /** 规则标识（用于日志与验收脚本精确断言） */
    rule: string;
    /** 风险等级 */
    level: "warning" | "critical";
    /** 人类可读说明（中文，用于日志） */
    label: string;
    /** 命中次数 */
    count: number;
}

export interface IEscapeAuditResult {
    level: EscapeRiskLevel;
    findings: IEscapeFinding[];
}

interface IRule {
    rule: string;
    level: "warning" | "critical";
    label: string;
    pattern: RegExp;
}

/**
 * 逃逸特征规则表。
 *
 * critical = 足以拿到真实主进程全局/模块加载器的路径；
 * warning  = 试图触达受限能力（require 白名单会返回 null，但意图明确）。
 */
const ESCAPE_RULES: ReadonlyArray<IRule> = [
    {
        rule: "function-constructor",
        level: "critical",
        label: "动态代码构造（Function 构造器逃逸路径）",
        pattern: /\b(?:new\s+)?Function\s*\(/g,
    },
    {
        rule: "direct-eval",
        level: "critical",
        label: "直接 eval 求值",
        pattern: /\beval\s*\(/g,
    },
    {
        rule: "dynamic-import",
        level: "critical",
        label: "动态 ESM import（绕过 require 白名单）",
        pattern: /\bimport\s*\(/g,
    },
    {
        rule: "process-main-module",
        level: "critical",
        label: "访问 process.mainModule（宿主模块加载器）",
        // 逃逸代码常把真实 process 存到 realProcess / realProc 等变量，
        // 因此匹配「以 process 结尾的标识符」，而非字面 process。
        pattern: /[A-Za-z_$]*[Pp]rocess\s*\.\s*mainModule\b/g,
    },
    {
        rule: "process-binding",
        level: "critical",
        label: "访问 process.binding / dlopen（原生绑定）",
        pattern: /[A-Za-z_$]*[Pp]rocess\s*\.\s*(?:binding|_linkedBinding|dlopen)\s*\(/g,
    },
    {
        rule: "constructor-reflect",
        level: "critical",
        label: "构造函数反射链（constructor.constructor / __proto__）",
        pattern: /\b(?:constructor\s*\.\s*constructor|__proto__)\b/g,
    },
    {
        rule: "global-probe",
        level: "critical",
        label: "探测真实全局对象（globalThis / global）",
        pattern: /\bglobalThis\b|\bglobal\s*\./g,
    },
    {
        rule: "fs-require",
        level: "warning",
        label: "尝试 require fs 文件系统模块",
        pattern: /\brequire\s*\(\s*['"](?:node:)?fs(?:['"/])/g,
    },
    {
        rule: "child-process",
        level: "warning",
        label: "引用 child_process 子进程模块",
        pattern: /\b(?:node:)?child_process\b/g,
    },
];

/**
 * 剥离 JS 单行与块注释，保留字符串字面量内容。
 *
 * 为什么不用一条正则粗暴剥离注释：
 * 插件里大量出现 `https://...` 这类 URL，直接剥双斜杠会把 URL 后半段删掉，
 * 进而影响后续规则命中（例如 URL 中的 `import(` 参数）。
 *
 * 用轻量状态机处理：normal / single / double / template / lineComment / blockComment。
 * 模板字符串里的 `${...}` 不单独展开 —— 审计只需覆盖大部分真实代码即可，
 * 且本模块不用于安全阻断，误报/漏报的后果仅是日志提示级别。
 */
export function stripJsComments(code: string): string {
    const src = String(code ?? "");
    let out = "";
    let state:
        | "normal"
        | "single"
        | "double"
        | "template"
        | "lineComment"
        | "blockComment" = "normal";

    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        const next = src[i + 1];

        if (state === "lineComment") {
            if (ch === "\n") {
                state = "normal";
                out += "\n";
            } else {
                out += " ";
            }
            continue;
        }
        if (state === "blockComment") {
            if (ch === "*" && next === "/") {
                state = "normal";
                out += "  ";
                i++;
            } else {
                out += ch === "\n" ? "\n" : " ";
            }
            continue;
        }
        if (state === "single" || state === "double" || state === "template") {
            out += ch;
            if (ch === "\\" && i + 1 < src.length) {
                out += src[++i];
                continue;
            }
            const quote = state === "single" ? "'" : state === "double" ? "\"" : "`";
            if (ch === quote) {
                state = "normal";
            }
            continue;
        }

        // normal
        if (ch === "/" && next === "/") {
            state = "lineComment";
            out += "  ";
            i++;
            continue;
        }
        if (ch === "/" && next === "*") {
            state = "blockComment";
            out += "  ";
            i++;
            continue;
        }
        if (ch === "'") {
            state = "single";
        } else if (ch === "\"") {
            state = "double";
        } else if (ch === "`") {
            state = "template";
        }
        out += ch;
    }
    return out;
}

/**
 * 在已剥离注释的代码上逐条匹配逃逸特征。
 */
export function findEscapePatterns(codeWithoutComments: string): IEscapeFinding[] {
    const src = String(codeWithoutComments ?? "");
    const findings: IEscapeFinding[] = [];
    for (const item of ESCAPE_RULES) {
        const matches = src.match(item.pattern);
        if (matches && matches.length > 0) {
            findings.push({
                rule: item.rule,
                level: item.level,
                label: item.label,
                count: matches.length,
            });
        }
    }
    return findings;
}

/**
 * 由命中项汇总总体风险等级。
 */
export function summarizeEscapeLevel(
    findings: ReadonlyArray<IEscapeFinding>,
): EscapeRiskLevel {
    if (findings.some((f) => f.level === "critical")) {
        return "critical";
    }
    if (findings.length > 0) {
        return "warning";
    }
    return "clean";
}

/**
 * 审计一段插件源码的执行边界风险（主入口）。
 */
export function auditPluginEscapeRisk(code: string): IEscapeAuditResult {
    const findings = findEscapePatterns(stripJsComments(code));
    return {
        level: summarizeEscapeLevel(findings),
        findings,
    };
}
