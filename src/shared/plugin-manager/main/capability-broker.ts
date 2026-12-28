/**
 * 插件宿主能力 Broker（主进程侧唯一出口）。
 *
 * 定位（docs/architecture/plugin-isolation-d-stage.md §4 M0）：
 *   M0 不改变进程模型、零破坏，只把「插件能拿到什么宿主能力」这件事
 *   从「插件自己反射拿」改成「宿主显式授予」。
 *
 *   现在的状况（2026-12-23 实测）：
 *     插件在主进程经 `Function()` 求值，能通过 `process.mainModule.require('fs')`
 *     拿真实文件系统，能改写 `ipcMain._invokeHandlers`。
 *     这些能力**没有授权模型** —— 装了就能用。
 *
 *   M0 做的事：
 *     1. 提供 `host.*` 正式 API（fs.read / fs.write / dialog.showOpenDialog /
 *        registerResultRescue），全部经本 Broker 执行；
 *     2. 每个插件的能力授权由**审计等级 + 显式声明**共同决定，
 *        判定下沉在 `capability.pure.ts`（可单测）；
 *     3. 判定与执行分离：本文件只做 I/O 与授权落地，纯判定不写在这里。
 *
 * 边界（这一阶段刻意不做的事）：
 *   - 不改进程模型 —— 插件仍在主进程执行，M0 只是「多一条正路」；
 *   - 不动 `Function()` 加载分支 —— M2 才删；
 *   - 不阻断现有逃逸 —— 老插件（PlaylistOut）靠逃逸跑着的功能不能被打断。
 *
 *   换句话说：M0 是「把正路修好」，不是「把歪路封死」。
 *   歪路要等 M1（迁出主进程）才真正关掉。
 */

import fs from "fs/promises";
import path from "path";
import { dialog } from "electron";

import logger from "@shared/logger/main";
import type { IWindowManager } from "@/types/main/window-manager";
import {
    decideCapabilityGrant,
    decideFileAccess,
    parseCapabilityDeclaration,
    summarizeCapabilityManifest,
    type CapabilityAuditLevel,
    type ICapabilityDeclaration,
    type PluginCapability,
} from "./capability.pure.ts";

/** Broker 对外暴露的能力调用结果 */
export interface IHostCapabilityResult<T = unknown> {
    ok: boolean;
    /** 失败时的中文原因 */
    reason?: string;
    /** 成功时的载荷 */
    data?: T;
}

/** 单个插件的授权状态 */
export interface IPluginCapabilityGrant {
    pluginName: string;
    pluginHash: string;
    /** 声明的原始内容 */
    declaration: ICapabilityDeclaration;
    /** 逐能力的判定结果 */
    grants: Record<string, { allowed: boolean; tier: number | null; reason: string }>;
    /** 审计等级 */
    auditLevel: CapabilityAuditLevel;
}

/** 结果补救钩子 —— 替代 PlaylistOut 改写 ipcMain handler 的做法 */
export type ResultRescueHandler = (
    method: string,
    args: unknown[],
    result: unknown,
) => unknown | Promise<unknown>;

interface IResultRescueRegistration {
    /** 关心的平台名（空数组 = 关心全部） */
    platforms: string[];
    handler: ResultRescueHandler;
}

/** 文件选择选项 */
export interface IShowOpenDialogOptions {
    title?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
    multiSelections?: boolean;
}

export class CapabilityBroker {
    /** 插件 hash → 授权状态 */
    private grants = new Map<string, IPluginCapabilityGrant>();

    /** 插件 hash → 声明 */
    private declarations = new Map<string, ICapabilityDeclaration>();

    /** 插件 hash → 审计等级 */
    private auditLevels = new Map<string, CapabilityAuditLevel>();

    /** 结果补救注册表（按注册顺序调用） */
    private rescueRegistry = new Map<string, IResultRescueRegistration[]>();

    private windowManager: IWindowManager | null = null;

    public setWindowManager(windowManager: IWindowManager) {
        this.windowManager = windowManager;
    }

    /**
     * 登记一个插件的能力声明与审计等级。
     *
     * 插件加载/安装后调用。判定结果会缓存，插件能力不变就不重复判定。
     */
    public registerPlugin(input: {
        pluginName: string;
        pluginHash: string;
        instance: unknown;
        auditLevel: CapabilityAuditLevel;
        /** 是否允许对 critical 插件豁免（用户显式确认后） */
        criticalExempt?: boolean;
    }) {
        const declaration = parseCapabilityDeclaration(input.instance);
        const grants: IPluginCapabilityGrant["grants"] = {};
        const allCapabilities: PluginCapability[] = [
            "fs.read",
            "fs.write",
            "dialog.showOpenDialog",
            "resultRescue",
        ];
        for (const capability of allCapabilities) {
            const grant = decideCapabilityGrant({
                capability,
                declaration,
                auditLevel: input.auditLevel,
                criticalExempt: input.criticalExempt,
            });
            grants[capability] = {
                allowed: grant.allowed,
                tier: grant.tier,
                reason: grant.reason,
            };
        }
        this.declarations.set(input.pluginHash, declaration);
        this.auditLevels.set(input.pluginHash, input.auditLevel);
        this.grants.set(input.pluginHash, {
            pluginName: input.pluginName,
            pluginHash: input.pluginHash,
            declaration,
            grants,
            auditLevel: input.auditLevel,
        });
        logger.logInfo("[plugin][capability] 插件能力授权已登记", {
            name: input.pluginName,
            hash: input.pluginHash.slice(0, 12),
            auditLevel: input.auditLevel,
            manifest: summarizeCapabilityManifest(declaration),
            grants,
        });
    }

    /** 注销一个插件的全部授权（卸载 / 插件列表刷新时） */
    public unregisterPlugin(pluginHash: string) {
        this.grants.delete(pluginHash);
        this.declarations.delete(pluginHash);
        this.auditLevels.delete(pluginHash);
        this.rescueRegistry.delete(pluginHash);
    }

    /** 查询某插件某项能力是否已授权 */
    public isGranted(pluginHash: string, capability: PluginCapability): boolean {
        return this.grants.get(pluginHash)?.grants[capability]?.allowed === true;
    }

    /** 取某插件的授权快照（验收脚本与调试用） */
    public getGrant(pluginHash: string): IPluginCapabilityGrant | null {
        return this.grants.get(pluginHash) ?? null;
    }

    /** 取某插件的声明 */
    public getDeclaration(pluginHash: string): ICapabilityDeclaration {
        return this.declarations.get(pluginHash) ?? {};
    }

    /**
     * Tier 2：读文件。
     *
     * 判定全在 `decideFileAccess` 里；本方法只做 I/O 与错误归一。
     */
    public async readFile(
        pluginHash: string,
        filePath: string,
    ): Promise<IHostCapabilityResult<string>> {
        const gate = this.checkCapability(pluginHash, "fs.read");
        if (!gate.allowed) {
            return { ok: false, reason: gate.reason };
        }
        const declaration = this.getDeclaration(pluginHash);
        const decision = decideFileAccess({
            requestedPath: filePath,
            declaration,
            isWrite: false,
        });
        if (!decision.allowed) {
            logger.logInfo("[plugin][capability] 文件读取被拒", {
                hash: pluginHash.slice(0, 12),
                path: filePath,
                reason: decision.reason,
            });
            return { ok: false, reason: decision.reason };
        }
        try {
            const stat = await fs.stat(decision.resolvedPath);
            if (!stat.isFile()) {
                return { ok: false, reason: "目标不是文件" };
            }
            const sizeCheck = decideFileAccess({
                requestedPath: filePath,
                declaration,
                isWrite: false,
                size: stat.size,
            });
            if (!sizeCheck.allowed) {
                return { ok: false, reason: sizeCheck.reason };
            }
            const data = await fs.readFile(decision.resolvedPath, "utf-8");
            return { ok: true, data };
        } catch (e: any) {
            return { ok: false, reason: `读取失败：${e?.message ?? String(e)}` };
        }
    }

    /**
     * Tier 2：写文件。
     *
     * 写入前同样走边界 / 扩展名 / 大小判定。
     */
    public async writeFile(
        pluginHash: string,
        filePath: string,
        content: string,
    ): Promise<IHostCapabilityResult<null>> {
        const gate = this.checkCapability(pluginHash, "fs.write");
        if (!gate.allowed) {
            return { ok: false, reason: gate.reason };
        }
        const declaration = this.getDeclaration(pluginHash);
        const decision = decideFileAccess({
            requestedPath: filePath,
            declaration,
            isWrite: true,
        });
        if (!decision.allowed) {
            logger.logInfo("[plugin][capability] 文件写入被拒", {
                hash: pluginHash.slice(0, 12),
                path: filePath,
                reason: decision.reason,
            });
            return { ok: false, reason: decision.reason };
        }
        const text = String(content ?? "");
        const byteLength = Buffer.byteLength(text, "utf-8");
        const sizeCheck = decideFileAccess({
            requestedPath: filePath,
            declaration,
            isWrite: true,
            size: byteLength,
        });
        if (!sizeCheck.allowed) {
            return { ok: false, reason: sizeCheck.reason };
        }
        try {
            await fs.mkdir(path.dirname(decision.resolvedPath), { recursive: true });
            await fs.writeFile(decision.resolvedPath, text, "utf-8");
            return { ok: true, data: null };
        } catch (e: any) {
            return { ok: false, reason: `写入失败：${e?.message ?? String(e)}` };
        }
    }

    /**
     * Tier 3：文件选择对话框。
     *
     * 绑定主窗口；用户选中的路径会**自动加入该插件的授权根**，
     * 这样「用户亲手选的文件」才能被后续的 fs.read 读到。
     */
    public async showOpenDialog(
        pluginHash: string,
        options: IShowOpenDialogOptions = {},
    ): Promise<IHostCapabilityResult<string[]>> {
        const gate = this.checkCapability(pluginHash, "dialog.showOpenDialog");
        if (!gate.allowed) {
            return { ok: false, reason: gate.reason };
        }
        const win = this.windowManager?.getMainWindow?.();
        try {
            const result = win
                ? await dialog.showOpenDialog(win, {
                    title: options.title ?? "选择文件",
                    filters: options.filters,
                    properties: options.multiSelections
                        ? ["openFile", "multiSelections"]
                        : ["openFile"],
                })
                : await dialog.showOpenDialog({
                    title: options.title ?? "选择文件",
                    filters: options.filters,
                });
            const filePaths = (result as any)?.filePaths ?? [];
            if (filePaths.length) {
                this.grantSelectedPaths(pluginHash, filePaths);
            }
            return { ok: true, data: filePaths as string[] };
        } catch (e: any) {
            return {
                ok: false,
                reason: `文件选择失败：${e?.message ?? String(e)}`,
            };
        }
    }

    /**
     * 把用户选中的路径加入插件的授权根。
     *
     * 只加文件本身与其所在目录 —— 目录授予是必要的（歌单文件常有配套文件），
     * 但不能把用户主目录整个交出去。
     */
    private grantSelectedPaths(pluginHash: string, filePaths: string[]) {
        const declaration = this.getDeclaration(pluginHash);
        const roots = new Set(declaration.allowedRoots ?? []);
        for (const p of filePaths) {
            roots.add(path.resolve(p));
            roots.add(path.dirname(path.resolve(p)));
        }
        const next: ICapabilityDeclaration = {
            ...declaration,
            allowedRoots: [...roots],
        };
        this.declarations.set(pluginHash, next);
        const grant = this.grants.get(pluginHash);
        if (grant) {
            grant.declaration = next;
        }
        logger.logInfo("[plugin][capability] 用户选定路径已加入授权根", {
            hash: pluginHash.slice(0, 12),
            count: roots.size,
        });
    }

    /**
     * Tier 3：注册结果补救钩子。
     *
     * 替代 PlaylistOut 改写 `ipcMain._invokeHandlers` 的做法：
     * 插件只登记回调，**不接触 ipcMain**。
     */
    public registerResultRescue(
        pluginHash: string,
        registration: IResultRescueRegistration,
    ): IHostCapabilityResult<null> {
        const gate = this.checkCapability(pluginHash, "resultRescue");
        if (!gate.allowed) {
            return { ok: false, reason: gate.reason };
        }
        const list = this.rescueRegistry.get(pluginHash) ?? [];
        list.push(registration);
        this.rescueRegistry.set(pluginHash, list);
        return { ok: true, data: null };
    }

    /**
     * 执行结果补救链。
     *
     * 由 `callPluginMethod` 在拿到插件方法返回值后调用。
     * 按注册顺序依次调用，前一个的返回值作为后一个的输入。
     */
    public async applyResultRescue(input: {
        platform: string;
        method: string;
        args: unknown[];
        result: unknown;
    }): Promise<unknown> {
        let current = input.result;
        for (const [, list] of this.rescueRegistry) {
            for (const reg of list) {
                if (reg.platforms.length && !reg.platforms.includes(input.platform)) {
                    continue;
                }
                try {
                    const next = await reg.handler(input.method, input.args, current);
                    if (next !== undefined) {
                        current = next;
                    }
                } catch (e: any) {
                    logger.logError("[plugin][capability] 结果补救钩子异常", e, {
                        method: input.method,
                        platform: input.platform,
                    });
                }
            }
        }
        return current;
    }

    /**
     * 授权闸门：未登记的插件一律拒绝。
     *
     * 关键点：**未登记 = 未授权**，不是「默认放行」。
     * 这是 Broker 存在的主要价值 —— 老插件靠逃逸继续工作，
     * 但想走正路就必须先声明。
     */
    private checkCapability(
        pluginHash: string,
        capability: PluginCapability,
    ): { allowed: boolean; reason: string } {
        const grant = this.grants.get(pluginHash);
        if (!grant) {
            return {
                allowed: false,
                reason: `插件未登记能力声明（${capability}）`,
            };
        }
        const item = grant.grants[capability];
        if (!item?.allowed) {
            return {
                allowed: false,
                reason: item?.reason ?? `能力未授权（${capability}）`,
            };
        }
        return { allowed: true, reason: item.reason };
    }
}

/** 全局单例 */
const broker = new CapabilityBroker();

export default broker;
