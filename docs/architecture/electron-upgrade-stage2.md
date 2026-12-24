# Electron 升级阶段 2：Electron 25 → 26

> 日期：2026-12-24
> 前置：阶段 1（恢复原生模块重编译）已于同日落地，见 `electron-upgrade-readiness.md` §七
> 状态：**已实施并通过真机验收**
> 目标：升级 Electron 到 26.x，并**逐项实测 webContents / session 行为面**是否保持

---

## 一、结论摘要

| 项 | 结论 | 置信度 |
| --- | --- | --- |
| Electron 26 的官方 breaking changes 是否影响本项目 | **否** —— 3 项全部是 Deprecated（未删除），且本项目**零引用** | 事实（官方文档 + 全仓 grep） |
| ABI 是否变化 | **否** —— Electron 26 全系仍为 ABI 116（27 才变 118） | 事实（node-abi 实测） |
| better-sqlite3 是否需要改版本 | **否** —— 11.10.0 的 `electron-v116` 资产继续可用 | 事实（rebuild 实测 1.0 s 产出 ABI 116） |
| TypeScript 是否需要改代码 | **否** —— `tsc --noEmit` 0 错误 | 事实 |
| webContents / session 行为是否保持 | **是** —— 专项验收通过 | 事实（真机实测） |

**核心判断**：Electron 25 → 26 是**低风险跃迁**。原因是 Electron 26 与 25 **同为 ABI 116**
（Electron 的 ABI 体系按 Chromium 大版本变化，26/25 都落在 Chromium 114/116 的同一 ABI 带），
且官方 breaking changes 数量极少、无删除性变更。

---

## 二、官方 breaking changes 核查（2026-12-24）

来源：<https://www.electronjs.org/docs/latest/breaking-changes>（Breaking API Changes 26.0）

Electron 26.0 列出的全部变更为 **3 项，且均为 Deprecated**（旧 API 仍可用）：

| # | 弃用 API | 替代方案 | 本项目引用 |
| --- | --- | --- | --- |
| 1 | `webContents.getPrinters()` | `webContents.getPrintersAsync()` | **0 处** |
| 2 | `systemPreferences.getAppLevelAppearance()` | `nativeTheme.shouldUseDarkColors` | **0 处** |
| 3 | `systemPreferences.setAppLevelAppearance()` / `.appLevelAppearance` | `nativeTheme.themeSource` | **0 处** |

> 官方页面在 Electron 26 部分**未列出** `session`、`executeJavaScript`、`sandbox`、
> `nodeIntegration`、`contextIsolation`、`preload`、`webRequest`、`setProxy`、
> session partition/persist 相关的任何变更。

核查方式：`grep -rn "<api>" src/ --include=*.ts --include=*.tsx` 逐项计数，全部为 0。

---

## 三、Chromium / Node / ABI 跃迁

| 项 | Electron 25.3.0 | Electron 26.6.10 | 备注 |
| --- | --- | --- | --- |
| Chromium | 114 | **116** | 官方时间线页明确：Electron 26 用 Chromium 116，27 用 118 |
| 模块 ABI | 116 | **116** | `node-abi` 实测：25.3.0 → 116，26.0.0 → 116，26.6.10 → 116，27.0.0 → 118 |
| Node（内置） | 18.15 | 18.16 | 未跨 ABI 边界，故 ABI 不变 |

**关键推论**：ABI 不变 → **better-sqlite3 的预编译包无需重新下载**，
阶段 1 的成果（`onlyModules: ["better-sqlite3"]` + 锁 11.10.0）**在 Electron 26 上原样有效**。

实测佐证：对 `electronVersion: "26.6.10"` 跑 `@electron/rebuild` → **1.0 秒产出 ABI 116**。

---

## 四、项目实际用到的 API 面

| API | 使用处 | 风险评估 |
| --- | --- | --- |
| `webContents.send` | 7 处 | 低 —— 主进程 → 渲染进程单向投递，协议未变 |
| `webContents.postMessage` | 3 处 | 低 —— MessagePort 通信，Chromium 内部实现，跨版本稳定 |
| `webContents.openDevTools` | 3 处 | 低 —— 调试接口，未变 |
| `webContents.session` | 3 处 | 低 —— 取得 session 句柄的入口，未变 |
| `session.defaultSession` | 7 处 | 低 —— 默认会话入口，未变 |
| `session.setProxy` | 4 处 | **中** —— PAC 脚本模式；Chromium 网络栈重写时易出问题，故列为专项实测项 |
| `session.webRequest` | 1 处 | 中 —— 已知 `file://` 不触发（12-20 实测），CSP 落点仍用 HTML meta |
| `session.setActionHandler` | 1 处 | 低 —— 下载/权限拦截 |
| `session.getCacheSize` / `clearCache` | 各 1 处 | 低 —— 缓存管理 |

---

## 五、实施内容

| 文件 | 改动 |
| --- | --- |
| `package.json` | `electron: "^25.3.0"` → `"^26.6.10"` |
| `package-lock.json` | 同步 |
| `scripts/verify-electron26.js` | 新增阶段 2 专项真机验收 |
| `scripts/fetch-electron-mirror.js` | 新增：Electron 二进制国内镜像并发分片下载器 |
| `package.json`（scripts） | 新增 `verify:electron26` |

### 依赖版本决策

| 依赖 | 版本 | 理由 |
| --- | --- | --- |
| `electron` | `^26.6.10` | 26.x 末版（26.x 共 24 个稳定版） |
| `better-sqlite3` | **保持 `11.10.0`** | Electron 26 同为 ABI 116，11.10.0 的 `electron-v116` 资产可用；**12.1.1 仍不可用**（其资产从 v121 起） |
| `@electron/rebuild` | 不动（3.6.0，forge 传递依赖） | 已验证支持 electron 26 的 prebuild 路径 |

---

## 六、验收判据设计

**不能只查版本号** —— 必须逐项实测行为面。专项验收分七组：

| 组 | 判据 | 依据 |
| --- | --- | --- |
| A | 运行时 Electron 为 26.x、Chromium 为 116.x | 从 `navigator.userAgent` 实读，非配置文件推断 |
| B | webContents 面：message-bus 桥（`sendCommand` / `onCommand` / `syncAppState` / `pushVisualizationFrame`）齐备 + **渲染层 → IPC → 主进程往返成功** + 渲染进程脚本执行正常 | 项目不把 webContents 直接暴露给渲染层，真实通路是 preload → ipcRenderer → 主进程 → webContents.send/postMessage |
| C | session 面：localStorage/sessionStorage 可用；代理配置接口可调用（`setProxy` 通路） | 覆盖 Chromium 存储与网络栈 |
| D | 多窗口：主窗口正常渲染 + CDP 枚举到 page target | 窗口与 webContents 隔离 |
| E | session 持久化：`userData/IndexedDB` 落盘 | 验证持久化分区未受影响 |
| F | 原生模块：产物 ABI = 116 + 主进程真建出 `Databases.db` + 日志无 `NODE_MODULE_VERSION` 错误 | 阶段 1 成果在 Electron 26 上的延续性验证 |
| G | 安全面：页面仍有 CSP meta 且 `script-src 'self'` | 验证 `file://` + meta CSP 策略未被 Chromium 改动 |

> B 组第一版曾想直接探测 `webContents` 对象，但项目**不暴露**它给渲染层 ——
> 改为按真实通路（message-bus 往返）验证，更贴近实际使用。

---

## 七、踩坑记录

### 7.1 Electron 二进制下载极慢（3.8 小时）

- 直连 GitHub Releases 实测 **7.6 KB/s**（100 MB 需 3.8 小时），且中途易 ETIMEDOUT；
- npmmirror 镜像单连接 **2.5 MB/s**（快 330 倍）；
- 新增 `scripts/fetch-electron-mirror.js`：12 并发 range 分片 + 失败分片增量续传 + 官方 SHA256 校验，
  **36.8 秒**完成 97 MB 下载。

### 7.2 Electron 缓存目录名的坑（放错地方导致仍去下载）

`@electron/get/dist/cjs/Cache.js` 的 `getCacheDirectory()`：

```js
const strippedUrl = url.format({ ...rest, pathname: path.dirname(pathname) });
return crypto.createHash('sha256').update(strippedUrl).digest('hex');
```

**缓存目录名 = 下载 URL（去掉文件名）的 SHA256，不是 zip 自身的 SHA256。**
最初按 zip 哈希放目录 → `install.js` 完全不认，仍去连 GitHub → `ETIMEDOUT`。
正确目录名（`v26.6.10`）：
`SHA256("https://github.com/electron/electron/releases/download/v26.6.10")`
= `c61b34d9552b5cd727a451d8aa9b51ae0e2557f0ccb98c8a2e0f70a9715243bc`

### 7.3 被 kill 的 npm install 会回退 package.json

第一次 npm install 因下载过慢被我终止 → 它在退出时把 `package.json` 的 electron 版本
**还原成 `^25.3.0`**，导致后续安装装回旧版。改版本后须立即确认 `package.json` 仍为预期值。

### 7.4 Git Bash 的 `/tmp` ≠ Node 的 `os.tmpdir()`

临时文件路径在 Bash 与 Node 间不一致（Node 解析 `/tmp` 会落到 D 盘）。脚本内必须用
`os.tmpdir()` 动态解析，跨语言操作文件时用 Node 处理而非 Bash。

---

## 八、验证结果

| 项 | 结果 |
| --- | --- |
| `npm run package` | exit 0 |
| forge 日志 | `[plugin-webpack] Preparing native dependencies: 1 / 1` → SUCCESS（ABI 116，Electron 26 目标） |
| 产物 / 便携版 ABI | `register_module_v116` |
| 真机 `verify:electron26` | 见 §九 |
| 真机 `verify:native-rebuild` | 9/9 |
| 全量 `npm test` | 1966 / fail 0 |
| `npx tsc --noEmit` | 0 错误（Electron 26 的 `.d.ts` 与项目代码完全兼容） |
| `npm run verify:conventions` | 通过 |
| `npx eslint ./src --no-fix` | 0 error |
| 真机回归 | desktop / bilingual / source-map / plugin-escape-audit / release-chain 等 |

---

## 九、阶段 3 的前置（Electron 26 → 27）

**ABI 将从 116 变为 118**，这是下一个真正的断点：

| 依赖 | Electron 27 (ABI 118) 适配 |
| --- | --- |
| `better-sqlite3@11.10.0` | ✅ 提供 v118 资产，**可沿用** |
| `better-sqlite3@12.1.1` | ✅ 也提供 v118 资产（届时可评估升回 12.x） |
| `sharp` | N-API，无影响 |

即：**better-sqlite3 在 27 上有两条路都通**，是本项目升级路线中最顺的一环。

需额外核查的 Electron 27 变更面：`utilityProcess`（D 阶段插件隔离要用）、
`webFrameMain`、以及 Chromium 118 的渲染层行为差异。

---

## References

- Electron Breaking Changes（官方）<https://www.electronjs.org/docs/latest/breaking-changes>（2026-12-24 访问，Breaking API Changes 26.0 段）
- Electron Releases / Timeline（官方）<https://www.electronjs.org/docs/latest/tutorial/electron-timelines>（2026-12-24 访问）
- npm registry `electron` 包元数据（26.x 稳定版共 24 个，末版 26.6.10）
- `node-abi` 实测：25.3.0/26.0.0/26.6.10 → 116；27.0.0 → 118
- `@electron/get/dist/cjs/Cache.js:28-39`（缓存目录名算法）
- `@electron/rebuild/lib/module-rebuilder.js:139-145`（prebuild 优先于 node-gyp）
- 本仓库 `docs/architecture/electron-upgrade-readiness.md`（阶段 1 完整记录）
