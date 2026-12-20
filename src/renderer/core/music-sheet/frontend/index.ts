/**
 * 歌单前端的统一出口。
 *
 * 扩展名 `.ts` 不能省：`node:test` 用 ESM 严格解析，
 * 写成 `"./index.old"` 会报 "Cannot find module ...index.old"，
 * 连带把 play-stats 的装配层测试整组 cancelled（进而让 `npm test` 退出码为 1，
 * 阻塞发版阶段 0）。webpack 侧两种写法都能解析，写全了更保险。
 */
export * from "./index.old.ts";
