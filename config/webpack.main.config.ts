import type { Configuration } from "webpack";
import path from "path";

import { rules } from "./webpack.rules";

export const mainConfig: Configuration = {
  /**
   * This is the main entry point for your application, it's the first file
   * that runs in the main process.
   *
   * 2026-12-28（D 阶段 M1）：新增 `plugin-host` 独立 entry。
   *
   * 为什么必须独立成 bundle：
   *   `utilityProcess.fork` 会用 Node 加载被指定的文件，它必须是**独立可执行**的入口。
   *   若复用主进程 bundle，子进程会把整个主进程代码（窗口管理、托盘、IPC 注册…）
   *   在子进程里再跑一遍 —— 既浪费内存，又会把主进程的模块加载器带进子进程，
   *   隔离就白做了。
   *
   * 产物位置：`.webpack/main/plugin-host.js`（与 `index.js` 同级）。
   * 运行时定位见 `src/shared/plugin-manager/main/plugin-process-manager.ts` 的
   * `resolveEntryPath()`。
   */
  entry: {
    index: "./src/main/index.ts",
    "plugin-host": "./src/shared/plugin-manager/main/plugin-host-entry.ts",
  },
  // Put your normal webpack config below here
  module: {
    rules,
  },
  resolve: {
    extensions: [".js", ".ts", ".jsx", ".tsx", ".css", ".json", '.node'],
    alias: {
      "@": path.join(__dirname, "../src"),
      "@main": path.join(__dirname, "../src/main"),
      "@native": path.join(__dirname, "../src/main/native_modules"),
      "@shared": path.join(__dirname, "../src/shared")
    },
  },
  output: {
    // 多 entry 时必须用 [name].js，否则两个入口会写同一个文件。
    // forge 的 webpack 插件默认把 output.path 定为 `.webpack/main`，
    // 这里只覆盖 filename，path 保持默认。
    filename: "[name].js",
  },
  externals: ['sharp']
};
