import type { ForgeConfig } from "@electron-forge/shared-types";
import { MakerZIP } from "@electron-forge/maker-zip";
import { MakerDeb } from "@electron-forge/maker-deb";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { WebpackPlugin } from "@electron-forge/plugin-webpack";

import { mainConfig } from "./config/webpack.main.config";
import { rendererConfig } from "./config/webpack.renderer.config";
import path from "path";

const config: ForgeConfig = {
  packagerConfig: {
    appBundleId: "fun.upup.musicfree",
    icon: path.resolve(__dirname, "res/logo"),
    // exe 名保持 MusicFree：更新器资产命名与覆盖安装都依赖它
    executableName: "MusicFree",
    extraResource: [path.resolve(__dirname, "res")],
    protocols: [
      {
        // 显示名用新品牌，scheme 保持 musicfree 不变（外部链接依赖）
        name: "ElegantMusic",
        schemes: ["musicfree"],
      },
    ],
  },
  /**
   * 原生模块重编译范围。
   *
   * 2026-12-24（Electron 升级阶段 1）：从 `onlyModules: []` 改为只重编译 better-sqlite3。
   *
   * - 改之前：空数组 = 跳过全部重编译，better-sqlite3 沿用与旧 Electron 绑死的二进制，
   *   升级 Electron 即崩（歌单库 / 备份 / 本地音乐三条链路）。
   * - 改之后：打包时由 @electron/rebuild 自动走 prebuild-install 路径，
   *   下载与目标 Electron 版本 ABI 匹配的预编译包（Electron 27.3.11 = ABI 118）。
   *   预编译包存在时**不进 node-gyp**，因此本机无需 MSVC C++ 工具链。
   *
   * 版本约束：better-sqlite3 必须锁在带 `electron-v118` 资产的版本上。
   *   - 12.1.1 的 Electron 预编译包从 v121 起，**无 v118** → 会 fallback 到 node-gyp → 本机缺 MSVC 会失败；
   *   - 11.10.0 提供 v116/v118/v119/v121…，且无 engines 限制，可覆盖 Electron 25~27+。
   *
   * sharp 是 Node-API 模块（napi_versions:[7]），与 Electron ABI 无关，无需重编译。
   */
  rebuildConfig: { onlyModules: ["better-sqlite3"] },
  makers: [
    // new MakerSquirrel({
    //   exe: "MusicFree",
    //   setupIcon: path.resolve(__dirname, "resources/logo.ico"),
    //   setupMsi: "MusicFreeInstaller",
    // }),
    new MakerZIP({}, ["darwin"]),
    new MakerDMG(
      {
        // background
        format: "ULFO",
      },
      ["darwin"]
    ),
    // new MakerRpm({}),
    new MakerDeb({
      options: {
        name: "MusicFree",
        bin: "MusicFree",
        mimeType: ["x-scheme-handler/musicfree"],
      },
    }),
  ],
  plugins: [
    new WebpackPlugin({
      devContentSecurityPolicy: `default-src * self blob: data: gap: file:; style-src * self 'unsafe-inline' blob: data: gap: file:; script-src * 'self' 'unsafe-eval' 'unsafe-inline' blob: data: gap: file:; object-src * 'self' blob: data: gap:; img-src * self 'unsafe-inline' blob: data: gap: file:; connect-src self * 'unsafe-inline' blob: data: gap:; frame-src * self blob: data: gap:;`,
      mainConfig,
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: "./src/renderer/document/index.html",
            js: "./src/renderer/document/index.tsx",
            name: "main_window",
            preload: {
              js: "./src/preload/index.ts",
            },
          },
          {
            html: "./src/renderer-lrc/document/index.html",
            js: "./src/renderer-lrc/document/index.tsx",
            name: "lrc_window",
            preload: {
              js: "./src/preload/extension.ts",
            },
          },
          {
            html: "./src/renderer-minimode/document/index.html",
            js: "./src/renderer-minimode/document/index.tsx",
            name: "minimode_window",
            preload: {
              js: "./src/preload/extension.ts",
            },
          },
          {
            html: "./src/renderer-visualization/document/index.html",
            js: "./src/renderer-visualization/document/index.tsx",
            name: "visualization_window",
            preload: {
              js: "./src/preload/visualization.ts",
            },
          },
          /** webworkers */
          {
            js: "./src/webworkers/downloader.ts",
            name: "worker_downloader",
            nodeIntegration: true,
          },
          {
            js: "./src/webworkers/local-file-watcher.ts",
            name: "local_file_watcher",
            nodeIntegration: true,
          },
          {
            js: "./src/webworkers/db-worker.ts",
            name: "db",
            nodeIntegration: true,
          }
        ],
      },
    }),
    {
      name: "@timfish/forge-externals-plugin",
      config: {
        externals: ["sharp"],
        includeDeps: true,
      },
    },
  ],
};

export default config;
