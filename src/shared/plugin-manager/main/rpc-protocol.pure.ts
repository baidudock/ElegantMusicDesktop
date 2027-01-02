/**
 * 插件子进程 RPC 协议（纯逻辑，零依赖）。
 *
 * 背景（D 阶段 M1）：
 *   M0 建好了「正路」（能力契约 + CapabilityBroker），但插件仍在**主进程**执行，
 *   逃逸路径依然存在。M1 把无特权插件迁到 `utilityProcess` 子进程，
 *   主进程与子进程之间只通过本协议通信。
 *
 * 本模块只做协议层的**纯判定**，不碰 Electron：
 *   - 帧的构造与校验；
 *   - 请求 id 的分配与配对；
 *   - 超时判定；
 *   - 序列化边界检查（哪些值可以跨进程传）。
 *
 * 为什么协议要有「序列化边界」这一层：
 *   `postMessage` 走结构化克隆。函数、类实例、带 Symbol 键的对象都传不过去 ——
 *   传过去会变成空对象或直接抛错，而且**报错发生在子进程侧**，主进程只看到一个
 *   莫名失败的调用。判定放在主进程侧，可以在发出去之前就拒掉，
 *   给插件一个明确的错误原因。
 *
 * 约定：零依赖，可被 node:test 直接加载。
 */

/** 帧类型 */
export type RpcFrameType =
    | "ready" // 子进程就绪
    | "call" // 主进程 -> 子进程：调用插件方法
    | "result" // 子进程 -> 主进程：调用结果
    | "error" // 子进程 -> 主进程：调用失败
    | "host-request" // 子进程 -> 主进程：请求宿主能力
    | "host-result" // 主进程 -> 子进程：宿主能力结果
    | "log"; // 子进程 -> 主进程：日志

/** 帧通用字段 */
export interface IRpcFrameBase {
    type: RpcFrameType;
}

/** 握手帧：子进程告知自己已就绪 */
export interface IRpcReadyFrame extends IRpcFrameBase {
    type: "ready";
    /** 插件 hash（主进程用它确认对上号） */
    pluginHash: string;
    /** 子进程侧拿到的插件元信息（platform 等） */
    platform?: string;
    /**
     * 插件实现的方法名列表。
     *
     * 主进程侧的 `supportedMethod` 靠它 —— 渲染层用它决定「这个插件支不支持某功能」
     * （如 `importMusicItem` / `importMusicSheet` 的按钮显隐）。
     * 子进程模式下插件实例不在主进程里，方法列表必须由子进程回传。
     */
    methods?: string[];
    /** 插件的其它非函数属性（primaryKey / supportedSearchType 等） */
    meta?: Record<string, unknown>;
    /**
     * 插件的能力声明（纯数据）。
     *
     * 主进程侧的 CapabilityBroker 靠它做授权判定 —— 声明在插件实例上，
     * 而子进程模式下实例不在主进程，所以必须由子进程回传。
     */
    capabilities?: unknown;
}

/** 调用帧 */
export interface IRpcCallFrame extends IRpcFrameBase {
    type: "call";
    id: number;
    method: string;
    args: unknown[];
}

/** 结果帧 */
export interface IRpcResultFrame extends IRpcFrameBase {
    type: "result";
    id: number;
    result: unknown;
}

/** 错误帧 */
export interface IRpcErrorFrame extends IRpcFrameBase {
    type: "error";
    id: number;
    /** 错误消息 */
    message: string;
    /** 错误名（便于区分 TypeError / 自定义错误） */
    name?: string;
    /** 堆栈（仅调试用） */
    stack?: string;
}

/** 宿主能力请求帧 */
export interface IRpcHostRequestFrame extends IRpcFrameBase {
    type: "host-request";
    id: number;
    /** 能力标识，如 "fs.read" / "storage.getItem" */
    capability: string;
    /** 能力参数 */
    args: unknown[];
}

/** 宿主能力结果帧 */
export interface IRpcHostResultFrame extends IRpcFrameBase {
    type: "host-result";
    id: number;
    ok: boolean;
    data?: unknown;
    reason?: string;
}

/** 日志帧 */
export interface IRpcLogFrame extends IRpcFrameBase {
    type: "log";
    level: "info" | "warn" | "error";
    message: string;
}

export type IRpcFrame =
    | IRpcReadyFrame
    | IRpcCallFrame
    | IRpcResultFrame
    | IRpcErrorFrame
    | IRpcHostRequestFrame
    | IRpcHostResultFrame
    | IRpcLogFrame;

/** 判定一个值是否可以跨进程传输（结构化克隆安全） */
export function isStructuredCloneable(value: unknown, depth = 0): boolean {
    // 深度上限：防止循环引用导致栈溢出
    if (depth > 8) {
        return false;
    }
    if (value === null) {
        return true;
    }
    const t = typeof value;
    if (t === "string" || t === "number" || t === "boolean") {
        return Number.isFinite(value as number) || t !== "number";
    }
    if (t === "undefined") {
        // structuredClone 支持 undefined
        return true;
    }
    if (t === "function" || t === "symbol" || t === "bigint") {
        return false;
    }
    if (value instanceof Date || value instanceof RegExp) {
        return true;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return true;
    }
    if (Array.isArray(value)) {
        return value.every((v) => isStructuredCloneable(v, depth + 1));
    }
    if (t === "object") {
        const obj = value as Record<string, unknown>;
        // 带 Symbol 键的对象不能克隆
        if (Object.getOwnPropertySymbols(obj).length > 0) {
            return false;
        }
        // 类实例（原型不是 Object.prototype / null）不能克隆
        const proto = Object.getPrototypeOf(obj);
        if (proto !== Object.prototype && proto !== null) {
            return false;
        }
        return Object.values(obj).every((v) => isStructuredCloneable(v, depth + 1));
    }
    return false;
}

/**
 * 校验返回值能否跨进程传输。
 *
 * 插件返回值里最常见的违规是 `musicfree/storage` 这类**有状态对象** ——
 * 它是类实例，克隆后只剩一个空壳（方法丢失）。
 * 这类必须走宿主能力代理，不能直接返回。
 */
export function checkReturnValueTransferable(result: unknown): {
    ok: boolean;
    reason: string;
} {
    if (!isStructuredCloneable(result)) {
        return {
            ok: false,
            reason:
                "返回值包含无法跨进程传输的内容（函数 / 类实例 / Symbol 键 / 非有限数值）；" +
                "有状态对象请走宿主能力通道",
        };
    }
    return { ok: true, reason: "可跨进程传输" };
}

/** 校验参数能否跨进程传输 */
export function checkArgsTransferable(args: unknown[]): {
    ok: boolean;
    reason: string;
} {
    if (!Array.isArray(args)) {
        return { ok: false, reason: "参数不是数组" };
    }
    if (!isStructuredCloneable(args)) {
        return {
            ok: false,
            reason: "参数包含无法跨进程传输的内容（函数 / 类实例 / Symbol 键 / 非有限数值）",
        };
    }
    return { ok: true, reason: "参数可跨进程传输" };
}

/**
 * 帧校验：收到的消息是不是合法的协议帧。
 *
 * 主进程侧对每个收到的消息都要过这一关 —— 子进程被投毒或版本不匹配时，
 * 进来的可能是任意 JSON。校验失败必须**丢弃而不是执行**。
 */
export function validateFrame(raw: unknown): {
    ok: boolean;
    frame?: IRpcFrame;
    reason: string;
} {
    if (!raw || typeof raw !== "object") {
        return { ok: false, reason: "帧不是对象" };
    }
    const obj = raw as Record<string, unknown>;
    const type = obj.type;
    const known: RpcFrameType[] = [
        "ready",
        "call",
        "result",
        "error",
        "host-request",
        "host-result",
        "log",
    ];
    if (typeof type !== "string" || !known.includes(type as RpcFrameType)) {
        return { ok: false, reason: `未知帧类型：${String(type)}` };
    }
    // 带 id 的帧必须有数字 id
    if (
        ["call", "result", "error", "host-request", "host-result"].includes(type) &&
        typeof obj.id !== "number"
    ) {
        return { ok: false, reason: `帧 ${type} 缺少数字 id` };
    }
    if (type === "call") {
        if (typeof obj.method !== "string" || !obj.method) {
            return { ok: false, reason: "call 帧缺少 method" };
        }
        if (!Array.isArray(obj.args)) {
            return { ok: false, reason: "call 帧的 args 不是数组" };
        }
    }
    if (type === "host-request") {
        if (typeof obj.capability !== "string" || !obj.capability) {
            return { ok: false, reason: "host-request 帧缺少 capability" };
        }
        if (!Array.isArray(obj.args)) {
            return { ok: false, reason: "host-request 帧的 args 不是数组" };
        }
    }
    if (type === "error" && typeof obj.message !== "string") {
        return { ok: false, reason: "error 帧缺少 message" };
    }
    if (type === "log") {
        if (typeof obj.message !== "string") {
            return { ok: false, reason: "log 帧缺少 message" };
        }
        if (!["info", "warn", "error"].includes(String(obj.level))) {
            return { ok: false, reason: "log 帧的 level 非法" };
        }
    }
    return { ok: true, frame: raw as IRpcFrame, reason: "合法帧" };
}

/**
 * 决定插件应走子进程还是 legacy（主进程内执行）。
 *
 * 判据来自 M0 的宿主依赖画像（M1 的前置产物）：
 *   - `ready === true`（无硬阻塞依赖）→ 子进程；
 *   - 有硬阻塞（`process.mainModule` / `electron` / `require-fs` 等）→ legacy。
 *
 * 另有一维**宿主能力**判据（2026-12-31 补）：
 *   - `hostSupportsUtilityProcess === false` → legacy。
 *
 * 为什么需要这一维：M1 落地时只看了插件自身，漏了宿主。
 * 网页版服务端是**纯 Node 进程** —— `utilityProcess` 是 Electron 专属 API，
 * 纯 Node 里根本不存在，`plugin-host.js` 入口也不在服务端产物里。
 * 于是服务端把每个插件都判成 utility → 子进程永远起不来 →
 * 插件停在 `platform: ""` 的空壳状态（线上 `/api/plugins` 元数据全空）。
 *
 * 注意这里**故意不做「拦截 critical 就拒绝」** —— 那会让用户现用的
 * PlaylistOut 直接失效。真收口在 M2（先让它迁移，再删 legacy 分支）。
 */
export function decideExecutionMode(input: {
    /** 逃逸审计等级 */
    auditLevel: "clean" | "warning" | "critical";
    /** M0 的迁移就绪度 */
    ready: boolean;
    /** 硬阻塞依赖 */
    blockers: string[];
    /**
     * 宿主是否具备 utilityProcess 子进程能力。
     *
     * 省略时按 `true` 处理（保持既有调用方的语义）：
     * 桌面端 Electron 有这个 API，网页版服务端没有。
     */
    hostSupportsUtilityProcess?: boolean;
}): { mode: "utility" | "legacy"; reason: string } {
    if (input.hostSupportsUtilityProcess === false) {
        return {
            mode: "legacy",
            reason:
                "宿主不具备 utilityProcess 子进程能力" +
                "（如网页版服务端的纯 Node 进程），暂留主进程执行（legacy 分支）",
        };
    }
    if (input.ready && input.blockers.length === 0) {
        return {
            mode: "utility",
            reason: "无宿主对象硬依赖，可迁出主进程",
        };
    }
    return {
        mode: "legacy",
        reason:
            `存在宿主对象硬依赖（${input.blockers.join("、") || "未知"}），` +
            "暂留主进程执行（legacy 分支）",
    };
}

/**
 * 结果补救钩子能否跨进程注册。
 *
 * **不能** —— handler 是函数，结构化克隆会把它丢掉。
 *
 * 这是一个真实的能力边界，不是疏漏：
 *   - legacy 模式：插件在主进程，handler 直接可用；
 *   - 子进程模式：插件必须把补救逻辑**改写成「宿主可执行的声明」**，
 *     例如声明「取源失败时改用哪个平台重试」，由主进程执行。
 *
 * 换句话说：结果补救要从「插件提供回调」演进为「插件提供策略」。
 * 这属于 M2 的迁移工作（与 PlaylistOut 的改造一并做），M1 阶段
 * 子进程内的插件拿不到这个能力 —— 拒绝比静默失效好。
 */
export function canRegisterResultRescueAcrossProcess(): boolean {
    return false;
}

/** 默认 RPC 超时（毫秒） */
export const DEFAULT_RPC_TIMEOUT_MS = 30_000;

/** 宿主能力请求的超时（毫秒）—— 能力调用多为本地 I/O，给更短的超时 */
export const DEFAULT_HOST_REQUEST_TIMEOUT_MS = 15_000;

/**
 * 生成一个请求 id。
 *
 * 纯函数形式（不用随机数）是为了可单测 —— 真实实现把计数器放在闭包里。
 */
export function createIdAllocator(start = 1): { next: () => number } {
    let current = start;
    return {
        next: () => {
            const id = current;
            current += 1;
            return id;
        },
    };
}
