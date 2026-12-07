/**
 * 更新包完整性校验的纯逻辑（零依赖）。
 *
 * 背景：
 *   自更新器过去是「下载 zip → 解压 → 覆盖安装」一条龙，没有任何完整性校验。
 *   一旦 Release 资产被投毒、下载链路被劫持、或 CDN 缓存污染，
 *   恶意 zip 会被解压覆盖到用户安装目录并以应用权限运行。
 *
 *   GitHub Release API 的 `assets[]` 里带 `digest` 字段，格式形如
 *   `sha256:12a44887f31d...`，正是这里要消费的东西。
 *
 * 这个模块只做「判定」，不算哈希 —— 哈希计算要流式读文件，放在 I/O 层。
 */

/** 本实现目前只支持 SHA256 */
export type DigestAlgorithm = "sha256";

/** 解析出来的摘要规格 */
export interface IDigestSpec {
    algorithm: DigestAlgorithm;
    /** 十六进制小写字符串 */
    hex: string;
}

/** 校验闸门的两种结果 */
export type VerifyMode =
    /** 有可信摘要，下载后必须比对，不符则中止 */
    | "enforce"
    /** 没有可信摘要，拒绝自动安装（降级为打开下载页） */
    | "block";

/** 十六进制摘要：64 位（SHA256 的输出长度） */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/**
 * 解析 GitHub 资产上的 digest 字段。
 *
 * - `sha256:12a44887...` -> { algorithm: "sha256", hex: "12a44887..." }
 * - `null` / `""` / 其它算法 / 长度不对 -> null（视为没有可信摘要）
 */
export function parseDigest(digest?: string | null): IDigestSpec | null {
    const raw = (digest ?? "").trim();
    if (!raw) {
        return null;
    }
    const separator = raw.indexOf(":");
    if (separator < 0) {
        return null;
    }
    const algorithm = raw.slice(0, separator).trim().toLowerCase();
    const hex = raw.slice(separator + 1).trim().toLowerCase();
    if (algorithm !== "sha256") {
        // 将来支持别的算法时在这里放行
        return null;
    }
    if (!SHA256_HEX_PATTERN.test(hex)) {
        return null;
    }
    return { algorithm, hex };
}

/**
 * 判定校验闸门。
 *
 * 有合法摘要才允许自动安装 —— 没有摘要就不能保证下载到的东西
 * 就是发版人发的东西，这种情况宁可让用户去下载页手动更新，
 * 也不能「静默跳过校验」地装上。
 *
 * 入参**同时接受两种形态**：
 * - `sha256:12a44887...` —— GitHub API 的原始 digest 字段格式；
 * - `12a44887...` —— 候选对象里 `assetDigest` 的存储形态（裸十六进制，
 *   前缀已在 `parseDigest` 里剥掉）。
 *
 * 两种都判成 block 会出事：候选里存的是裸哈希，只认带前缀的格式会让
 * 「有完整 SHA256 的发布」也被判成没有摘要 → 自动更新被无谓降级为
 * 「请手动下载」。这里必须同时认这两种形态。
 */
export function resolveVerifyMode(digest?: string | null): VerifyMode {
    const raw = (digest ?? "").trim();
    if (!raw) {
        return "block";
    }
    // 带算法前缀的走严格解析；裸十六进制走等价的宽松判定
    if (raw.includes(":")) {
        return parseDigest(raw) ? "enforce" : "block";
    }
    return SHA256_HEX_PATTERN.test(raw.toLowerCase()) ? "enforce" : "block";
}

/**
 * 比对期望摘要与实际摘要。
 *
 * 大小写不敏感（十六进制大小写无意义），长度不同直接判否。
 */
export function matchDigest(
    expected: string | null | undefined,
    actual: string | null | undefined,
): boolean {
    const left = (expected ?? "").trim().toLowerCase();
    const right = (actual ?? "").trim().toLowerCase();
    if (!left || !right) {
        return false;
    }
    if (left.length !== right.length) {
        return false;
    }
    return left === right;
}

/**
 * 摘要短显示：给界面用，只展示头尾各若干位。
 *
 * 全量 64 位十六进制在界面上既占地方又没人会逐位核对，
 * 但首尾各留几段能让人快速比对「是不是同一个包」。
 */
export function shortDigest(
    hex: string | null | undefined,
    headLength: number = 8,
    tailLength: number = 4,
): string {
    const value = (hex ?? "").trim().toLowerCase();
    if (!value) {
        return "";
    }
    if (value.length <= headLength + tailLength + 1) {
        return value;
    }
    return `${value.slice(0, headLength)}…${value.slice(-tailLength)}`;
}

/**
 * 校验失败时给用户的说明。
 *
 * 不暴露期望摘要 —— 那等于把攻击者「差多少就能对上」的信息送出去，
 * 对暴力碰撞没帮助但也没必要给。
 */
export function describeMismatch(expected: string, actual: string) {
    if (expected.length === actual.length) {
        return "下载文件的 SHA256 与发布页声明的不一致";
    }
    return "下载文件的 SHA256 与发布页声明的不一致（长度也不同，文件可能未下载完整）";
}

/**
 * 从资产下载 URL 里解析出 release 的 tag。
 *
 * GitHub 的资产地址形如
 * `https://github.com/<owner>/<repo>/releases/download/<tag>/<asset>`。
 * 解析出 tag 就能反查 `releases/tags/<tag>` 拿到该资产的官方摘要，
 * 这样期望值由主进程独立获取，不依赖渲染进程传进来什么。
 */
export function extractTagFromAssetUrl(assetUrl: string): string | null {
    const raw = (assetUrl ?? "").trim();
    if (!raw) {
        return null;
    }
    // 去掉 query 与 hash
    const withoutQuery = raw.split(/[?#]/)[0];
    const segments = withoutQuery.split("/").filter(Boolean);
    // 需要形如 releases / download / <tag> / <file>
    if (segments.length < 4) {
        return null;
    }
    const downloadIndex = segments.lastIndexOf("download");
    if (downloadIndex < 0 || downloadIndex === segments.length - 1) {
        return null;
    }
    const tag = segments[downloadIndex + 1];
    return tag || null;
}

