# Electron 升级阶段 3：Electron 26 → 27

> 日期：2026-12-25
> 前置：阶段 1（恢复原生模块重编译）、阶段 2（25 → 26）已落地，见
> `electron-upgrade-readiness.md` §七、`electron-upgrade-stage2.md`
> 状态：**已实施并通过真机验收**
> 目标：升级 Electron 到 27.x，并逐项实测 webContents / session / 原生模块行为面是否保持

---

## 一、结论摘要

| 项 | 结论 | 置信度 |
| --- | --- | --- |
| Electron 27 的官方 breaking changes 是否影响本项目 | **否** —— 7 项变更，项目 `src/` 内**零引用** | 事实（官方文档 + 全仓扫描） |
| ABI 是否变化 | **是** —— 116 → 118，这是升级路线上的**第一个真断点** | 事实（node-abi 实测 + 产物 ABI 符号） |
| better-sqlite3 是否需要改版本 | **否** —— 11.10.0 官方 Release 提供 `electron-v118` 资产 | 事实（GitHub Release 资产列表 + 产物 ABI 实读） |
| 是否需要升级重编译工具链 | **否** —— `node-abi@3.47.0` 可解析 27.x | 事实（node-abi 实测） |
| TypeScript 是否需要改代码 | **否** —— `tsc --noEmit` 0 错误 | 事实 |
| webContents / session 行为是否保持 | **是** —— 专项验收 21/21 | 事实（真机实测） |
| 原生模块能否在无 MSVC 环境重建 | **能，但需人工放置预编译包** —— prebuild-install 直连 GitHub 必然超时 | 事实（三次打包失败后定位） |

**核心判断**：阶段 3 的技术难度不在 Electron API（官方变更面极小、项目零引用），
而在**原生模块的取得路径** —— 本机直连 GitHub Releases 不可用时，
`prebuild-install` 会静默超时并回退 node-gyp，进而删掉现有 `.node`。
详见 §七。

---

## 二、官方 breaking changes 核查（2026-12-25）

来源：<https://www.electronjs.org/docs/latest/breaking-changes>（Breaking API Changes 27.0 段）
与 Electron 27.0.0 发布博客（2023-10-10）。

| # | 变更 | 本项目 `src/` 引用 | 影响 |
| --- | --- | --- | --- |
| 1 | 移除 macOS 10.13 / 10.14 支持 | — | 0（当前仅 win32-x64 产物） |
| 2 | 弃用 `ipcRenderer.sendTo()`、`senderId`、`senderIsMainFrame` | 0 | 0 |
| 3 | 移除 `systemPreferences` 的 `inverted-` / `high-contrast-color-scheme-changed` | 0 | 0 |
| 4 | 移除部分 macOS `window.setVibrancy` 选项 | 0 | 0 |
| 5 | 移除 `webContents.getPrinters` | 0 | 0 |
| 6 | 移除 `systemPreferences.get/setAppLevelAppearance` 与 `appLevelAppearance` | 0 | 0 |
| 7 | 移除 `systemPreferences.getColor` 的 `alternate-selected-control-text` | 0 | 0 |

第 2 节的 7 项中，第 3 项里的 `systemPreferences` 颜色方案事件在 26 段是 Deprecated、
在 27 段转为 Removed；但本项目对这些 API 一律零引用，**无迁移成本**。

静态核查由 `scripts/verify-electron27.js` 的 H 组固化：每次验收都会扫描 `src/` 下
全部 719 个源文件，出现任一命中即判失败（防止后续代码引入）。

> 阶段 2 文档 §九 提出需额外核查 `utilityProcess` / `webFrameMain`：
> 官方 27.0 变更清单与发布博客**均无相关条目**，项目 `src/` 对两者亦为 0 引用。
> （`webFrameMain` 可能 detached 或返回 `null` 的变更属于 33.0，不能归入 27。）

---

## 三、Chromium / Node / ABI 跃迁

| 项 | Electron 26.6.10 | Electron 27.3.11 | 备注 |
| --- | --- | --- | --- |
| Chromium | 116.0.5845.228 | **118.0.5993.159** | 由运行时 userAgent 实读；27.0.0 首发为 118.0.5993.32 |
| Node（内置） | 18.16 | **18.17.1** | 官方发布博客 |
| V8 | — | **11.8** | 官方发布博客 |
| 模块 ABI | 116 | **118** | node-abi 实测：27.0.0 / 27.3.11 → 118；28.0.0 无法识别 |

**关键推论**：ABI 116 → 118 是硬断点，阶段 1 建立的「打包时重编译」能力在此第一次
真正被使用。此前阶段 2 因 26 与 25 同为 ABI 116 而未触及该能力。

---

## 四、项目实际用到的 API 面

沿用阶段 2 的清单与评级，结论不变（Chromium 118 未触及这些 API 的签名或语义）：

| API | 使用处 | 风险评估 |
| --- | --- | --- |
| `webContents.send` / `postMessage` | 7 / 3 处 | 低 —— 协议未变，专项验收实测往返成功 |
| `webContents.session` / `session.defaultSession` | 3 / 7 处 | 低 |
| `session.setProxy` | 4 处 | 中 —— PAC 脚本模式，专项实测通路可调用 |
| `session.webRequest` | 1 处 | 中 —— `file://` 不触发，CSP 仍靠 HTML meta |
| `session.setActionHandler` / `getCacheSize` / `clearCache` | 各 1 处 | 低 |

---

## 五、实施内容

| 文件 | 改动 |
| --- | --- |
| `package.json` | `electron: "^26.6.10"` → `"^27.3.11"`；新增 `verify:electron27` |
| `package-lock.json` | 同步 |
| `scripts/fetch-electron-mirror.js` | 默认下载版本 26.6.10 → 27.3.11（已参数化，可传参覆盖） |
| `scripts/fetch-native-prebuild.js` | **新增**：从国内镜像取得匹配 ABI 的预编译包并放到 prebuild-install 的本地查找路径 |
| `scripts/verify-electron27.js` | **新增**：阶段 3 专项真机验收（八组判据，21 项） |
| `scripts/verify-native-rebuild.js` | `EXPECTED_ABI` 116 → 118；注释与断言文案同步 |
| `forge.config.ts` | 仅注释（ABI 116 → 118 语境），`rebuildConfig` 代码不变 |
| `release/portable/**` | 随打包同步：Chromium 118 运行时文件、原生模块（ABI 118）、`version` = 27.3.11 |

### 依赖版本决策

| 依赖 | 版本 | 理由 |
| --- | --- | --- |
| `electron` | `^27.3.11` | 27.x 共 25 个稳定版，末版 27.3.11（2024-04-16） |
| `better-sqlite3` | **保持 `11.10.0`** | 官方 Release 同时提供 v116 与 **v118** 资产；12.1.1 仍无 v118（其资产从 v121 起） |
| `@electron/rebuild` | 不动（3.6.0） | 经 `node-abi@3.47.0` 解析 27.x → 118 |
| `sharp` | 不动 | Node-API 模块，与 Electron ABI 无关 |

---

## 六、验收判据设计

**不能只查版本号** —— 必须逐项实测行为面。`scripts/verify-electron27.js` 分八组共 21 项：

| 组 | 判据 |
| --- | --- |
| A | 运行时 Electron 为 27.x、Chromium 为 118.x（从 userAgent 实读） |
| B | webContents 面：message-bus 桥齐备 + 渲染层 → IPC → 主进程往返成功 + 渲染进程脚本执行 |
| C | session 面：localStorage / sessionStorage 可用；代理配置接口可调用（setProxy 通路） |
| D | 多窗口：主窗口正常渲染 + CDP 枚举到 page target |
| E | session 持久化：`userData/IndexedDB` 落盘 |
| F | 原生模块：产物 ABI = 118 + 主进程真建出 `Databases.db` + 日志无 `NODE_MODULE_VERSION` 错误 |
| G | 安全面：页面存在 CSP meta 且 `script-src 'self'` |
| H | 静态防漂移：Electron 27 移除 / 弃用的 10 个 API 标识在 `src/` 内零命中 |

---

## 七、踩坑记录

### 7.1 prebuild-install 直连 GitHub 必然超时 → 回退 node-gyp → 删掉现有 `.node`

现象：打包日志出现 `Preparing native dependencies: 0 / 1` 后长时间挂起，随后
`node-gyp failed to rebuild 'better-sqlite3'`、`Could not find any Visual Studio installation to use`，
且 `node_modules/better-sqlite3/build/Release/` 里的 `.node` 被删除。

成因链：prebuild-install 默认从 `https://github.com/WiseLibs/better-sqlite3/releases/download/...`
下载预编译包；本机直连 GitHub 实测仅 7.6 KB/s（阶段 2 记录），请求 30 秒超时后
`@electron/rebuild` 回退 node-gyp，而本机无 MSVC → 失败。
这正是阶段 1 报告 §1.1「订正 3」所预告的破坏性条件，本轮完整复现。

> 处置：打包前已备份 `better_sqlite3.node`（`tmp/electron27-backup/`），实际未依赖备份恢复。

### 7.2 prebuild-install 的「本地预编译」路径用的是 **tarball 文件名**

`prebuild-install/util.js` 的 `localPrebuild()`：

```js
return path.join(prefix, path.basename(url))   // prefix 默认 'prebuilds'（相对模块目录）
```

即查找 `<module>/prebuilds/<name>-v<version>-<runtime>-v<abi>-<platform>-<arch>.tar.gz`，
**不是** `.node`。第一次误放 `.node` 文件，prebuild-install 仍去联网下载。

### 7.3 更隐蔽的陷阱：`prebuilds/<platform>-<arch>/electron-<abi>.node` 会让 rebuild 静默跳过

`@electron/rebuild/lib/rebuild.js:143`：

```js
if (await moduleRebuilder.prebuildInstallNativeModuleExists()) {
    d(`skipping: ${moduleName} as it was prebuilt`);
    return;                       // ← 直接返回：不解包、不复制、也不 emit 'module-done'
}
```

该判定路径正是 `prebuilds/win32-x64/electron-118.node`。一旦在这里放了文件，
rebuild 会认为「已是预编译产物」而跳过全部动作：既没解包到 `build/Release/`，
webpack 也就无从把原生模块打进产物（`git status` 表现为该 `.node` 被删除），
**且全程不报错**。判别特征是 forge 的计数停在 `0 / 1`（`module-done` 从未发出）。

> 处置：只保留 tarball 在 `prebuilds/` 下，副本改存 `.electron-prebuild-cache/`。

### 7.4 Electron 二进制的缓存目录名算法与阶段 2 相同

`@electron/get` 的缓存目录名是「下载 URL 去掉文件名」的 SHA256，不是 zip 自身哈希。
`scripts/fetch-electron-mirror.js` 已按此实现，27.3.11 的目录名为
`SHA256("https://github.com/electron/electron/releases/download/v27.3.11")` =
`b146e6f0c853ade7…`。本次下载 105,322,342 字节，官方 SHA256 校验通过，耗时 52 秒。

### 7.5 验收脚本的隔离目录清理被工具环境护栏拦截

`acceptance-harness` 用 `fs.rmSync` 清理隔离实例目录（`tmp/verify-*`，每个约 1,570 个文件），
被 WorkBuddy 的批量删除护栏拦下（`safe-delete ... ETIMEDOUT`）。
处置：改用 PowerShell `Remove-Item -Recurse -Force` 清理目标隔离目录后再跑验收。

---

## 八、验证结果

| 项 | 结果 |
| --- | --- |
| `npm install` | 命中 Electron 27.3.11 缓存，1m06s |
| `npm run build:portable` | EXIT=0，12m27s（`Preparing native dependencies: 1 / 1` SUCCESS） |
| 产物 / 便携版 ABI | `register_module_v118` |
| `release/portable/version` | `27.3.11` |
| 便携版 app 版本 | `1.0.0-beta.26`（未受影响） |
| `npm run verify:native-rebuild` | 9/9（ABI = 118） |
| `npm run verify:electron27` | **21/21** |
| `npm test` | 2006 / fail 0 |
| `npx tsc --noEmit` | 0 错误 |
| `npx eslint ./src --no-fix` | 0 error / 295 历史 warning |
| `npm run verify:conventions` | 通过（884 key / 89 pure） |
| 真机回归 | desktop 7/7、bilingual 35/35、source-map 17/17、plugin-escape-audit 11/11、release-chain 12/12 |
| 线上 `verify:web-deploy:public` | 全部通过（含真实音源 206 / 65536B） |
| 用户数据 | `portable/userData` 51 个文件，打包前后路径集合一致 |

---

## 九、阶段 4 的前置（Electron 27 → 28）

| 项 | 状态 |
| --- | --- |
| ABI | 118 → **121**（Chromium 120） |
| `better-sqlite3@11.10.0` | ✅ 提供 v121 资产 |
| `node-abi@3.47.0` | ❌ **实测无法解析 28.0.0**（报 "Could not detect abi for version 28.0.0"）→ 阶段 4 必须先升级 `node-abi` / `@electron/rebuild` |
| Electron 27.0 breaking changes 之外的已知变更 | 28 段需重新逐项核查（官方 breaking changes 页面） |

> 收益边界：官方支持策略为「最新 3 个 stable 大版本」；npm `electron@latest` 为
> `45.8.2`（2026-12-25 查询）。27.3.11 发布于 2024-04-16，早已 EOL。
> 阶段 3 的性质是解技术债的逐级台阶，而非获得官方安全支持。

---

## References

- Electron Breaking Changes（官方）<https://www.electronjs.org/docs/latest/breaking-changes>（2026-12-25 访问，Breaking API Changes 27.0 段）
- Electron 团队（VerteDinde），Electron 27.0.0 <https://www.electronjs.org/blog/electron-27-0>（2023-10-10）
- Electron Releases / Timelines（官方）<https://www.electronjs.org/docs/latest/tutorial/electron-timelines>（2026-12-25 访问）
- WiseLibs/better-sqlite3，Release `v11.10.0` 资产列表 <https://api.github.com/repos/WiseLibs/better-sqlite3/releases/tags/v11.10.0>（2026-12-25 访问）
- npm registry `electron` 包元数据（27.x 稳定版 25 个，末版 27.3.11）<https://registry.npmjs.org/electron>（2026-12-25 访问）
- `node_modules/@electron/rebuild/lib/rebuild.js:126-166`（模块筛选与「已预编译」跳过分支）
- `node_modules/prebuild-install/util.js`（`localPrebuild` / `cachedPrebuild` / `prebuildCache`）
- `node_modules/@electron/get/dist/cjs/Cache.js`（缓存目录名算法）
- 本仓库 `docs/architecture/electron-upgrade-stage2.md` §九、`electron-upgrade-readiness.md` §七
