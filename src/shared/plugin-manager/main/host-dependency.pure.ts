/**
 * 插件对宿主对象的依赖探测（纯逻辑，零依赖）。
 *
 * 背景（D 阶段 M0 第 4 项验收）：
 *   「增加『无宿主对象』契约测试：在纯 Node 环境加载插件，
 *   断言不依赖 `process.mainModule` / `electron`。」
 *
 * 为什么用**静态探测**而不是真的在纯 Node 里加载：
 *   插件代码在主进程经 `Function()` 求值，语法上可以引用任意全局。
 *   要在纯 Node 里加载它，就得先提供一套假的 `process` / `electron` ——
 *   而**一旦提供了假对象，插件就一定能拿到它们**，测试也就失去了意义：
 *   「不依赖」这个命题无法通过「提供它」来证伪。
 *
 *   所以判据反过来：**在提供任何宿主对象之前，先看代码里有没有伸手要**。
 *   这与 `escape-audit.pure.ts` 是同一套方法论（静态特征 + 保守判定），
 *   但关注点不同：
 *     - escape-audit 判「有没有逃逸路径」（有 = 风险）；
 *     - 本模块判「有没有依赖宿主对象」（有 = 迁移到隔离进程时会断）。
 *
 * 用途：
 *   1. M0 的契约测试 —— 判定哪些插件**已经可以**迁出主进程（M1 的前提）；
 *   2. M1 迁移时逐个插件核对，避免「迁过去才发现少了个 API」；
 *   3. 后续给插件作者一个明确的「哪些写法在收口后不可用」清单。
 *
 * 判定保守原则：**宁可漏报也不误伤** —— 命中只说明「值得人工确认」，
 * 不等于「一定会在隔离进程里坏掉」。
 */

import { stripJsComments } from "./escape-audit.pure.ts";

/** 宿主对象类别 */
export type HostDependencyKind =
    | "process"
    | "process.mainModule"
    | "electron"
    | "require-fs"
    | "require-child-process"
    | "globalThis"
    | "dynamic-import";

/** 一条依赖记录 */
export interface IHostDependency {
    kind: HostDependencyKind;
    /** 人类可读说明 */
    label: string;
    /** 命中次数 */
    count: number;
}

/** 探测结果 */
export interface IHostDependencyReport {
    /** 是否完全不依赖宿主对象（可直接迁出主进程） */
    isolatedReady: boolean;
    /** 依赖清单（按类别去重计数） */
    dependencies: IHostDependency[];
    /** 类别集合（便于断言） */
    kinds: HostDependencyKind[];
}

interface IDependencyRule {
    kind: HostDependencyKind;
    label: string;
    pattern: RegExp;
}

/**
 * 依赖规则表。
 *
 * 与 escape-audit 的区别：这里只统计「伸手向宿主要东西」的行为，
 * 不判风险等级 —— 依赖本身不是错，**依赖却没走正式 API** 才是问题。
 */
const DEPENDENCY_RULES: ReadonlyArray<IDependencyRule> = [
    {
        kind: "process.mainModule",
        label: "访问 process.mainModule（宿主模块加载器）",
        pattern: /[A-Za-z_$]*[Pp]rocess\s*\.\s*mainModule\b/g,
    },
    {
        kind: "require-fs",
        label: "require 文件系统模块",
        pattern: /\brequire\s*\(\s*['"](?:node:)?fs(?:\/[^'"]*)?['"]\s*\)/g,
    },
    {
        kind: "require-child-process",
        label: "require 子进程模块",
        pattern: /\brequire\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g,
    },
    {
        kind: "electron",
        label: "引用 electron 模块",
        pattern: /\brequire\s*\(\s*['"]electron['"]\s*\)|\bfrom\s+['"]electron['"]/g,
    },
    {
        kind: "dynamic-import",
        label: "动态 ESM import（可绕过 require 白名单）",
        pattern: /\bimport\s*\(/g,
    },
    {
        kind: "globalThis",
        label: "探测真实全局对象",
        pattern: /\bglobalThis\b|\bglobal\s*\./g,
    },
    {
        kind: "process",
        label: "引用 process 对象",
        pattern: /\bprocess\s*\.\s*(?:env|platform|version|argv|cwd|execPath)\b/g,
    },
];

/**
 * 探测一段插件源码对宿主对象的依赖。
 *
 * @param code 插件源码
 * @param options.allowedProcessAccess 插件是否已被正式授予「读 process 环境信息」
 *        （正式 API 提供 `env.os` / `env.appVersion` 等，插件不必碰真 process）
 */
export function detectHostDependencies(
    code: string,
    options: { allowedProcessAccess?: boolean } = {},
): IHostDependencyReport {
    const src = stripJsComments(String(code ?? ""));
    const dependencies: IHostDependency[] = [];
    for (const rule of DEPENDENCY_RULES) {
        const matches = src.match(rule.pattern);
        if (matches && matches.length) {
            dependencies.push({
                kind: rule.kind,
                label: rule.label,
                count: matches.length,
            });
        }
    }
    // 已被正式授予 process 访问时，process 的常规字段读取不算依赖
    const filtered = options.allowedProcessAccess
        ? dependencies.filter((d) => d.kind !== "process")
        : dependencies;
    const kinds = filtered.map((d) => d.kind);
    return {
        isolatedReady: filtered.length === 0,
        dependencies: filtered,
        kinds,
    };
}

/**
 * 判断插件是否只依赖「可通过正式 API 提供」的能力。
 *
 * 用途：给 M1 的迁移顺序排序 ——
 * `isolatedReady` 的插件可以先迁，`process.mainModule` / `electron` 依赖的必须先改造。
 */
export function classifyMigrationReadiness(report: IHostDependencyReport): {
    ready: boolean;
    /** 阻塞项（必须先改造） */
    blockers: HostDependencyKind[];
    /** 可延后项（有依赖但可先用替代 API 顶住） */
    deferrable: HostDependencyKind[];
} {
    const hardBlockers: HostDependencyKind[] = [
        "process.mainModule",
        "electron",
        "require-fs",
        "require-child-process",
        "dynamic-import",
    ];
    const blockers = hardBlockers.filter((k) => report.kinds.includes(k));
    const deferrable = report.kinds.filter((k) => !hardBlockers.includes(k));
    return {
        ready: blockers.length === 0,
        blockers,
        deferrable,
    };
}
