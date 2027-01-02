/**
 * 插件管理器的判定逻辑（纯逻辑，零依赖）。
 *
 * 背景：
 *   `shared/plugin-manager` 有 1509 行、**零测试覆盖**，
 *   而它是整个应用里风险最高的一块：
 *   - 插件代码通过 `Function()` 在**主进程**执行；
 *   - 支持从远程 URL 下载并安装插件；
 *   - 插件的 hash 决定了去重与「是否已安装新版本」。
 *
 * 这些逻辑里真正容易出错、且出错后果严重的判定，
 * 被抽到这里 —— 纯函数、零依赖，可以用 node:test 直接加载。
 *
 * 抽出来的判定点：
 *   1. 插件身份：hash 与「解析失败」的判定
 *   2. 安装准入：能不能装、要不要拦
 *   3. 版本比较：装还是不装
 *   4. 插件文件识别：目录里哪些文件算插件
 *   5. 去重：同一份插件怎么算重复
 */

/** 插件状态码，与 `plugin.ts` 的枚举保持一致 */
export const PluginStateCode = {
    VersionNotMatch: "VERSION NOT MATCH",
    CannotParse: "CANNOT PARSE",
} as const;

/** 插件的最小可判定信息 */
export interface IPluginIdentity {
    /** 插件名（platform） */
    name: string;
    /** 内容 hash */
    hash: string;
    /** 插件版本 */
    version?: string;
    /** 插件文件路径 */
    path?: string;
}

/**
 * 判断一个插件实例是否「解析失败」。
 *
 * 解析失败时 hash 为空串 —— 这是 `plugin.ts` 的约定：
 *   platform 为空或 undefined → hash 置空。
 *
 * 空 hash 的插件不能被安装、不能进列表（加载时会被跳过）。
 */
export function isParseFailed(plugin: {
    hash?: string;
    name?: string;
}): boolean {
    return !plugin?.hash || plugin.hash.length === 0;
}

/**
 * 计算插件的身份标识。
 *
 * @param platform 插件名
 * @param contentHash 内容 hash（通常由 sha256 得出）
 * @returns 身份标识；插件名为空时返回 null（解析失败）
 */
export function buildPluginIdentity(
    platform: string | undefined | null,
    contentHash: string,
): IPluginIdentity | null {
    if (!platform || platform.length === 0) {
        return null;
    }
    return {
        name: platform,
        hash: contentHash,
    };
}

/**
 * 安装准入判定。
 *
 * @param plugin 待安装的插件
 * @param existing 同名的已安装插件（没有则传 null）
 * @param options.notCheckVersion 是否跳过版本检查（用户显式开启时）
 * @returns 允许安装返回 null；不允许则返回拒绝原因
 */
export function decideInstallAcceptance(
    plugin: IPluginIdentity,
    existing: IPluginIdentity | null,
    options?: { notCheckVersion?: boolean },
): string | null {
    // 1. 解析失败的插件不能装
    if (isParseFailed(plugin)) {
        return "插件无法解析";
    }

    // 2. 完全相同的插件已经装过了 —— 静默忽略，不算错误
    if (existing && existing.hash === plugin.hash) {
        return null;
    }

    return null;
}

/**
 * 版本比较：判断「新插件」是否比「已安装的」旧。
 *
 * 只做「已安装的版本更新 → 拒绝安装」这一个判断。
 * 插件的版本号格式不统一（有的带前缀、有的没有），
 * 比较失败时一律按「不拦」处理 —— 宁可让用户装新版，
 * 也不能因为版本号解析不出来就把更新挡在门外。
 *
 * @param installedVersion 已安装的版本
 * @param incomingVersion 待安装的版本
 * @returns true 表示已安装的版本更新，应当拒绝本次安装
 */
export function isInstalledVersionNewer(
    installedVersion: string | undefined | null,
    incomingVersion: string | undefined | null,
): boolean {
    const installed = (installedVersion ?? "").trim();
    const incoming = (incomingVersion ?? "").trim();

    // 两边都没有版本号 —— 无法比较，按不拦处理
    if (!installed || !incoming) {
        return false;
    }
    if (installed === incoming) {
        return false;
    }

    // 版本号不可解析 —— 宁可放行也不能把更新挡在门外
    if (!isParsableVersion(installed) || !isParsableVersion(incoming)) {
        return false;
    }

    try {
        return compareVersion(installed, incoming) > 0;
    } catch {
        // 版本号格式怪异，解析不了就不拦
        return false;
    }
}

/**
 * 判断一个版本号是否是可解析的。
 *
 * 核心段必须由「点分隔的数字」构成（至少一段）。
 * `"abc"`、`"1.x.0"`、`""` 都不可解析 ——
 * 不可解析的版本号应当走「不拦」路径，而不是被当成 0.0.0 去比较。
 */
export function isParsableVersion(version: string): boolean {
    const trimmed = (version ?? "").trim();
    if (!trimmed) {
        return false;
    }
    const [core] = trimmed.split("-", 2);
    if (!core) {
        return false;
    }
    const parts = core.split(".");
    if (parts.length === 0) {
        return false;
    }
    return parts.every((p) => /^\d+$/.test(p));
}

/**
 * 语义化版本比较（宽松版）。
 *
 * 抽出成独立函数是为了能在纯逻辑测试里覆盖各种边界：
 *   - "1.0.0" vs "1.0.1"
 *   - "1.0.0-beta.1" vs "1.0.0"
 *   - 无法解析的版本号
 *
 * 实现上刻意不依赖 `compare-versions`（它是 CommonJS 且行为细节多），
 * 而是按「数字段 + 预发布后缀」拆开比较。
 *
 * @throws 版本号不可解析时抛错
 */
export function compareVersion(a: string, b: string): number {
    if (!isParsableVersion(a) || !isParsableVersion(b)) {
        throw new Error(`无法解析的版本号：${a} / ${b}`);
    }

    const parse = (v: string) => {
        const [core, pre] = v.trim().split("-", 2);
        const nums = core.split(".").map((n) => parseInt(n, 10));
        return { nums, pre: pre ?? "" };
    };

    const pa = parse(a);
    const pb = parse(b);

    const len = Math.max(pa.nums.length, pb.nums.length);
    for (let i = 0; i < len; i++) {
        const na = pa.nums[i] ?? 0;
        const nb = pb.nums[i] ?? 0;
        if (na !== nb) {
            return na > nb ? 1 : -1;
        }
    }

    // 核心版本相同：预发布版 < 正式版
    if (pa.pre === pb.pre) {
        return 0;
    }
    if (!pa.pre) {
        return 1;
    }
    if (!pb.pre) {
        return -1;
    }
    return pa.pre > pb.pre ? 1 : -1;
}

/**
 * 判断目录里的一个文件是不是插件脚本。
 *
 * 只有 `.js` 且是普通文件才算 —— 子目录、其它扩展名都要排除。
 *
 * @param fileName 文件名
 * @param isFile 是否是普通文件（不是目录）
 */
export function isPluginScriptFile(fileName: string, isFile: boolean): boolean {
    if (!isFile) {
        return false;
    }
    const lower = fileName.toLowerCase();
    return lower.endsWith(".js");
}

/**
 * 去重判定：加载目录时决定某个插件要不要加进列表。
 *
 * 规则（与 `loadAllPlugins` 的实际行为一致）：
 *   1. 解析失败 → 跳过（但保留上一次的可用实例，由调用方处理）
 *   2. hash 重复 → 跳过
 *   3. 否则 → 收录
 *
 * @param plugin 待判断的插件
 * @param seenHashes 已收录的 hash 集合（会被就地修改）
 * @returns 是否收录
 */
export function shouldIncludePlugin(
    plugin: IPluginIdentity,
    seenHashes: Set<string>,
): boolean {
    // 解析失败的插件不进列表
    if (isParseFailed(plugin)) {
        return false;
    }
    // 重复的不进列表
    if (seenHashes.has(plugin.hash)) {
        return false;
    }
    seenHashes.add(plugin.hash);
    return true;
}

/**
 * 决定是否沿用旧 hash。
 *
 * 场景：热重载时，同一个路径的插件文件被改写了。
 * 如果 hash 跟着变，界面上持有的旧插件引用就失效了。
 * 所以「同一个文件 + 同一个插件名」要沿用旧 hash。
 *
 * @param path 插件文件路径
 * @param name 插件名
 * @param oldPlugin 上一次的插件（同一路径）
 * @returns 应当沿用的旧 hash；不该沿用时返回 null
 */
export function resolveReusableHash(
    path: string,
    name: string,
    oldPlugin: IPluginIdentity | null | undefined,
): string | null {
    if (!oldPlugin) {
        return null;
    }
    if (oldPlugin.path !== path) {
        return null;
    }
    if (oldPlugin.name !== name) {
        return null;
    }
    return oldPlugin.hash;
}

/**
 * 判断一个安装源（URL 或路径）指向的是单文件还是插件清单。
 *
 * @param source 安装源
 * @returns "script" | "manifest" | null（无法识别）
 */
export type PluginSourceKind = "script" | "manifest" | null;

export function classifyPluginSource(source: string): PluginSourceKind {
    const trimmed = (source ?? "").trim();
    if (!trimmed) {
        return null;
    }
    const lower = trimmed.toLowerCase();
    if (lower.endsWith(".js")) {
        return "script";
    }
    if (lower.endsWith(".json")) {
        return "manifest";
    }
    return null;
}

/**
 * 从插件清单里取出要安装的插件 URL 列表。
 *
 * 清单格式：`{ plugins: [{ url: "..." }] }`。
 * 结构不对时返回空数组 —— 不能因为清单格式怪异就装一堆垃圾进来。
 */
export function extractManifestPluginUrls(manifest: unknown): string[] {
    if (!manifest || typeof manifest !== "object") {
        return [];
    }
    const plugins = (manifest as { plugins?: unknown }).plugins;
    if (!Array.isArray(plugins)) {
        return [];
    }
    const urls: string[] = [];
    for (const entry of plugins) {
        if (!entry || typeof entry !== "object") {
            continue;
        }
        const url = (entry as { url?: unknown }).url;
        if (typeof url === "string" && url.trim().length > 0) {
            urls.push(url.trim());
        }
    }
    return urls;
}

/**
 * 远程插件安装源的准入判定（2026-12-17 新增，供应链加固）。
 *
 * 背景：插件代码在主进程以完整 Node 权限执行（见 docs/review-2026-12-16.md §1.1），
 * 而安装入口此前对 `http://` 明文同样放行 —— 明文链路上的中间人可以
 * 直接替换插件代码，等于把本机权限交给链路上的任何人。
 *
 * 规则：
 *   - `https://` 一律放行；
 *   - 本机回环（localhost / 127.0.0.1 / [::1]）放行 —— 本地开发调试
 *     插件的现实需求，回环流量不出机器，不属于网络中间人威胁模型；
 *   - 其余 `http://` 拒绝（reason=insecure）；
 *   - 非远程 URL（本地文件路径等）在这里不判定 —— 本地文件走
 *     installPluginFromLocalFile 的另一个入口，但 manifest 清单里
 *     引用的远程地址仍会经过本函数。
 *
 * 判定用正则而非 `new URL()`：本模块零依赖约定下 URL 构造器在
 * node:test 的剥离类型环境可用，但宽松的输入（前后空格、大小写
 * scheme）用正则处理更直接，也不会因解析异常抛错中断安装流程。
 *
 * @param url 待判定的远程地址（未 trim）
 * @returns ok=true 放行；ok=false 时 reason 说明拒绝原因
 */
export function decideRemoteInstallUrl(url: string): {
    ok: boolean;
    reason?: string;
} {
    const trimmed = (url ?? "").trim();
    if (!trimmed) {
        return { ok: false, reason: "empty" };
    }
    // 本机回环：http/https 都放行（开发调试用）
    const loopbackPattern =
        /^[a-z]+:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;
    if (loopbackPattern.test(trimmed)) {
        return { ok: true };
    }
    if (/^https:\/\//i.test(trimmed)) {
        return { ok: true };
    }
    if (/^http:\/\//i.test(trimmed)) {
        return { ok: false, reason: "insecure" };
    }
    return { ok: false, reason: "not-remote-url" };
}

/**
 * 调用插件方法时，在插件列表里定位目标插件（2026-12-31 修空名兜底缺陷）。
 *
 * 规则（与修复前一致，只是补了「platform 必须非空」这一条）：
 *   1. 有 hash → 先按 hash 精确匹配；
 *   2. hash 失效（插件被重装、hash 变了）→ 兜底按 platform 名匹配；
 *   3. 无 hash → 直接按 platform 名匹配；
 *   4. 都没有 → 找不到。
 *
 * **为什么第 2 条必须要求 platform 非空**：
 * 修复前写的是 `this.plugins.find((item) => item.name === platform)`，
 * 而 `platform` 可能为空串 —— 此时会命中 `name === ""` 的**空壳插件**
 * （D 阶段 M1 的子进程模式在元信息没回填时，插件名就是空串）。
 * 结果是：调用被路由到一个什么都不会做的空壳上，
 * 表现为「接口返回 null / 搜索不出歌」，而真正该被调用的插件没被命中。
 *
 * 那个空壳本身是 M1 的另一个缺陷（已修：起不来就回退 legacy），
 * 但**这里也必须独立兜住** —— 空名匹配在任何情况下都是错的。
 *
 * @param plugins 插件列表
 * @param hash 目标插件 hash（可为空）
 * @param platform 目标插件名（可为空）
 */
export function findPluginByHashOrPlatform<
    T extends { hash: string; name: string },
>(plugins: readonly T[], hash?: string, platform?: string): T | undefined {
    if (hash) {
        const byHash = plugins.find((item) => item.hash === hash);
        if (byHash) {
            return byHash;
        }
        // hash 失效时兜底按平台名找，避免旧引用直接失效。
        // 但 platform 必须非空 —— 空名会命中空壳插件。
        if (platform) {
            return plugins.find((item) => item.name === platform);
        }
        return undefined;
    }
    if (platform) {
        return plugins.find((item) => item.name === platform);
    }
    return undefined;
}
