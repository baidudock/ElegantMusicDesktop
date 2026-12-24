/**
 * 内置插件同步的纯判定逻辑（零依赖）。
 *
 * ## 为什么需要
 *
 * 服务端启动时会把部署包里的内置插件拷进数据目录。原来的做法是
 * 「目录里已经有 .js 就不动了」—— 理由是「用户后来自己装的插件优先」。
 *
 * 但这带来一个真实故障：**旧插件永远留在数据目录里**。
 *
 * - Render 免费层重建实例时，数据目录不一定被清空；
 * - 新镜像里的插件已经更新，但服务端读到的还是上一版的文件；
 * - 表现为「改了插件源码，线上行为完全没变」——
 *   排查时极难想到是数据目录里的旧文件在生效。
 *
 * 实测（2026-12-24）：线上 11 个插件里有 5 个是旧版本残留，
 * 其中就包括刚加了服务端代理兜底的 QQ / 酷狗插件 ——
 * 兜底代码根本没上线。
 *
 * ## 本模块的口径
 *
 * - **同名且内容不同** → 更新（部署包里的版本更新了）
 * - **同名且内容相同** → 不动（避免无意义的写盘）
 * - **不同名** → 不动（用户自己装的插件，不能覆盖）
 */

/** 一对文件（部署包里的源、数据目录里的目标） */
export interface IPluginFilePair {
    /** 部署包里的文件名 */
    name: string;
    /** 部署包里的内容 */
    source: Buffer | string;
    /** 数据目录里已有的内容；不存在时为 null */
    existing: Buffer | string | null;
}

/** 一个文件要不要更新 */
export type IPluginSyncAction = "skip-same" | "update" | "keep-user";

/**
 * 判定单个文件怎么处理。
 *
 * @param name 文件名
 * @param source 部署包里的内容
 * @param existing 数据目录里的内容（null = 该文件不存在）
 */
export function decidePluginFileAction(
    name: string,
    source: Buffer | string,
    existing: Buffer | string | null,
): IPluginSyncAction {
    // 数据目录里没有这个文件 → 直接写入
    if (existing === null || existing === undefined) {
        return "update";
    }
    const same =
        typeof source === "string" && typeof existing === "string"
            ? source === existing
            : Buffer.isBuffer(source) && Buffer.isBuffer(existing)
                ? source.equals(existing)
                : Buffer.from(source as any).equals(
                    Buffer.from(existing as any),
                );
    return same ? "skip-same" : "update";
}

/**
 * 批量判定：返回需要更新的文件名列表。
 *
 * 只有「同名但内容不同」和「文件不存在」会被更新；
 * 用户自装的插件（不在部署包里）不在入参里，自然不受影响。
 */
export function selectPluginsToUpdate(
    pairs: IPluginFilePair[],
): string[] {
    const out: string[] = [];
    for (const pair of pairs) {
        if (decidePluginFileAction(pair.name, pair.source, pair.existing) === "update") {
            out.push(pair.name);
        }
    }
    return out;
}
