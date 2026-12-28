/**
 * 插件宿主能力契约与授权判定（纯逻辑，零依赖）。
 *
 * 背景（docs/architecture/plugin-isolation-d-stage.md）：
 *   插件代码当前在**主进程**经 `Function()` 求值，白名单 `_require` 只覆盖 10 个包。
 *   实测 2026-12-23：用户安装的 PlaylistOut 官方插件**已在主动逃逸**，
 *   通过 `process.mainModule.require('fs')` 拿真实文件系统，
 *   通过改写 `ipcMain._invokeHandlers` 实现自己的结果补救逻辑。
 *
 *   D 阶段 M0 的目标是**先建好正式能力通道**（不改变进程模型、零破坏）：
 *   - 插件要拿宿主能力，只能走 `host.*` 正式 API；
 *   - **授权判定全部在主进程侧**做，插件侧无法自行放行；
 *   - 判定逻辑下沉到这里，纯函数、零依赖，可用 node:test 直接加载。
 *
 * 本模块只做「判定」，不碰 fs / electron：
 *   路径越界、扩展名、大小上限、能力授权 —— 这些必须有确定性的单测，
 *   散落在 UI 或主进程 I/O 里就会重演「判定逻辑没下沉 → 误伤 / 漏判」的老问题。
 *
 * 约定：
 *   - 零依赖：不得 import `@/`、`@shared/`、electron、react、DOM 全局；
 *   - 路径语义**跨平台统一**：分隔符一律归一为 `/`，
 *     Windows 下大小写不敏感，避免同一份判定在两种系统上结论相反；
 *   - 路径比较一律**边界感知**：`/a/bc` 不是 `/a/b` 的一部分。
 */

/** 能力层级（与 D 阶段方案 §3.3 一致） */
export type CapabilityTier = 0 | 1 | 2 | 3;

/** 可授权的宿主能力标识 */
export type PluginCapability =
    | "fs.read"
    | "fs.write"
    | "dialog.showOpenDialog"
    | "resultRescue";

/** 逃逸审计等级（复用 escape-audit.pure.ts 的三档） */
export type CapabilityAuditLevel = "clean" | "warning" | "critical";

/** 能力授权判定的结果 */
export interface ICapabilityGrant {
    /** 是否授予 */
    allowed: boolean;
    /** 授予的层级（未授予时为 null） */
    tier: CapabilityTier | null;
    /** 判定理由（中文，进日志） */
    reason: string;
}

/** 能力声明（插件在清单/实例里显式声明） */
export interface ICapabilityDeclaration {
    /** 声明的能力集合 */
    capabilities?: PluginCapability[];
    /** fs 能力的根目录白名单（绝对路径） */
    allowedRoots?: string[];
    /** 单次读取上限（字节） */
    maxBytes?: number;
    /** 允许的扩展名（含点，小写） */
    extensions?: string[];
    /** 是否允许写 */
    write?: boolean;
}

/** 各能力对应的层级 */
export const CAPABILITY_TIERS: Record<PluginCapability, CapabilityTier> = {
    "fs.read": 2,
    "fs.write": 2,
    "dialog.showOpenDialog": 3,
    resultRescue: 3,
};

/** 默认读取上限：2 MB（与 D 阶段方案 §3.4 一致） */
export const DEFAULT_FS_MAX_BYTES = 2 * 1024 * 1024;

/** 默认允许的扩展名 */
export const DEFAULT_FS_EXTENSIONS: readonly string[] = [
    ".json",
    ".m3u",
    ".m3u8",
    ".txt",
];

/**
 * 把路径分隔符统一为 `/`，并去掉重复分隔符。
 *
 * 为什么要自己归一而不用 `path.normalize`：
 *   `path` 的行为随宿主平台变化（Windows 上 `\` 是分隔符、POSIX 上不是），
 *   判定逻辑必须**在任何平台上给同一结论**，否则单测在本机过了、线上不一致。
 */
export function normalizePathSeparators(input: string): string {
    const raw = String(input ?? "");
    if (!raw) {
        return "";
    }
    const unified = raw.replace(/\\/g, "/");
    // 保留 UNC 前缀 `//server/share`，其余连续分隔符压成一个
    const isUnc = unified.startsWith("//");
    const body = unified.replace(/\/{2,}/g, "/");
    return isUnc ? "/" + body : body;
}

/**
 * 判断是否「绝对路径」。
 *
 * 判定覆盖三种形态：
 *   - POSIX 绝对：`/usr/...`
 *   - Windows 盘符绝对：`C:/...`、`c:\...`
 *   - UNC：`//server/share/...`
 */
export function isAbsolutePath(input: string): boolean {
    const p = normalizePathSeparators(input);
    if (!p) {
        return false;
    }
    if (p.startsWith("/")) {
        return true;
    }
    return /^[A-Za-z]:\//.test(p);
}

/**
 * 归一化「根 + 相对路径」，纯字符串计算，不触碰文件系统。
 *
 * 采用**标准 resolve 语义**（与 `path.resolve` 一致）：
 *   - 相对路径里的 `.` 段丢弃；
 *   - `..` 段回退一级，**可以回退到根路径自身的段上**
 *     （`C:/data` + `../x` → `C:/x`），到文件系统根之上则钳住不再退；
 *   - 越界与否由 `isPathInsideRoot` 判定 —— 这里只负责算出真实落点。
 *
 * 为什么不保留前导 `..`：那会让「`C:/data` + `../../etc/passwd`」变成
 * `C:/data/../../etc/passwd`，与真实文件系统行为不符；
 * 算出真实落点后由边界判定拒绝，才是可验证的事实判据。
 */
export function resolveAgainstRoot(root: string, relative: string): string {
    const rootNorm = normalizePathSeparators(root).replace(/\/+$/, "");
    const relNorm = normalizePathSeparators(relative);

    // 拆出根的前缀与段栈：驱动器前缀 / UNC 主机 / 根斜杠 / 无前缀
    let prefix = "";
    let stack: string[];
    if (/^[A-Za-z]:$/.test(rootNorm)) {
        prefix = rootNorm;
        stack = [];
    } else if (/^[A-Za-z]:\//.test(rootNorm)) {
        prefix = rootNorm.slice(0, 2);
        stack = rootNorm.slice(3).split("/").filter(Boolean);
    } else if (rootNorm.startsWith("//")) {
        const parts = rootNorm.slice(2).split("/").filter(Boolean);
        prefix = "//" + (parts[0] ?? "");
        stack = parts.slice(1);
    } else if (rootNorm.startsWith("/")) {
        prefix = "/";
        stack = rootNorm.slice(1).split("/").filter(Boolean);
    } else {
        stack = rootNorm.split("/").filter(Boolean);
    }

    for (const seg of relNorm.split("/")) {
        if (!seg || seg === ".") {
            continue;
        }
        if (seg === "..") {
            // 已在文件系统根之上则钳住，不再回退
            if (stack.length) {
                stack.pop();
            }
            continue;
        }
        stack.push(seg);
    }

    const body = stack.join("/");
    if (!prefix) {
        return body;
    }
    if (prefix === "/") {
        return "/" + body;
    }
    if (prefix.endsWith(":")) {
        return body ? prefix + "/" + body : prefix;
    }
    return body ? prefix + "/" + body : prefix;
}

/**
 * 判断 `candidate` 是否位于 `root` 之内（**边界感知**）。
 *
 * - 大小写：Windows 下不敏感，POSIX 下敏感 —— 这里统一用不敏感，
 *   因为授权白名单是「用户选定的目录」，判严一点不会误放行；
 * - 边界：`/a/bc` 不算在 `/a/b` 内（要求根后面紧跟分隔符或完全相等）。
 */
export function isPathInsideRoot(candidate: string, root: string): boolean {
    const c = normalizePathSeparators(candidate).replace(/\/+$/, "");
    const r = normalizePathSeparators(root).replace(/\/+$/, "");
    if (!c || !r) {
        return false;
    }
    const lc = c.toLowerCase();
    const lr = r.toLowerCase();
    if (lc === lr) {
        return true;
    }
    return lc.startsWith(lr + "/");
}

/**
 * 取路径的扩展名（小写，含点）；无扩展名返回空串。
 */
export function extensionOf(input: string): string {
    const p = normalizePathSeparators(input);
    const base = p.split("/").pop() ?? "";
    const dot = base.lastIndexOf(".");
    if (dot <= 0) {
        return "";
    }
    return base.slice(dot).toLowerCase();
}

/**
 * 判断扩展名是否在白名单内。
 *
 * 白名单为空时按「不限制」处理 —— 但这与方案里「默认白名单」的意图不同，
 * 所以这里选择**拒绝**：空白名单必须由调用方显式传默认表，
 * 避免「配置漏填 → 任意类型文件都能读」。
 */
export function isExtensionAllowed(
    filePath: string,
    extensions: readonly string[],
): boolean {
    const list = (extensions ?? []).map((e) => String(e).toLowerCase());
    if (!list.length) {
        return false;
    }
    return list.includes(extensionOf(filePath));
}

/**
 * 判断文件大小是否在上限内。
 *
 * 上限缺省用 `DEFAULT_FS_MAX_BYTES`；`maxBytes` 为 0 或负数视为「无上限」是不行的 ——
 * 那等于关掉这道闸门，所以这里按「非正数 → 拒绝」处理。
 */
export function isSizeWithinLimit(size: number, maxBytes?: number): boolean {
    const limit = typeof maxBytes === "number" && maxBytes > 0
        ? maxBytes
        : DEFAULT_FS_MAX_BYTES;
    const n = Number(size);
    if (!Number.isFinite(n) || n < 0) {
        return false;
    }
    return n <= limit;
}

/**
 * 从插件实例里提取能力声明。
 *
 * 插件的声明可能挂在实例的 `capabilities` 字段上，也可能是裸数组。
 * 两种都认 —— 插件作者不该被格式细节绊倒。
 */
export function parseCapabilityDeclaration(
    instance: unknown,
): ICapabilityDeclaration {
    if (!instance || typeof instance !== "object") {
        return {};
    }
    const holder = instance as Record<string, unknown>;
    const raw = holder.capabilities;
    if (Array.isArray(raw)) {
        const list = raw
            .filter((x): x is PluginCapability =>
                typeof x === "string" &&
                Object.prototype.hasOwnProperty.call(CAPABILITY_TIERS, x),
            );
        return { capabilities: list };
    }
    if (raw && typeof raw === "object") {
        const obj = raw as Record<string, unknown>;
        const list = Array.isArray(obj.capabilities)
            ? (obj.capabilities as unknown[]).filter(
                (x): x is PluginCapability =>
                    typeof x === "string" &&
                    Object.prototype.hasOwnProperty.call(
                        CAPABILITY_TIERS,
                        x,
                    ),
            )
            : undefined;
        const roots = Array.isArray(obj.allowedRoots)
            ? (obj.allowedRoots as unknown[])
                .filter((x): x is string => typeof x === "string")
                .map((x) => normalizePathSeparators(x))
            : undefined;
        const exts = Array.isArray(obj.extensions)
            ? (obj.extensions as unknown[])
                .filter((x): x is string => typeof x === "string")
                .map((x) => String(x).toLowerCase())
            : undefined;
        const maxBytes =
            typeof obj.maxBytes === "number" && obj.maxBytes > 0
                ? obj.maxBytes
                : undefined;
        const write = obj.write === true ? true : undefined;
        const decl: ICapabilityDeclaration = {};
        if (list && list.length) {
            decl.capabilities = list;
        }
        if (roots && roots.length) {
            decl.allowedRoots = roots;
        }
        if (exts && exts.length) {
            decl.extensions = exts;
        }
        if (maxBytes !== undefined) {
            decl.maxBytes = maxBytes;
        }
        if (write !== undefined) {
            decl.write = write;
        }
        return decl;
    }
    return {};
}

/**
 * 判定一项能力请求是否放行。
 *
 * 判定链（顺序即优先级，先否决后放行）：
 *   1. 能力标识未知 → 拒绝；
 *   2. 审计等级为 `critical` → **默认拒绝 Tier 2/3**（需显式豁免）；
 *   3. 插件未在声明里列出该能力 → 拒绝；
 *   4. 写能力还要额外满足「声明了 write」；
 *   5. 通过 → 按能力所属层级授予。
 */
export function decideCapabilityGrant(input: {
    capability: PluginCapability;
    declaration: ICapabilityDeclaration;
    auditLevel: CapabilityAuditLevel;
    /** 是否允许对 critical 插件豁免（由用户在安装确认时给出） */
    criticalExempt?: boolean;
}): ICapabilityGrant {
    const { capability, declaration, auditLevel } = input;
    const tier = CAPABILITY_TIERS[capability];
    if (tier === undefined) {
        return {
            allowed: false,
            tier: null,
            reason: `未知能力：${String(capability)}`,
        };
    }
    if (auditLevel === "critical" && tier >= 2 && !input.criticalExempt) {
        return {
            allowed: false,
            tier: null,
            reason:
                `插件审计等级为 critical，默认不授予 ${capability}（Tier ${tier}）；` +
                "需完成能力迁移并显式豁免",
        };
    }
    const declared = declaration.capabilities ?? [];
    if (!declared.includes(capability)) {
        return {
            allowed: false,
            tier: null,
            reason: `插件未声明能力 ${capability}`,
        };
    }
    if (capability === "fs.write" && declaration.write !== true) {
        return {
            allowed: false,
            tier: null,
            reason: "插件声明了 fs.write，但未显式开启 write",
        };
    }
    if (
        (capability === "fs.read" || capability === "fs.write") &&
        !(declaration.allowedRoots ?? []).length
    ) {
        return {
            allowed: false,
            tier: null,
            reason: `插件声明了 ${capability}，但未给出 allowedRoots`,
        };
    }
    return {
        allowed: true,
        tier,
        reason: `已声明并通过审计，授予 ${capability}（Tier ${tier}）`,
    };
}

/**
 * 校验一次文件访问是否落在授权范围内。
 *
 * 判定项：路径必须落在某个授权根内、扩展名在白名单内、大小不超限。
 * 返回结构化结果，便于调用方区分「哪一项没过」以便给插件明确反馈。
 */
export function decideFileAccess(input: {
    /** 插件请求的路径（绝对或相对授权根） */
    requestedPath: string;
    declaration: ICapabilityDeclaration;
    /** 写操作 */
    isWrite?: boolean;
    /** 已知的真实文件大小（读前 stat 得到；未知时传 undefined） */
    size?: number;
}): { allowed: boolean; reason: string; resolvedPath: string } {
    const decl = input.declaration;
    const roots = decl.allowedRoots ?? [];
    if (!roots.length) {
        return {
            allowed: false,
            reason: "未配置 allowedRoots",
            resolvedPath: "",
        };
    }
    const requested = normalizePathSeparators(input.requestedPath);
    if (!requested) {
        return {
            allowed: false,
            reason: "路径为空",
            resolvedPath: "",
        };
    }
    // 解析：绝对路径直接用；相对路径对每个授权根各解析一次，取第一个落在根内的。
    const candidates: string[] = [];
    if (isAbsolutePath(requested)) {
        candidates.push(requested);
    } else {
        for (const root of roots) {
            candidates.push(resolveAgainstRoot(root, requested));
        }
    }
    const inside = candidates.filter((c) =>
        roots.some((root) => isPathInsideRoot(c, root)),
    );
    if (!inside.length) {
        return {
            allowed: false,
            reason: "路径不在任何授权根内",
            resolvedPath: "",
        };
    }
    const resolvedPath = inside[0];
    const extensions = decl.extensions?.length
        ? decl.extensions
        : DEFAULT_FS_EXTENSIONS;
    if (!isExtensionAllowed(resolvedPath, extensions)) {
        return {
            allowed: false,
            reason: `扩展名 ${extensionOf(resolvedPath) || "(无)"} 不在白名单内`,
            resolvedPath,
        };
    }
    if (input.isWrite && decl.write !== true) {
        return {
            allowed: false,
            reason: "未显式开启写权限",
            resolvedPath,
        };
    }
    if (input.size !== undefined) {
        if (!isSizeWithinLimit(input.size, decl.maxBytes)) {
            return {
                allowed: false,
                reason: `文件大小超过上限（${decl.maxBytes ?? DEFAULT_FS_MAX_BYTES} 字节）`,
                resolvedPath,
            };
        }
    }
    return {
        allowed: true,
        reason: "路径、扩展名与大小均通过校验",
        resolvedPath,
    };
}

/**
 * 汇总一份能力清单的摘要（进日志 / 验收断言用）。
 */
export function summarizeCapabilityManifest(declaration: ICapabilityDeclaration): {
    capabilities: PluginCapability[];
    roots: number;
    write: boolean;
    maxBytes: number;
    extensions: string[];
} {
    return {
        capabilities: [...(declaration.capabilities ?? [])].sort(),
        roots: (declaration.allowedRoots ?? []).length,
        write: declaration.write === true,
        maxBytes:
            typeof declaration.maxBytes === "number" && declaration.maxBytes > 0
                ? declaration.maxBytes
                : DEFAULT_FS_MAX_BYTES,
        extensions: [...(declaration.extensions ?? [])].sort(),
    };
}
