# 插件执行边界收口 · D 阶段架构方案（进程隔离 + 受限能力通道）

> 状态：**方案设计（未实施）**
> 编制日期：2026-12-23
> 依据：`docs/review-2026-12-16.md` §1.1、`docs/architecture/plugin-escape-audit.md`、
> `src/shared/plugin-manager/main/{plugin.ts,plugin-methods.ts,index.ts}`、用户便携版 12 个插件源码实测

---

## 0. 结论摘要

**D 阶段是插件执行边界收口的唯一根本解法，但其真实耦合面显著大于 12-16 审视文档的估计。**

核心判断（基于 2026-12-23 实测，事实）：

1. 插件当前在**主进程**经 `Function()` 执行（`plugin.ts:131`），白名单 `_require` 仅覆盖 10 个包；
2. **PlaylistOut 官方插件不是「可能被攻击」，而是已在主动逃逸**，且逃逸范围不止 `fs`：
   它同时获取 `electron.ipcMain`、`BrowserWindow`、`app`，
   **改写主进程 IPC handler 并向下游渲染窗口注入脚本**；
3. 因此 D 阶段不能只做「受限 fs 通道」，必须同时把 PlaylistOut 正在自行实现的三类宿主能力
   （本地文件读写 / 文件选择 / 结果补救钩子）**收编为应用正式 API**，否则无法迁移该插件；
4. 建议采用 **M0 → M1 → M2 三里程碑渐进迁移**，每步独立可验收；M2 完成后方可移除主进程 `Function()`。

**与 Electron 升级的关系**：本方案不依赖 MSVC / Electron 升级，可并行推进；
但 Electron 升级会改变 `utilityProcess` 与打包结构，M1 落地后须一并回归。

---

## 1. 现状基线（2026-12-23 实测）

### 1.1 执行点与能力面

| 项 | 现状 | 位置 |
| --- | --- | --- |
| 代码执行 | `Function('use strict'; return function(require, __musicfree_require, module, exports, console, env, process) { ... })()` | `plugin.ts:131` |
| 白名单包 | `cheerio` / `crypto-js` / `axios` / `dayjs` / `big-integer` / `qs` / `he` / `@react-native-cookies/cookies` / `webdav` / `musicfree/storage` | `plugin.ts:30-41` |
| 环境变量 | `getUserVariables` / `os` / `appVersion` / `lang` / `webServerPort` / `getSourceHealth` | `plugin.ts:102-128` |
| 插件方法面 | 20 个异步方法（`search` / `getMediaSource` / `getLyric` / `importMusicSheet` / `getTopLists` / …） | `plugin-methods.ts` |
| 调用链 | 渲染层 → `@shared/plugin-manager/call-plugin-method` → `PluginManager.callPluginMethod` → `PluginMethods.<method>` → `Plugin.instance.<method>` | `main/index.ts:211` |
| 权限白名单 | `src/main/permission/` **对插件无效**（插件在主进程，不经渲染层权限检查） | `docs/review-2026-12-16.md` §1.1 |

### 1.2 前三阶段已完成的边界

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| A | 下载链路 HTTPS 强制、证书校验、30s 超时、10MB 上限 | ✅ 12-17 完成 |
| B | SHA256 代码指纹展示 + 安装审计日志 | ✅ 12-17 完成 |
| B+ | 逃逸特征静态审计（`escape-audit.pure.ts`，9 规则）+ 安装告知 | ✅ 12-23 完成（`3f4d2497`） |
| C | 发布者签名或清单 SHA256 期望值准入 | ❌ 未做 |
| D | 执行迁出主进程 + RPC 白名单能力面 | ❌ 本文档方案 |

### 1.3 PlaylistOut 逃逸链实证

用户便携版 12 个插件全量审计（2026-12-23，规则见 `escape-audit.pure.ts`）：
**仅 PlaylistOut 命中 `critical`（6 条规则），其余 11 个 `clean`**。
其 12-23 更新后的文件（`XvJn9Q5p2N0KGwQorR0sj.js`，116 KB）仍保留完整逃逸链：

| 逃逸手法 | 源码位置 | 取得的能力 |
| --- | --- | --- |
| `new Function('return typeof process !== "undefined" ? process : null')()` | L37 / L134 | 真实 `process` |
| `realProcess.mainModule.require('fs')` / `Module._load('fs')` | L81 / L136 | 真实 `fs`（`readFileSync` / `writeFileSync` / `existsSync`） |
| `new Function('specifier', 'return import(specifier)')` | L75 | 原生 ESM `import('module')` / `import('fs')` / `import('electron')` |
| `electron.ipcMain._invokeHandlers` 改写 | L537-560 | 包裹 `@shared/plugin-manager/call-plugin-method` 实现结果补救 |
| `electron.BrowserWindow.getAllWindows()` + `webContents.executeJavaScript` + `app.on('browser-window-created')` | L575-610 | 向所有宿主窗口注入文件选择器脚本 |

**结论**：这不是「给一个受限 fs 通道」就能解决的插件。它对宿主主进程结构有直接依赖，
且通过 monkey-patch 现有 IPC handler 实现业务功能（本地歌单文件恢复）。

> ⚠️ 由此推论：**任何静态拦截 `new Function` / `process.mainModule` / `import(` 的准入策略
> 都会直接破坏 PlaylistOut 的本地歌单导入**，这也是 12-23 采用「审计 + 告知」而非「拒绝」的原因。

---

## 2. 设计目标与不变量

| # | 不变量 | 说明 |
| --- | --- | --- |
| N1 | **主进程不再执行插件代码** | M2 后 `plugin.ts` 中不得存在 `Function()` 形式的插件加载 |
| N2 | **默认零 Node 权限** | 插件进程不得访问 `require('fs')`、`process.mainModule`、`Module._load`、`electron`、`ipcMain` |
| N3 | **能力显式授权** | 一切宿主能力经 RPC 白名单提供，插件须在清单中声明，且与审计等级联动 |
| N4 | **宿主结构不可被篡改** | 插件不得拿到 `ipcMain._invokeHandlers` / `BrowserWindow` 等主进程对象，不得注入渲染页脚本 |
| N5 | **行为兼容** | 现有 12 个插件的功能逐项回归；PlaylistOut 的三类宿主能力由正式 API 替代 |
| N6 | **不碰音频链路红线** | 遵守 `AGENTS.md` 约束 4：不改 `<audio>` 的 `crossOrigin`、不改「全局音量 × 本地增益」模型 |

---

## 3. 架构设计

### 3.1 进程模型

采用 **Electron `utilityProcess`（Electron 25.3.0 已具备：`electron.d.ts:10436` / `18498`）**，
**每插件一个独立 utility 进程**，按需懒启动、空闲保活、崩溃自动重启一次。

```text
┌─────────────────────────── 主进程（可信） ───────────────────────────┐
│  PluginManager                                                       │
│   ├─ 插件清单 / SHA256 / escapeAudit / capabilities                   │
│   ├─ CapabilityBroker（唯一宿主能力出口）                              │
│   │    ├─ storage / env / getSourceHealth / logger                     │
│   │    ├─ fs.read / fs.write（路径白名单 + 大小上限）                   │
│   │    ├─ dialog.showOpenDialog（文件选择）                            │
│   │    └─ resultRescue（替代 PlaylistOut 的 IPC handler 包裹）         │
│   └─ @shared/plugin-manager/call-plugin-method（只对渲染层）           │
└───────────────▲──────────────────────────────────▲───────────────────┘
                │ MessagePort RPC（结构化克隆）      │
     ┌──────────┴──────────┐              ┌────────┴──────────┐
     │ utility: plugin A   │              │ utility: plugin B │
     │  sandbox 入口        │              │  sandbox 入口      │
     │  白名单包直接 require │              │  无 fs / electron  │
     │  宿主能力 → broker   │              │  宿主能力 → broker │
     └─────────────────────┘              └───────────────────┘
```

**为什么选每插件一进程而非进程池**：

| 方案 | 优点 | 缺点 | 取舍 |
| --- | --- | --- | --- |
| 每插件独立 utilityProcess | 崩溃/内存隔离；能力可按插件授予；`exit` 事件可精确重启 | 冷启动开销（按需懒加载缓解） | ✅ **采用** |
| 单 utilityProcess + 多插件上下文 | 启动开销低 | JS 上下文无法硬隔离，逃逸可跨插件；无法按插件授权 | ✗ 不满足 N2/N3 |
| 独立 Node 子进程（`child_process.fork`） | 简单 | 脱离 Electron 运行时，无法复用 `webdav`/`cheerio` 等打包环境；无 `utilityProcess` 生命周期管理 | ✗ |

### 3.2 通信契约（`utilityProcess.fork` + `MessagePortMain`）

Electron 25 的 `UtilityProcess.postMessage(message, transfer?: MessagePortMain[])` 支持端口转移
（`electron.d.ts:10495`），子进程用 `process.parentPort.postMessage()` 通信（`electron.d.ts:10466`）。

- **握手**：主进程 fork 时传 `pluginHash` / `capabilities` / 入口路径；子进程就绪后回 `ready`；
- **RPC 帧**：`{ id, type: "call"|"result"|"error"|"host-request", method, args, payload }`，
  `id` 关联请求与响应，默认超时 30s（网络类方法可用插件方法自身的 15s axios 超时）；
- **宿主能力回调**：子进程发 `host-request`，broker 校验 `capabilities` 后执行并回传，
  **调用栈与权限判定全在主进程**；
- **序列化边界**：所有方法参数与返回值必须可结构化克隆（禁止函数、类实例、Symbol 键透传）；
  `IMusicItem` 等 plain object 已满足，但 `musicfree/storage` 等有状态对象必须走 broker 代理。

### 3.3 能力面分级

| 层级 | 能力 | 授予方式 | 风险 |
| --- | --- | --- | --- |
| **Tier 0** | 纯计算 / 网络包：`cheerio` / `crypto-js` / `axios` / `dayjs` / `big-integer` / `qs` / `he` / `@react-native-cookies/cookies` / `webdav` | 全部插件默认可用，子进程内直接 `require` | 低（无宿主权限；网络走操作系统） |
| **Tier 1** | `musicfree/storage`、`env`、`getUserVariables`、`getSourceHealth`、日志 | 全部插件默认可用，经 broker RPC | 低（限定在插件自己的命名空间） |
| **Tier 2** | 受限 `fs`：只读/可控写 | **显式声明** + 审计等级非 `critical`；路径白名单 | 中（见 §3.4） |
| **Tier 3** | `dialog.showOpenDialog`、`resultRescue` | **显式声明**，仅宿主正式 API；禁止插件操作 `ipcMain` / `BrowserWindow` | 中（见 §3.5） |

### 3.4 Tier 2 受限文件系统通道（替代 PlaylistOut 的 `fs.readFileSync/writeFileSync`）

```ts
interface PluginFsCapability {
    /** 允许访问的根目录，由主进程按插件 hash 分配 */
    allowedRoots: string[];
    /** 单次读取上限，默认 2 MB */
    maxBytes?: number;
    /** 允许的扩展名，默认 [".json", ".m3u", ".m3u8", ".txt"] */
    extensions?: string[];
    /** 只读优先；写仅在显式声明 write 时开放 */
    write?: boolean;
}
```

强约束（主进程侧实现，全部为事实判据）：

1. **路径规范化**：`path.resolve` + `path.relative` 校验，拒绝 `..` 逃逸与绝对路径直给；
2. **符号链接**：`fs.realpath` 后再次校验仍在 `allowedRoots` 内，防止 symlink 越界；
3. **目录边界**：`allowedRoots` = 用户通过 `dialog.showOpenDialog` 显式选定的目录/文件 +
   `userData/plugin-data/<pluginHash>/`（插件私有数据目录）；**不得授予整个 `userData` 或用户主目录**；
4. **大小与类型**：读前 `stat` 校验 `size <= maxBytes` 且扩展名在白名单内；
5. **审计联动**：`escapeAudit.level === "critical"` 的插件**默认不授予 Tier 2/3**，
   除非完成迁移并在清单中声明；
6. **同步 API 的处理**：PlaylistOut 现用 `readFileSync`，RPC 天然异步 →
   M0 阶段需让插件改用异步 `await host.fs.readFile(path)`，或提供预热缓存（加载时按声明预读）。

### 3.5 Tier 3 宿主 UI / 结果补救通道（替代 PlaylistOut 的直接 `electron` 访问）

PlaylistOut 当前对宿主的依赖必须逐项转为正式 API：

| PlaylistOut 现有逃逸 | 替代正式 API | 说明 |
| --- | --- | --- |
| `electron.dialog.showOpenDialog(win, {...})` | `host.dialog.showOpenDialog({ title, filters, multiSelections })` | 主进程调用，绑定主窗口，返回文件路径数组 |
| 改写 `ipcMain._invokeHandlers.get('@shared/plugin-manager/call-plugin-method')` 做结果补救 | `host.registerResultRescue({ platforms, handler })` | 主进程在 `callPluginMethod` 返回链中按注册顺序调用，**禁止插件接触 `ipcMain`** |
| `webContents.executeJavaScript(RENDERER_FILE_PICKER_SCRIPT)` | 由应用侧在渲染层实现文件选择器入口（或 `host.registerFilePicker` 声明式注册） | 禁止插件向渲染页注入任意脚本 |
| `app.on('browser-window-created')` | 不需要（由应用侧统一管理窗口生命周期） | 消除全局钩子 |

> **关键取舍**：以上三项需要 PlaylistOut 插件代码配合改造。
> 两条路径：① 与插件作者协作提交上游 PR；② 在本 fork 维护兼容补丁版本。
> 在 PlaylistOut 未迁移前，M1 阶段必须保留 `legacy` 执行分支。

---

## 4. 迁移路径（三里程碑，逐步收口）

### M0 — 契约归一化与正式能力 API（无进程变更，零破坏）

> **状态：✅ 已实施（2026-12-28）** —— 实施记录见
> [`docs/architecture/plugin-capability-m0.md`](./plugin-capability-m0.md)。
> 实际落点与原方案的差异：
> - 第 1 项「把 20 个方法收敛为可结构化克隆 DTO」**未做** —— 现有方法返回值
>   已是 plain object（`IMusicItem` 等），当前没有结构化克隆的实际障碍；
>   M1 迁出主进程时再按实测需要收敛，避免无依据的提前改造。
> - 第 4 项「在纯 Node 环境加载插件」的判据**改为静态依赖探测** ——
>   提供假宿主对象会让「不依赖」这个命题无法证伪（详见 M0 文档 §4）。
> - 第 3 项「为 PlaylistOut 提供兼容适配层」**未做** —— 它需要上游配合，
>   是 M2 的唯一外部依赖（见 §7.1），M0 阶段不强行推进。

1. 抽象 `IPluginHost` 接口，把 `plugin-methods.ts` 的 20 个方法参数/返回值收敛为可结构化克隆 DTO；
2. 实现 `CapabilityBroker` 与 Tier 2/3 正式 API（`fs.read` / `fs.write` / `dialog.showOpenDialog` / `registerResultRescue`）；
3. 为 PlaylistOut 提供兼容适配层，使其可先用正式 API 运行（保留逃逸回退）；
4. 增加「无宿主对象」契约测试：在纯 Node 环境加载插件，断言不依赖 `process.mainModule` / `electron`。

**验收**：12 插件功能回归 + `npm test` + `verify:plugin-escape-audit` + `verify:desktop`。

**M0 实际验收结果**：
| 项 | 结果 |
| --- | --- |
| 单测（能力契约 + 依赖探测） | 48/48 + 18/18 |
| 全量 `npm test` | 2091 / fail 0 / cancelled 0 |
| `tsc` / `verify:conventions` / `eslint` | 0 错 / 通过 / 0 error |
| 真机 `verify:plugin-capability`（新增） | 10/10 |

### M1 — 无特权插件迁出主进程

1. 新增 `utility-process/plugin-host-entry.ts`（子进程入口）：白名单 Tier 0 包 + RPC 客户端；
2. `PluginManager` 按插件清单选择 `utilityProcess` 或 legacy 分支：
   - 11 个 `clean` 插件全部走 `utilityProcess`；
   - `critical` 插件（PlaylistOut）继续 legacy，但记录显式警示；
3. 主进程 `Function()` 仅在 `legacy` 分支保留，调用前强制 `escapeAudit` 留痕；
4. 崩溃处理：`exit` 事件 → 主进程日志 + 自动重启一次 + 插件列表标红。

**验收**：子进程崩溃主进程存活；越权调用 `require('fs')` / `process.mainModule` / `electron`
全部失败；11 个插件逐项真机回归；12 插件审计结果不变。

### M2 — 关闭 legacy 分支，完成真收口

1. PlaylistOut 完成 Tier 2/3 正式 API 迁移，审计降为 `clean`；
2. 删除 `plugin.ts` 的 `Function()` 分支与 `legacy` 开关，主进程彻底不执行插件代码；
3. 联动 C 阶段（签名/清单准入）：`critical` 插件默认拒绝安装/加载；
4. 更新 `docs/review-2026-12-16.md` §1.1 状态，关闭该风险项。

**验收**：主进程源码零 `Function(` 插件执行；`escape-audit` 12 插件零 critical；
全部真机验收脚本通过。

---

## 5. 风险与权衡

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| **序列化开销** | 搜索结果含大量 `IMusicItem`，跨进程结构化克隆有成本 | 压测 20 个方法；网络请求在子进程内直出，不经主进程中转；必要时分块传输 |
| **冷启动耗时** | 每插件一个进程，首次搜索变慢 | 按需懒加载 + 保活；启动时仅预热用户启用插件 |
| **宿主耦合生态** | PlaylistOut 等插件已依赖逃逸，非单方可控 | M0 先提供正式 API 与兼容回退；M2 前不关闭 legacy |
| **与 Electron 升级交叉** | 升级 Electron 时 `utilityProcess` API 与打包结构变化 | M1 落地后与 Electron 阶段 1/2 联合回归；本方案不依赖 MSVC |
| **Workers 打包** | 子进程入口需加入 webpack 构建配置 | 复用 `config/webpack.rules.ts` 的 main 目标，新增独立 entry 与 asar 内路径解析 |

---

## 6. 验收清单（M2 完成判据）

- [ ] `src/shared/plugin-manager/main/plugin.ts` 无 `Function()` 形式的插件代码执行
- [ ] `escape-audit.pure.ts` 对 12 个插件审计零 `critical`（或 critical 插件已无法访问 Tier 2/3）
- [ ] 插件进程越权测试：`require("fs")` / `process.mainModule` / `Module._load` / `ipcMain` / `BrowserWindow` 全部不可用
- [ ] 路径穿越测试：`../`、绝对路径、符号链接越界全部被 broker 拒绝
- [ ] 崩溃隔离测试：插件进程异常退出后主进程存活、自动重启一次、UI 有态提示
- [ ] 12 个插件逐项功能回归（含 PlaylistOut 本地歌单导入/导出）
- [ ] 真机 `verify:desktop` / `verify:plugin-supply-chain` / `verify:plugin-escape-audit` 全绿
- [ ] 单测 `npm test` / `tsc` / `verify:conventions` / `eslint` 全绿

---

## 7. 需用户决策的前置项

1. **PlaylistOut 迁移方式**：与上游作者协作提 PR，还是在本 fork 维护补丁版本？
   —— 该项决定 M2 能否落地，是本方案唯一的外部依赖。
2. **C 阶段准入策略**：`escapeAudit.level === "critical"` 时是「拒绝安装」还是「需用户显式确认」？
   —— 若选拒绝，M2 前必须先完成 PlaylistOut 迁移，否则影响存量用户。
3. **是否启动 M0**：M0 不改变进程模型、零破坏，可立即开工，且为后续两阶段铺路。

---

## References

- `docs/review-2026-12-16.md` §1.1（2026-12-16，L30–L90，插件供应链与执行边界审视）
- `docs/architecture/plugin-escape-audit.md`（2026-12-23，逃逸审计方案与 PlaylistOut 证据）
- `src/shared/plugin-manager/main/plugin.ts`（2026-12-23，`Function()` 执行点与白名单 require）
- `src/shared/plugin-manager/main/plugin-methods.ts`（2026-12-23，20 个插件方法面）
- `src/shared/plugin-manager/main/escape-audit.pure.ts`（2026-12-23，9 条逃逸规则）
- `node_modules/electron/electron.d.ts:10436,10466,10495,15240,18498`（Electron 25.3.0，`utilityProcess` API）
- 用户便携版插件 `XvJn9Q5p2N0KGwQorR0sj.js`（PlaylistOut，2026-12-23 23:12 落盘，L37–L186、L537–L610）
