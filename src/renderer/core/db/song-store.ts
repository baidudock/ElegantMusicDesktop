/**
 * song-store 的默认实现（桌面版：本地 IndexedDB）。
 *
 * Web 版构建时这个路径会被 alias 到 `song-store-http.ts`（服务端存储）。
 *
 * 扩展名 `.ts` 不能省：`node:test` 用 ESM 严格解析，
 * 写成 `"./song-store-dexie"` 会报 "Cannot find module"，
 * 连带把 play-stats 的装配层测试整组 cancelled
 * （进而让 `npm test` 退出码为 1，阻塞发版阶段 0）。
 */
import songStore from "./song-store-dexie.ts";

export * from "./song-store-types.ts";
export default songStore;
