/**
 * 单一所有权登记（隔离方案 §五 规则 4 / 冲突 C4）。
 *
 * 一个音频元素只能被一个模块接管一次；后来者一律降级直通。
 * 阶段 1 **只提供骨架**，`index.ts` 不接线、不创建全局实例，
 * 因此当前仓库里没有任何模块持有它 —— 避免闭包状态成为隐式副作用。
 * 阶段 3 接入均衡器时才在此登记。
 */
export interface IOwnershipRegistry {
    /** 领取所有权；已被别的持有者占用时返回 false */
    claim(token: string): boolean;
    /** 只有当前持有者能释放 */
    release(token: string): boolean;
    owner(): string | null;
}

export function createOwnershipRegistry(): IOwnershipRegistry {
    let current: string | null = null;
    return {
        claim(token: string): boolean {
            if (typeof token !== "string" || token === "") {
                return false;
            }
            if (current !== null && current !== token) {
                return false;
            }
            current = token;
            return true;
        },
        release(token: string): boolean {
            if (current === null || current !== token) {
                return false;
            }
            current = null;
            return true;
        },
        owner(): string | null {
            return current;
        },
    };
}
