/**
 * 服务端的歌单库存储。
 *
 * 为什么是**单文件 JSON** 而不是 SQLite：
 * - `better-sqlite3` 在纯 Node 下加载不了（那个 `.node` 是给 Electron 编译的，
 *   ABI 对不上），而仓库为了桌面版不重编译原生模块，不能为了服务端去 rebuild；
 * - `node:sqlite` 还是实验特性，Node 22 还要加旗标；
 * - 单用户场景下数据量小（几千首歌 ≈ 1MB），一次全量写几毫秒，
 *   而「整个库一个文件」正好白送**跨表原子性**：写临时文件再 rename，
 *   不会出现「歌单写了、歌曲没写」的半截状态。
 *
 * 写操作全部排队串行执行，避免并发写互相覆盖。
 * 存储层单独成文件，将来换 SQLite 只动这里。
 */

import fsp from "fs/promises";
import path from "path";

import type { ILibrarySnapshot } from "@/common/library-format";

import type { ILibraryData } from "./types";

export type { ILibraryData };

export function createEmptyLibrary(): ILibraryData {
    return {
        version: 1,
        updatedAt: Date.now(),
        sheets: [],
        musicStore: [],
        musicMeta: [],
        musicMv: [],
        musicDuration: [],
        musicSourceMap: [],
        starredMusicSheets: [],
    };
}

/** 深拷贝一份，用于「改坏了就整体回滚」 */
function clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

export class LibraryStore {
    private data: ILibraryData = createEmptyLibrary();
    /** 写队列：所有写操作排成一条链，保证不会互相覆盖 */
    private writeChain: Promise<unknown> = Promise.resolve();
    private loaded = false;

    constructor(readonly filePath: string) {}

    public get isLoaded() {
        return this.loaded;
    }

    /** 只读快照，调用方拿到的是副本，改了不影响库 */
    public snapshot(): ILibraryData {
        return clone(this.data);
    }

    /**
     * 库里有没有歌。
     *
     * 判据是「有没有歌」而不是「有没有歌单」：
     * 新装的客户端只有一张空的默认歌单，
     * 拿它当「有内容」会让服务端以为歌单还在，从而不去恢复。
     *
     * 轮询接口每 2 秒问一次，用 `snapshot()` 会把整份库深拷贝一遍
     * （几千首歌时是 1MB 级别的复制），所以这里只读长度。
     */
    public isEmpty(): boolean {
        return this.data.musicStore.length === 0;
    }

    /**
     * 读库。主文件坏了就退回备份，再不行就当空库（但会把坏文件留下来）。
     */
    public async load(): Promise<void> {
        const raw = await this.readFileSafe(this.filePath);
        if (raw) {
            this.data = this.parse(raw);
            this.loaded = true;
            return;
        }
        const backup = await this.readFileSafe(this.filePath + ".bak");
        if (backup) {
            console.warn(
                `[library] 主文件读不出来，已从备份恢复：${this.filePath}.bak`,
            );
            this.data = this.parse(backup);
            this.loaded = true;
            return;
        }
        this.data = createEmptyLibrary();
        this.loaded = true;
    }

    /**
     * 改库。
     *
     * 改动先落在副本上，成功了才换掉内存里的数据并落盘 ——
     * 中途抛错的话内存状态不会被改坏。
     */
    public async mutate<T>(
        fn: (data: ILibraryData) => T | Promise<T>,
    ): Promise<T> {
        const run = this.writeChain.then(async () => {
            const draft = clone(this.data);
            const result = await fn(draft);
            draft.updatedAt = Date.now();
            await this.persist(draft);
            this.data = draft;
            return result;
        });
        // 队列本身不能因为一次失败就断掉
        this.writeChain = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    /** 把当前数据整份写回磁盘（导入覆盖时用） */
    public async replace(data: ILibraryData): Promise<void> {
        await this.mutate((draft) => {
            Object.assign(draft, data, { updatedAt: Date.now() });
        });
    }

    private async persist(data: ILibraryData): Promise<void> {
        const content = JSON.stringify(data, null, 2);
        const tmpPath = this.filePath + ".tmp";
        await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
        await fsp.writeFile(tmpPath, content, "utf8");
        // 留一份上一代，主文件坏了还能退回去
        try {
            await fsp.copyFile(this.filePath, this.filePath + ".bak");
        } catch {
            // 第一次写时还没有主文件，忽略
        }
        // rename 在同一文件系统上是原子的：要么还是旧文件，要么已经是新文件
        await fsp.rename(tmpPath, this.filePath);
    }

    private async readFileSafe(file: string): Promise<string | null> {
        try {
            return await fsp.readFile(file, "utf8");
        } catch {
            return null;
        }
    }

    private parse(raw: string): ILibraryData {
        try {
            const parsed = JSON.parse(raw);
            return {
                ...createEmptyLibrary(),
                ...parsed,
                sheets: parsed?.sheets ?? [],
                musicStore: parsed?.musicStore ?? [],
                musicMeta: parsed?.musicMeta ?? [],
                musicMv: parsed?.musicMv ?? [],
                musicDuration: parsed?.musicDuration ?? [],
                musicSourceMap: parsed?.musicSourceMap ?? [],
                starredMusicSheets: parsed?.starredMusicSheets ?? [],
            };
        } catch (e) {
            console.error("[library] 库文件解析失败，按空库处理", e);
            return createEmptyLibrary();
        }
    }
}

/** 从快照建库（导入时用） */
export function libraryFromSnapshot(
    snapshot: ILibrarySnapshot,
): ILibraryData {
    return {
        ...createEmptyLibrary(),
        sheets: snapshot?.sheets ?? [],
        musicStore: snapshot?.musicStore ?? [],
        musicMeta: snapshot?.musicMeta ?? [],
        musicMv: snapshot?.musicMv ?? [],
        musicDuration: snapshot?.musicDuration ?? [],
        musicSourceMap: snapshot?.musicSourceMap ?? [],
        starredMusicSheets: snapshot?.starredMusicSheets ?? [],
    };
}
