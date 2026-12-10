# 桌面播放器架构与功能审视报告

审视日期：2026-12-05
审视对象：MusicFreeDesktop（ElegantMusic 定制版）
代码规模：534 个 TS/TSX 源文件，60 个测试文件
技术栈：Electron 25 / React 18 / TypeScript 5 / Dexie（IndexedDB）

---

## 一、架构概览

```
┌─────────────────────────────────────────────────────┐
│ 主进程（src/main）                                   │
│  ├─ window-manager     4 类窗口（主/歌词/迷你/可视化）  │
│  ├─ tray-manager       系统托盘                       │
│  ├─ updater            GitHub Release 自更新          │
│  ├─ proxy-config       系统代理探测                    │
│  ├─ source-health      音源健康探测                    │
│  ├─ deep-link          musicfree:// 协议               │
│  └─ native_modules     Windows 缩略图工具栏            │
├─────────────────────────────────────────────────────┤
│ Preload（src/preload） — 4 个上下文桥                  │
├─────────────────────────────────────────────────────┤
│ 渲染进程 ×4                                          │
│  ├─ renderer           主界面（React）                 │
│  ├─ renderer-lrc       桌面歌词                       │
│  ├─ renderer-minimode  迷你模式                       │
│  └─ renderer-visualization 可视化独立窗口              │
├─────────────────────────────────────────────────────┤
│ 共享层（src/shared）                                  │
│  ├─ plugin-manager    插件系统                       │
│  ├─ service-manager   请求转发器                      │
│  ├─ message-bus       跨进程状态                      │
│  └─ app-config / i18n / logger                       │
└─────────────────────────────────────────────────────┘
```

**总体评价**：模块划分清晰，纯逻辑与 I/O 分离（`pure.ts` + `pure.test.ts`
模式贯彻得很好），多窗口职责独立。上游 MusicFree 的架构底子扎实。

---

## 二、发现的问题（按严重程度排序）

### 2.1 【高】自更新器无完整性校验 ✅ 已修复（2026-12-05）

**原位置**：`src/main/updater/index.ts`、`extract.ts`

**原现象**：更新流程为
```
fetchGitHubReleases → 下载 zip → extractZip → locateAppRoot → 覆盖安装
```
全程**没有 SHA256 校验，也没有代码签名验证**。

源码里 `grep -rn "sha256|signature|integrity|verify" src/main/updater/`
在运行时代码中零命中（只有本地补发脚本 `scripts/` 里才有 hash 校验）。

**风险**：GitHub Release 若被投毒、下载链路被劫持、或 CDN 缓存污染，
恶意 zip 会被解压覆盖到用户安装目录并以应用权限运行。

**已实施方案**：

新增 `src/main/updater/verify/` 模块（纯逻辑 + I/O 分层）：

| 文件 | 职责 |
| --- | --- |
| `verify/pure.ts` | 摘要解析、闸门判定、比对、短显示、tag 解析（零依赖） |
| `verify/pure.test.ts` | 22 项单测 |
| `verify/index.ts` | 流式 SHA256、GitHub 摘要查询 |

1. **期望值由主进程独立获取**：不采信渲染进程传入的任何摘要，
   而是用资产地址反查 tag，调 `releases/tags/<tag>` 取 `assets[].digest`。
   渲染进程即使被篡改，也拿不到「能通过校验的假摘要」。
2. **下载时流式计算 SHA256**：在 `data` 事件里同步喂给
   `createHash("sha256")`，不额外读一遍磁盘（更新包上百 MB）。
3. **不符即中止**：校验失败删除文件、抛错、状态置 `error`，绝不进入解压。
4. **安装前兜底复验**：下载完成到点击安装之间磁盘文件可能被换掉，
   `install()` 入口再核对一次摘要，且期望值重新向 GitHub 查询。
5. **没有摘要就不装**：解析不出合法 `sha256` 时 `installable` 置 false，
   界面引导用户到发布页手动下载 —— 按审计要求「明确告警而非静默跳过」。

**顺带修掉的隐性缺陷**：`selectBestCandidate` 按 semver 只比大小，
`version.json` 源候选排在前面且不带 `assetName`，
同版本时 GitHub 候选不替换它 → `assetName` 为空 → `installable` 恒为 false
→ 自动更新路径根本走不通，SHA256 校验也没有执行机会。
现改为同版本时按「完整度评分」（有资产 +2、有摘要 +1）取更完整的那个。

**验证**：
- `npm test` 631 项全过（原 603 项，新增 28 项）
- `npx tsc --noEmit` 无错误；`npx eslint ./src` 0 error（245 历史 warning）
- `npm run verify:conventions` 通过（i18n 三语 key 同步 + pure 模块零依赖与单测配套）
- `npx electron-forge package` 打包通过，产物中确认含新校验逻辑
- 本地验证四条分支：一致→放行 / 不一致→中止 / 截断→中止 / 缺摘要→中止
- 篡改模拟：下载流中改 1 字节即被拦截

**仍存局限**：SHA256 只能防传输链路与缓存污染，
不能防「Release 资产本身被投毒」——攻击者若能改 Release，也能同时改 digest。
彻底解决需要代码签名（GPG/代码签名证书），不在本次范围。

---

### 2.2 【高】窗口 Node 集成与隔离 —— ✅ 已评估并显式化（2026-12-05）

**位置**：`src/main/window-manager/index.ts`（主 / 歌词 / 迷你三窗口）。

**原分析订正**：原报告写「所有窗口关闭 Node 隔离与沙箱」「renderer 直接拿完整
Node 权限，任何 XSS 都等价于本机代码执行」。2026-12-05 真机 CDP 实测（详见
`docs/superpowers/specs/2026-12-05-context-isolation-assessment.md`）表明：

- Electron 12+ `contextIsolation` 默认 `true`，**三窗口已实际隔离**；main world 里
  `require` / `process` / `module` / `Buffer` / `global` 全为 `undefined`，
  而 11 个 `@shared/*` 桥接键正常可用。
- preload 侧 35 处 `contextBridge.exposeInMainWorld`，renderer 侧 15 处
  `window["@shared/xxx"]` 读取 —— 架构本就是隔离兼容的；可视化窗口以
  `nodeIntegration:false + contextIsolation:true` 运行正常也印证了这点。
- 「未显式声明」被误当成「关闭」，与上一轮修正的 `sandbox:true/false` 是同类误读。

因此 P2「评估 contextIsolation 可行性」的前提不成立：**不需要迁移，需要的是
显式化配置 + 收敛残余权限面**。本轮已在三窗口显式写 `contextIsolation: true`
（值等于默认值，行为不变），防止 Electron 升级后行为漂移。

**仍然成立的真实风险**（按优先级，不在本轮改动范围）：
- `webSecurity: false` ×3：禁用同源策略，`file://` 页面可读任意远程 / 本地资源；
  改 `true` 前须先列全跨域请求（插件 CDN、封面、音源、歌词）。
- `nodeIntegrationInWorker: true` ×2、`sandbox: false`（全窗口，受
  `@vercel/webpack-asset-relocator-loader` 注入 `__dirname` 阻塞，代码注释有完整记录）。
- 插件由第三方编写，isolated world 仍具备能力 —— **只加载可信插件**这条建议继续有效。

**后续路线**：见评估文档第 8 节分阶段表
（`webSecurity` → `nodeIntegration` → `sandbox` → Electron 集成层测试）。

---

### 2.3 【中】权限请求全部放行 —— ✅ 已修复

**原位置**：`src/main/index.ts:189-195`

```ts
session.defaultSession.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(true)
);
```

**原问题**：注释称「与 Electron 默认行为一致」。功能上是为了声音识别歌词
调用麦克风。但原实现是**所有权限、所有来源一律放行**——包括任意插件
页面发起的定位、通知、摄像头、串口、USB、HID、屏幕捕获请求。

**修复方案**：新增 `src/main/permission/` 模块（沿用仓库的 pure 约定）：

- `pure.ts` —— 权限判定纯逻辑（零依赖），24 项单测
- `index.ts` —— 接到 Electron 的两个处理器上

策略：**默认拒绝，白名单放行**。

| 权限 | 判定 | 理由 |
| --- | --- | --- |
| `media` + `mediaType=audio` | ✅ 放行 | 音频识别歌词、卡拉OK的必需项 |
| `media` + `mediaType=video` | ❌ 拒绝 | 应用没有任何用到摄像头的场景 |
| 其它全部权限类型 | ❌ 拒绝 | 定位、通知、剪贴板、串口、USB、HID、屏幕捕获等一个都用不到 |
| 子框架发起的请求 | ❌ 拒绝 | 界面都在主框架里，子框架只可能来自第三方内容 |
| `isMainFrame` 缺失（undefined） | ❌ 拒绝 | 信息缺失按最坏情况处理 |

**实现要点**：

1. **两个处理器都设**。Electron 文档明确：多数 Web API 是**先做权限检查**，
   检查被拒才发起请求。只设请求处理器会漏掉检查这一环。
2. **两个 details 的字段不同**，照抄会踩坑：
   - 检查处理器 `PermissionCheckHandlerHandlerDetails.mediaType` 是**单数**；
   - 请求处理器 `PermissionRequestHandlerHandlerDetails.mediaTypes` 是**数组**。
   数组里混入 `video` 时整体按 video 判定 —— 否则
   `getUserMedia({audio: true, video: true})` 会绕过摄像头限制。
3. **主框架判定收紧为 `isMainFrame !== true` 即拒绝**。写成
   `=== false` 才拒绝的话，在 details 缺失（undefined）时会意外放行，
   而「拿不到来源信息」恰恰是最需要拒绝的情况。

**威胁模型修正（重要）**：原报告推测「插件通过 `Function()` 在渲染进程执行，
能直接调 `navigator.mediaDevices.getUserMedia`」。核实后发现这不成立 ——
插件由 `shared/plugin-manager/main/plugin.ts` 在**主进程**执行，
拿不到渲染进程的 `navigator.mediaDevices`。主进程拥有完整 Node 权限，
插件投毒的危害远不止麦克风，权限白名单只是纵深防御的一层，
**不能当作对插件的隔离边界**。

**遗留**：真正的隔离要靠 `contextIsolation` + 沙箱化渲染进程（见 2.2、3.x），
不在本次范围。

---

### 2.4 【中】歌单恢复无事务性 + 输入未校验 —— ✅ 已修复

**原位置**：`src/renderer/core/backup-resume/index.ts`

**原问题**：

1. **输入未校验**：`const allSheets = dataObj.musicSheets` 未检查存在性，
   导入格式错误的 JSON 会在 `for...of undefined` 抛错，且错误信息不友好。
2. **非事务性**：`overwrite=true` 时先导入新歌单，最后才删旧歌单。
   若中途出错，用户可能得到新旧混合的歌单——数据比操作前更乱，且无法回滚。

**修复方案**：新增 `src/renderer/core/backup-resume/pure.ts`（24 项单测），
把恢复流程改成三段式：

```
校验 → 构建恢复计划 → 原子应用
```

1. **校验**：`parseBackupPayload` 检查 JSON 合法性、顶层结构、
   `musicSheets` 是否数组、歌单项与 `musicList` 的类型。
   不合法抛 `InvalidBackupPayloadError`，UI 层据此显示
   「不是有效的歌单备份文件」，**一个字节都不写进数据库**。
2. **恢复计划**：`buildResumePlan` 把备份换算成一份明确的计划 ——
   要建哪些歌单、默认歌单（「我喜欢」）怎么处理、哪些歌曲是无效项。
   无效歌曲（缺 `platform` 或 `id`）被剔除并计入 `droppedCount`。
3. **原子应用**：新增 `backend.applyResumePlan`，两个后端各有实现 ——
   - **桌面版（Dexie）**：整次恢复放进**单个事务**。Dexie 3.2.4 的嵌套事务
     会复用父事务（同库 + 模式兼容 + 表集合被覆盖），所以中途失败时
     内层写入也一并回滚。
   - **网页版（服务端）**：用**补偿回滚** —— 每步成功就记下撤销动作，
     失败时逆序执行。

**顺带修掉的既有缺陷**（不做的话事务性等于白做）：

`addMusicToSheet` / `removeSheet` / `clearSheet` 原本都用
`catch { console.log(...) }` **吞掉错误**。事务内吞错的后果是
**事务照常提交**，半恢复状态照样留下。

现给这三个函数加 `options.strict`，事务内调用一律传 `strict: true`，
错误必须冒泡出来触发回滚。默认行为不变（界面上的加歌失败仍然静默）。

**验证**：

- `npm test` 677 项全过（新增 46 项）
- `npx tsc --noEmit` 无错误；`npx eslint ./src` 0 error
- `npm run verify:conventions` 通过（两个新 pure 模块均被检查）
- `npx electron-forge package` 打包通过，产物含新逻辑
- **真机验证**（`scripts/verify-resume-transaction.mjs`，用 fake-indexeddb
  提供真实 IndexedDB + 仓库同版本 Dexie 3.2.4）10 项全过：
  - 正常恢复后歌单与歌曲正确落库
  - **中途失败时整个事务回滚，不留半恢复状态**（表、歌曲、整体快照逐项比对）
  - 嵌套事务确实复用父事务（这是事务性的前提，单独验证）

---

### 2.5 【中】事件监听器清理不充分 —— ✅ 已修复

**原数据**：`src/renderer/core/track-player/` 与 `src/main/` 中
29 处 `on()` / `addEventListener()`，仅 2 处显式 `off()` / `removeListener()`。

**原分析**：多数监听器绑定在生命周期与组件一致的对象（如 `audio` 元素、
BrowserWindow），进程退出时自动释放，不算真正泄漏。但 `messageBus`、
全局快捷键、配置变更监听这类**长生命周期订阅**若重复注册会累积。

**修复前的逐项盘点**（2026-12-05 全仓审计，核实每一处配对情况）：

| 位置 | 修复前状态 | 处置 |
| --- | --- | --- |
| `AppConfig.onConfigUpdated` / `offConfigUpdated` | ✅ 已有配对 | 未动 |
| `window-manager` 的 `updateAlwaysOnTop` / `updateCallback` | ✅ 已配 `closed` 时解除 | 未动 |
| `EventWrapper`（`src/common/event-wrapper.ts`） | ✅ 有 `on/off/use` | 未动 |
| `trackPlayer.on` / `off` | ✅ 已有配对 | 补导出精确类型 |
| 下载器、user-preference、MVPlayer、useAppState | ✅ React 侧已正确配对 | 未动 |
| **`messageBus.onCommand`（桌面 preload）** | ❌ 包装函数匿名，无法解除 | **已修** |
| **`messageBus.onCommand`（Web 版）** | ❌ 无 `offCommand` | **已修** |
| **主进程 `messageBus.onAppStateChange`** | ❌ 无 `off` | **已修** |
| **扩展窗口 `pingTimer`** | ❌ 每次 `"port"` 事件新建定时器，旧的不清 | **已修** |
| **`setupCommandAndEvents`** | ❌ 25 个命令 + 6 个播放器事件，无解除、无幂等 | **已修** |

**修复方案**：

1. **命令订阅可解除**。桌面版 preload 原来的 `onCommand` 注册的是
   现场造出来的匿名包装函数，调用方拿不到引用，`ee.off` 无从下手。
   现在记一张「命令名 → 原始回调 → 包装函数」的表，
   `offCommand` 时按图索骥把包装函数摘掉；
   同一回调对同一命令重复注册只保留一份。
   Web 版 `web/message-bus.ts` 补上对称的 `offCommand`。

2. **主进程 messageBus 可销毁**。新增 `offAppStateChange` 与
   `destroy()`；`setup()` 改成**幂等**——重复调用先拆上一轮的。
   `windowManager` 补 `off`（原来只有 `on`）。

3. **扩展窗口定时器不再泄漏**。`preload/extension.ts` 收到 `"port"` 事件时
   先停掉旧的 `pingTimer`、关掉旧端口，再建立新连接。
   旧实现每次都新建 `setInterval` 而不清旧的 ——
   旧定时器会一直跑，每 300ms 往一个已经没人听的端口发消息。

4. **`setupCommandAndEvents` 幂等 + 可解除**。新增
   `src/renderer/document/command-subscription/pure.ts`（15 项单测），
   提供一张订阅登记表。新增 `onCommand` / `onPlayerEvent` 两个包装函数，
   所有注册都走它们 —— **「注册」与「可解除」从此永远成对出现**，
   漏写一个 off 的可能就消失了。
   `teardownCommandAndEvents()` 按**逆序**解除全部订阅。

**顺带修掉的一个自递归 bug**：

批量把 `messageBus.onCommand(` 替换成包装函数 `onCommand(` 时，
连包装函数**自己内部**的那一行也被替换了，于是它调用自己 ——
运行时无限递归、栈溢出。`tsc` 与 `eslint` 都测不出来（类型完全正确），
已在 `scripts/verify-dispose-contract.mjs` 里加静态防线。

**验证**：

- `npm test` 692 项全过（新增 15 项）
- `npx tsc --noEmit` 无错误；`npx eslint ./src` 0 error
- `npm run verify:conventions` 通过（三个新 pure 模块均被检查）
- 新增 `npm run verify:dispose-contract`：用 **Web 版 messageBus 的真实实现**
  验证 7 项全过 —— 重复注册不累积、off 后不再触发、off 只影响指定回调、
  重复 off 安全、off 未注册的不误伤已注册的、两个包装函数不自递归。

**2026-12-05 补测（#51 收口）**：上面的验证有个缺口 —— 15 项单测测的是
`command-subscription/pure.ts` 的**登记表纯逻辑**，`verify:dispose-contract`
测的是 **Web 版** messageBus，而桌面端三处修过的**真实实现**
（桌面 preload `onCommand/offCommand`、主进程 `setup()` 幂等 / `destroy()` /
`offAppStateChange`、扩展 preload `pingTimer` 清理）一直没有单测覆盖。

新增 `src/shared/message-bus/dispose-contract.test.ts`（15 项行为单测），
用 Node 22 `module.registerHooks` 把 `electron` 与纯类型模块替换成轻量 stub，
**直接 import 真实实现**跑断言 —— 不复制判定逻辑、不改一行生产代码
（钩子只在该测试文件的独立进程内生效，不污染其它测试）。覆盖：

| 实现 | 断言点 |
| --- | --- |
| 桌面 preload | 同回调重复注册只留一份、off 后不再触发、off 只影响指定回调、off 未注册的不误伤、重复 off 安全且可重新注册、命令名隔离、data/from 透传（7 项） |
| 主进程 messageBus | 重复 setup 不累积 WindowCreated / ipcMain 监听、destroy 幂等且拆除后无残留、offAppStateChange 生效、重复 setup 后状态变更仍只处理一次、单条 teardown 抛错不影响其余拆除（6 项） |
| 扩展 preload | 第二次 `port` 事件先清旧定时器并关旧端口、收到 ping 停掉 pingTimer 且 flush 缓存消息（2 项） |

**本轮校验**：`npm test` **870 项全过**（845 + 本轮新增 25）、
`npx tsc --noEmit` 0 错、`npx eslint ./src` 0 error、
`npm run verify:conventions` 通过（pure 模块 54 个）、
`npm run verify:dispose-contract` 7 项仍全过。

**仍未覆盖**：`contextIsolation` 相关的隔离（见 3.x）不在本次范围；
Electron 集成层（窗口真实创建、IPC 真实往返）仍只能靠冒烟脚本覆盖。

---

### 2.6 【低】测试覆盖偏窄 —— 部分改善

**原数据**：534 个源文件对应 60 个测试文件（约 11%），且集中在纯逻辑模块
（`proxy`、`updater`、`source-fallback`、`visualization`）。
主进程窗口管理、插件系统、数据层几乎没有自动化测试。

**原说明**：这类 Electron 应用集成测试成本高，纯逻辑优先测试是合理取舍。
但更新器（1417 行）与插件系统属于高风险区，值得补更多边界测试。

**2026-12-05 补测结果**：测试文件从 60 增至 **68**，
测试数从 631 增至 **798**。原先零覆盖的四个高风险模块全部补上纯逻辑测试：

| 模块 | 代码量 | 补测前 | 补测后 | 抽出的纯逻辑 |
| --- | --- | --- | --- | --- |
| `shared/plugin-manager` | 1509 行 | 0 | 37 项 | 插件身份、安装准入、版本比较、去重、清单解析 |
| `renderer/core/downloader` | 909 行 | 0 | 34 项 | 文件名安全化、扩展名提取、并发钳制、完整性判定 |
| `main/window-manager` | 769 行 | 0 | 21 项 | 位置归一化、尺寸钳制、位置有效性 |
| `shared/service-manager` | 218 行 | 0 | 14 项 | 重试退避、是否重启、端口转 host |

**补测过程中发现并修复的四个真实缺陷**：

1. **服务子进程的自动重启是死代码**
   （`shared/service-manager/main.ts`）
   `start()` 开头 `if (this.started) return;`，而子进程退出时 `started`
   仍是 `true` —— `setTimeout` 里调的 `start()` 会立刻返回，
   子进程永远起不来。现改为重启前先把 `started` 置 false。

2. **`ServiceInstance.stop()` 空指针**（同上）
   `this.serviceProcess` 为 null 时直接访问 `.killed` 会抛异常，
   重复 stop 必崩。现加了存在性判断与 try/catch。

3. **下载扩展名提取会误取域名里的点**
   （`renderer/core/downloader/index.ts`）
   原正则 `/.*\/.+\.([^./?#]+)/` 贪婪匹配到**最后一个**点，
   `https://x.com/path/song`（无扩展名）会匹配到 `x.com` 里的点，
   把 `com` 当扩展名 —— 下载的文件被命名成 `歌名.com`。
   现改为只看最后一段路径。

4. **窗口位置归一化漏判「部分超出屏幕」**
   （`main/window-manager/index.ts`）
   原实现只判「窗口左边比屏幕右边还远」这一种极端情况，
   窗口右半截在屏外时不修正 —— 标题栏在屏外，窗口拖不动。
   现改为按矩形相交完整判定，并覆盖窗口比屏幕还大的情形。

**顺带修掉的两处小问题**：

- 下载器筛选待下载项时**漏了「同一批里重复的」** ——
  同一首歌在列表里出现两次会下载两遍。
- 插件安装的版本比较用 `compare-versions`，它在版本号为空时**抛异常** ——
  而插件的 `version` 字段是可选的，没写就是空串，
  会让「安装一个没写版本号的插件」直接崩掉。
  现改为对无法解析的版本号一律按「不拦」处理。

**仍未覆盖**：Electron 集成层（窗口真实创建、IPC 往返、子进程实际拉起）
仍无自动化测试 —— 这类测试需要真实 Electron 环境，成本与收益不匹配。
本轮补的四个 pure 模块都是**已接入真实代码**的（不是死代码），
判定逻辑的修改会真实影响行为。

> **当前总数注记（2026-12-06，六次更新）**：以上是 P3 阶段的历史快照（798 项 / 68 个测试文件）。
> 其后 P1 三项功能（托盘歌词开关、睡眠定时、歌单随机子集）、#51 补测、
> 「54 个 pure 模块导出覆盖补强」、Last.fm scrobble、**播放统计 + AB 循环**、
> **阶段 0 只读探针 + AB 精确微调**，以及本轮 **阶段 1 隔离骨架** 陆续合入，
> 目前 `npm test` 为 **1104 项 / 87 个测试文件**，pure 模块 59 个。
> 上表各阶段数字保留原值以反映当时的增量，不代表当前基线。

**54 个 pure 模块导出覆盖补强（2026-12-05 晚）**：逐个审计发现 54 个 `pure.ts`
全部已有配套 `pure.test.ts`（708 项），但 **21 个模块**存在「具名值导出只被模块内部
间接使用、单测里没有直接断言」的情况 —— 多数是可视化常量与内部辅助函数。
本轮为这 21 个模块各追加一段「导出契约」测试（共 +21 项）：常量锁定取值，
函数（`computeKaleidoRadii` / `faceNormal` / `sampleSpectrumProfile` /
`sanitizeFileNamePart` / `findSheet` / `findMusic` / `isOrphan`）直接调用验行为。
追加块用动态 `import("./pure.ts")` 自包含，不改任何原有 import，原文零改动。
同时把「每个 pure.ts 的具名值导出都要被同名单测直接断言」写进
`npm run verify:conventions`（第 5 项硬检查）防复发；复核结果为 **0 个未覆盖导出**。

**真机冒烟恢复（2026-12-05 晚）**：此前 `verify:desktop` 偶发 ECONNREFUSED 曾被
归为「本机无 GUI 会话」，实测根因有两条，均已治本修复：
① 宿主 IDE（Electron 系）注入的 `ELECTRON_RUN_AS_NODE=1` 让便携 exe 退化成纯 Node 静默退出
—— spawn 前从 env 剔除；② 脚本 `finally` 只 kill 主进程，Electron 孤儿子进程
继续持有单实例锁却不监听 CDP —— 改用 `taskkill /PID <pid> /T /F` 收整棵进程树。
修后连续两次 `verify:desktop` 均 **7/7**，末行稳定 222（不再是偶发波动时的 39）。

**播放链路补验（P1-3 遗留项收口）**：日志里留过一句「ContextMenu 点击后的实际
播放链路不在 CDP 冒烟覆盖范围，需人工确认三种策略各点一次」。本轮补了
`src/renderer/core/playlist-subset/playback-chain.test.ts`（10 项），用模块钩子
加载**真实的 `playSubset` 服务层 + 真实 `pure.ts`**，把配置 / 收藏 / 播放器 /
元数据 / 来源标记换成可观测 stub，模拟三次菜单点击：

- 三种策略（`random` / `byArtist` / `favorite`）点击后都恰好调用一次
  `playMusicWithReplaceQueue`，队列长度 = min(K, N)，元素保持原引用、不重复；
- `byArtist` 覆盖多个不同歌手，`favorite` 只从收藏集合抽；
- 三种策略都对**子集本身**调用了 `markMusicOriginSheet("sheet-1", subset)`；
- 收藏为空 / 空列表 / K 非法值分别验证：返回 0、**不调用**替换队列
  （不清空用户当前队列）、K 回退默认 20 并钳制到 1–999；
- `trackPlayer` stub 只暴露 `playMusicWithReplaceQueue` 一个方法 ——
  链路若碰了播放器核心其它 API 会直接 TypeError，等于顺带守住了
  「零侵入 track-player、不碰音频链路」这条边界；
- 静态核对 `Body/index.tsx` 三个菜单项各绑定哪个策略，以及 `ContextMenu`
  的 `item.onClick?.()` 确实会同步派发（把「点击」与「播放」两头的接缝接上）。

自此「下拉菜单点击后的播放链路」从「仅静态验收 + 需人工确认」升级为
**可重复运行的真实服务层链路验证**；真机 CDP 冒烟仍未覆盖菜单点击，
如需端到端确认仍需人工各点一次，但不再是唯一手段。

**Last.fm scrobble（2026-12-06，+49 项测试）**：新增桌面播放器的收听记录
上报能力，设计文档见 `docs/superpowers/specs/2026-12-06-lastfm-scrobble-design.md`。
按「不碰音频链路」硬约束，实现为**纯旁路监听**：

- 接入面只有 `trackPlayer.on(MusicChanged / StateChanged / ProgressChanged)`
  三个公开事件 + `AppConfig.onConfigUpdate`；**`track-player/index.ts` 零改动**，
  不碰 `audio-controller` / `AudioContext` / `captureStream` / `crossOrigin` / gain /
  `<audio>`，也不注册 `setAutoNextInterceptor`。
- 分四层：`pure.ts`（签名串 / 参数表 / 响应解析 / scrobble 官方阈值 / 播放会话
  状态机，24 项）、`client.ts`（可注入 `postForm`/`md5` 的 API 客户端，9 项）、
  `runtime.ts`（可注入编排：授权三段式 + 事件驱动 + 热启停，9 项）、
  `index.ts`（薄装配：真实 axios + crypto-js + trackPlayer + AppConfig）。
- `assembly.test.ts`（7 项）用 `registerHooks` 加载**真实 `index.ts`**，
  断言只注册 3 个播放器事件、全程 `forbiddenCalls` 为空（零音频触碰），
  并验证「切歌 → nowPlaying POST（含正确 `api_sig`）→ 播放达标 → 一次 scrobble」、
  授权写入 session key、`teardown` 解绑。
- 凭据方案为 **BYOK**：不内置、不编造任何 Last.fm 应用级 Key/Secret，
  由用户在设置页填自己的凭据并走标准桌面授权（getToken → 浏览器 → getSession）。
  真机无法验证 Last.fm 真实网络往返（需用户自己的凭据），如实标注；
  可验证的是请求参数/签名符合协议 + 播放器事件链路不回归。
- 风险与 dev/prod 说明（凭据明文落盘、无离线补传、元数据原样上报、
  `contextIsolation` 下必须用 `crypto-js` 而非 `node:crypto`、CORS 依赖
  `webSecurity:false`）均写入设计文档 §7。

**本轮校验**：`npm test` **940 项全过**（891 + 49）、`npx tsc --noEmit` 0 错、
`npx eslint ./src` 0 error（247 warnings 与基线一致）、
`npm run verify:conventions` 通过（i18n 600 key / pure 模块 55 个 / 导出覆盖 0 缺口）、
`npm run package` + `deploy:portable` 成功、`verify:desktop` 7/7、
`verify:isolation` 13/13、隐私与凭据扫描 clean。

**播放统计 + AB 循环 + 音频 DSP 隔离方案（2026-12-06 上午，+85 项测试）**：
三项都严守「不碰音频链路」（`AGENTS.md:120`），`track-player/index.ts` 一行未改。

- **播放统计**（`core/play-stats/`，54 项）：只订阅三个公开播放事件，
  按「有效增量 `0 < delta <= 2`」累计（自动过滤 seek、AB 跳回、暂停、切歌归零），
  切歌 / 定时 flush / 页面隐藏结算，按曲目 + 按本地日期聚合，落
  `getUserPreferenceIDB("playStats")`。分 `pure.ts`（判定/聚合/概览/Top 榜，31 项）、
  `runtime.ts`（可注入编排，17 项）、`assembly.test.ts`（`registerHooks` 加载真实
  `index.ts`，断言零音频触碰 + 事件→聚合→写盘链路，6 项）。
  **修掉一个真实缺陷**：定时 flush 原本只写旧数据会丢正在听的秒数；
  改为「先结算再写盘」，并把计数判定与本次增量解耦
  （`countPlay` / `countedSeconds` + `countedForCurrent`），保证一首歌分段 flush
  既不漏计也不重复 +1。设置页新增 `playStats` 分区展示概览 + Top 10 + 两步确认清空。
- **AB 循环**（`core/ab-loop/`，31 项）：唯一播放器动作是公开命令
  `trackPlayer.seekTo(a)`（底层只设 `audio.currentTime`）。`pure.ts`（状态机
  off→armedA→looping→off、区间钳制、到 B 检测容差、400ms 冷却防重复 seek、切歌重置，24 项）
  + `assembly.test.ts`（7 项，静态扫描 + 运行时 `forbiddenCalls` 双重断言
  「除 seekTo 外无任何播放器命令 / 音频链路调用」，并驱动完整跳回链路）。
  播放栏新增 `AbLoopBtn`，沿用睡眠定时的循环切换交互。
- **均衡器 / crossfade**：**只出隔离方案、不实现**
  （`specs/2026-12-06-audio-dsp-isolation-plan.md`）。结论是二者与「不碰音频链路」
  **物理上矛盾**——必须介入音频信号；方案给出冲突矩阵（captureStream 互斥、
  CORS/跨域音源、音量模型、单一所有权）、A–E 方案对比、7 条隔离边界、
  阶段 0→4 路线与逐阶段真机验收清单。默认关闭时与现状逐字一致是零回归前提。

**本轮校验**：`npm test` **1025 项全过**（940 + 85）、`tsc --noEmit` 0 错、
`eslint ./src` 0 error（247 warnings 与基线一致）、`verify:conventions` 通过
（i18n 621 key / pure 模块 57 个 / 导出覆盖 0 缺口）、隐私扫描 clean；
真机：连续两次 `verify:desktop` **7/7**（`scrollTop=7384/7384` 完全到位）、
`verify:isolation` **13/13**；产物 `main_window` bundle 含
`settings.play_stats.today` / `music_bar.ab_loop_on` / `playStats`，
三语资源各含新 key。

**顺带修掉真机脚本一个真实缺陷**：`verify:desktop` 自启动后只等「CDP 端口能连上」
就往下走，此时主窗口 target 可能尚未注册 → 误报「没找到主窗口」。
改为等 `main_window` page target 出现（与 `connect()` 判定一致），
并把失败分支的 `child.kill()` 统一为进程树清理。修后连续两次 7/7。

**阶段 0 只读探针 + AB 精确微调 + 均衡器/crossfade 阶段 1 方案（2026-12-06，+48 项测试）**：
三项都严守「不碰音频链路」（`AGENTS.md:120`），`track-player/index.ts` 一行未改。

- **阶段 0 只读探针**（`core/stage0-probe/`，28 项）：把播放统计设计文档 §九 里
  「统计数字需人工真机确认」的缺口，变成**可自动跑的真机取证**。设计见
  `specs/2026-12-06-stage0-readonly-probe-design.md`。分层为 `pure.ts`（快照摘要 /
  五项 check / 可读性判定 / 文本化，20 项）、`index.ts`（只读诊断桥）、
  `assembly.test.ts`（`registerHooks` 加载真实 index.ts，断言零订阅 / 零写盘 /
  `forbiddenCalls` 空 / 源码无音频关键词，8 项）。桥默认零订阅、零写入、零音频节点，
  只挂一个 `Object.freeze` 的只读对象到 globalThis，prod 路径与现状逐字一致。
  真机脚本 `scripts/verify-stage0-probe.js`（`npm run verify:stage0`）连 `main_window`，
  采音源 origin / 可视化开关 / captureStream 能力 / AudioContext 数 / 媒体资源时序，
  并做**四项运行时零触碰复核**：源码静态、桥表面只读、采样前后 IndexedDB 未变、
  AudioContext 数量稳定。真机结果：**五项 check 全过 + 四项复核全过 →
  「播放统计真能读 ✓」**，基线留存 `docs/stage0-baseline.json`。
  **修掉一个探针自身的真实缺陷**：首次真机跑出 `progress.duration = Infinity`
  （启动未加载音源元数据的正常状态），判据误把「时长未知」判成 getter 不可达；
  改为只拒绝 NaN，并把该情形列入 caveats。
  **诚实边界**：探针验证的是「读数链路通」，不验证「播放两首歌后数字增长」；
  无历史数据时明确列 caveat、不谎报通过。
- **AB 精确微调（首版即支持）**（`core/ab-loop/`，+20 项）：推翻原设计 §九
  「首版不支持精确微调」的边界。`pure.ts` 新增 `parsePointInput`（支持
  `83.4` / `1:23.4` / `0:01:23.4` / `s` 后缀、最多 3 段、三位小数截断）、
  `setPoint` / `nudgePoint`（looping 态钳制到「刚好合法」不丢循环态）、
  `rangeSpan` / `formatPointPrecise` / 步长常量。装配层新增
  `nudgeAbLoopPoint` / `setAbLoopPoint` / `setAbLoopPointToCurrent`，**都只改 Store**，
  唯一播放器动作仍是 `seekTo(a)`；`assembly.test.ts` 已把三个新动作纳入
  `forbiddenCalls` 机器防线。UI 为右键打开的 `AbLoopTuner` 弹窗（左键循环切换不变），
  含 A/B 精确输入、±0.1/±1 步长按钮、取当前进度、区间长度、三态文案；三语各 +13 key。
- **均衡器 / crossfade**：**仍然只出方案、不实现、不插音频链路**。新增
  `specs/2026-12-06-eq-crossfade-stage1-plan.md`（阶段 1 准入 G1–G5、模块骨架、
  7 条硬规则、方案 B→A+D 落地顺序、回滚监控、D1–D5 决策点、§九 明确不做清单），
  并把原隔离方案阶段 0 标记为已完成、替换结尾建议。**澄清一个重要边界**：
  阶段 0 探针只读观测现状，不接管元素、不建 AudioContext，因此能确认「现状长什么样」，
  **不能**确认「接管后会不会静音」——C1/C2 真表现仍需阶段 2/3 受控试点真机验证，
  别把基线过度解读成接管可行性结论。

**本轮校验**：`npm test` **1073 项全过**（1025 + 48）、`tsc --noEmit` 0 错、
`eslint ./src` 0 error（247 warnings 与基线一致）、`verify:conventions` 通过
（i18n 634 key / pure 模块 58 个 / 导出覆盖 0 缺口）；
真机：`verify:desktop` **7/7**、`verify:isolation` **13/13**、
`verify:stage0` **五项 check + 四项零触碰复核全过**；
产物：`npm run package` + `deploy:portable` 成功，便携版 bundle 与三语资源已同步。

**D1–D5 拍板与阶段 1 隔离骨架（2026-12-06，+31 项测试）**：
用户指令 `D3 先按允许改切歌调度来，D1–D5 你按最稳定`。

- **决策定稿**：`src/renderer/core/audio-dsp/README.md` 逐条锁定
  D1 接受可视化互斥 / D2 AppConfig 默认 `false` 且 prod 无 UI 入口 /
  D3 允许改切歌调度（**只在阶段 2 生效**，严格限定切歌时序钩子、独立提交、
  单独回归四条旁路功能）/ D4 仅桌面 / D5 只做 crossfade、均衡器搁置。
  并复核 G1–G5：G3/G4 因真机无音源（基线 `sourceOrigin: ""`）是观测缺口，
  按方案准入规则属**范围收敛**而非硬阻塞。
- **阶段 1 骨架已落地**（`core/audio-dsp/`：pure / capability / ownership /
  config / index + 三类单测 31 项）：默认关闭时 `setupAudioDsp()` 立即 return，
  零订阅 / 零节点 / 零写盘 / 零播放器命令；开关打开也只算一次纯函数决策、
  恒为 `passthrough`（保守占位环境），**开关打开 ≠ 功能启用**。
  `assembly.test.ts` 用 `registerHooks` 加载真实 `index.ts` 做机器防线，
  并静态扫描目录内非测试源码不含音频链路动作关键词、不 import 音频控制器 / 播放器 / 可视化。
- **边界**：`track-player` / `audio-controller.ts` / 可视化采集**一行未改**，
  不建第二个 `<audio>`、不创建 AudioContext、不接 BiquadFilter；
  AppConfig 只加一个默认 `false` 的 key（**无设置页 UI、无 i18n key**）——
  因 `IAppConfig` 全 key 可选，旧配置缺 key 时读取兜底 `false`，**无需 schema 迁移**。
- **文档**：`eq-crossfade-stage1-plan.md` 与 `audio-dsp-isolation-plan.md`
  状态从「只出方案」更新为「阶段 1 已落地」，保留演进痕迹。

**本轮校验**：`npm test` **1104 项全过**（1073 + 31）、`tsc --noEmit` 0 错、
`eslint ./src` 0 error（247 warnings 与基线一致）、`verify:conventions` 通过
（i18n 634 key / pure 模块 59 个 / 87 个测试文件 / 导出覆盖 0 缺口）；
真机：`verify:desktop` **7/7**、`verify:isolation` **13/13**、
`verify:stage0` **五项 check + 四项零触碰复核全过**，且关闭态
`audioContextCount` **0 → 0 与上轮基线一致**（`docs/stage0-baseline.json` 复跑后
除时间戳外无字段变化）——这是「加骨架前后零差异」的真机证据；
产物：`npm run package` + `deploy:portable` 成功，便携版 bundle 已含
`audioDsp.enabled` / `setupAudioDsp` / `canEnableDsp`。

**有音源真机验收回合（2026-12-06，收尾上轮遗留、无功能改动）**：
承接上一轮工作树里未提交的探针脚本改动并收尾，未碰任何音频链路 / 播放器代码。

- **修掉探针自身的隐私缺陷**：脚本写基线时采集的 `runtimeMediaEvidence` 原字段
  `currentSrc` 会把完整本机音源 URL（含绝对路径）写进入库 JSON，违反
  `AGENTS.md` 隐私治理与设计文档 §五「只记 origin，绝不记完整 URL」。
  改为 `mediaOrigin`（与 `COLLECT_ENV` 同源提取逻辑一致：blob:/file:/origin），
  从源头脱敏；重跑后基线 `docs/stage0-baseline-with-source.json` 已核对无绝对路径。
- **补齐关键观测**：改用 `window.ad`（`audio-controller.ts` 暴露的真实音频元素，
  DOM 里 `querySelector("audio")` 可能命中卡拉OK等其它元素）取音源，新增 `file:` 协议识别。
  有音源基线实测：`sourceOrigin=file:`、`observedRealPlayback=true`、
  统计快照 2 曲目 / 1 天 / 154.07 秒（`hasPersistedHistory=true`），
  五项 check + 四项零触碰复核全过，AudioContext 0→0、采样前后 IndexedDB 未变。
  **这把阶段 0「无法观测统计数字随真实播放增长」的 caveat 变为已取证。**
- **诚实的剩余缺口**：仅单一本地 `file:` 样本，跨域 / 网络音源覆盖、
  可视化使用强度、切歌时序（`mediaResourceTimeline: []`）仍缺；
  G3/G4 只算**部分补齐**，D5「只做 crossfade、均衡器搁置」的收敛结论维持不变。
  探针仍只读，不能证明「接管后会不会静音」，C1/C2 仍需阶段 2/3 受控试点真机验证。
- 本轮仅改 `scripts/verify-stage0-probe.js` 与新增基线 JSON，未改 `src/` 任何源码，
  未新增测试 / i18n key；全套回归见当日工作日志。

**G3 跨域音源观测（2026-12-06，补阶段 2 前置①、无功能改动）**：

- 在隔离测试实例用 tmp 夹具把 `window.ad.src` 设为跨域 HTTPS URL
  （唯一「写」是制造测试条件；探针本身只读、采集逻辑与产品脚本一致），
  再跑同一套 `COLLECT_ENV` + 只读 `sample()` 取证。
- 实测：`sourceOrigin=https://dl.espressif.com`（探针正确识别跨域 origin）、
  `crossOrigin=null`（证 F6 「绝不加 crossOrigin」在跨域音源下成立）、
  五项 check + 零触碰复核全过、`finalReadable=true`；产物
  `tmp/stage0-baseline-crossorigin.json`（gitignored，不入库）。
- **G3 从「部分补齐」升级为「识别能力已补齐」**：本地 `file:` 与跨域 `https`
  两类 origin 均被正确区分。诚实边界：跨域是单点测试注入、非用户真实占比，
  `mediaResourceTimeline` 仍空；按最坏情况维持 D5「只做 crossfade、均衡器搁置」。
- 阶段 2 仍未开工：前置③「用户确认 crossfade 灰度音源白名单」尚未满足，
  且 D3 切歌调度改动须独立提交 + 单独回归四条旁路功能。在此之前音频链路保持不动。

**crossfade 启用态真机验收（2026-12-06 深夜，补上「功能到底能不能用」）**：

- 背景：阶段 2 实现提交时的验证**全部在关闭态**跑（开关默认 false）。
  启用态从未被真机执行过一次 —— 一跑就查出两个致命 bug，
  证明「关闭态全绿」完全不能代表功能可用。这是本轮最重要的审计发现。
- **Bug 1（预取死锁）**：接线层把 gate 入参 `nextLocalFile` 与 `nextUrlReady` 绑成同值，
  纯模块按优先级先命中 `next-not-local`，而预取分支触发条件写的是
  `reason === "next-url-missing"` → 永远不成立 → 预取不触发 → URL 永远为空 →
  **交叉淡化永远不启动**。单元测试未发现，因为测试把两字段一起改，绕过了优先级差异。
  修复：两事实分离（`nextLocalFile` 由 `downloadData` 同步判定，`nextUrlReady` 是异步预取返回值），
  并补「只改一个字段」的 reason 契约单测。
- **Bug 2（接续位置恒 0）**：接续位置原按「下一首标称时长」推算，
  但本地音乐项**没有 `duration` 字段**（`parseLocalMusicItem` 不写它）→ 恒为 `undefined`
  → 退回首帧 0 → **下一首前 3 秒重播一遍**，交叉淡化的听感优势被完全抵消。
  修复：改用第二元素的**实际播放进度**（`crossfadeSecondaryPosition`），标称时长仅作上限裁剪。
- 验收方法：不依赖人工听感 —— CDP 高频采样两个 `<audio>` 元素的音量与进度，
  把「听感」转成可核查的量化证据。隔离性：只改 `tmp/acceptance-app` 独立 userData 的
  `config.json`，**不触碰用户真实便携版数据**。
- 结果 6 项全过：第二元素出现 / 主元素淡出（1→0.061）/ 第二元素淡入（0→0.939）/
  交叉后元素被摘除 / 主元素从 2.52s 接续（非 0）/ 关闭态零副作用。
  包络严格线性，两路音量恒和为 1，交叉窗口 2.45 秒。
- **诚实边界**：量化证据只证明包络数值正确，**不能替代耳朵的主观听感**（爆音、
  音量台阶感）；可视化开启时的 C1 互斥路径本轮未覆盖。
- 回归：1137 单测全过、tsc 0 错、conventions 通过、lint 0 error；
  真机 `verify:desktop` 7/7、`verify:isolation` 13/13、`verify:stage0` 五项 + 四项全过。

**G3 真实分布 + 切歌时序 + G4 三态观测（2026-12-07，补阶段 3 均衡器准入依据）**：

产物 `docs/stage0-baseline-g4-and-origin.json`（只含聚合统计与 origin，
不含歌名 / 曲目 ID / 完整音源 URL / 本机绝对路径）。

- **G3 真实分布**：真实便携版逐行双击播放 22 首，采集 `audio.currentSrc` 的 origin 分类 ——
  `file:` 10 首（**下载缓存命中**，`fetchMediaSource` 的 `preferLocal` 默认 true）+
  `http://127.0.0.1:<port>` 12 首（**本地转发服务改写 → 同源**）+ **跨域 CDN 0 首**。
  机制澄清：只有「既未下载、又无请求头」的源才保持 CDN 直链（真跨域）。
  这推翻了此前「假设跨域占多数」的保守前提 —— 但**不构成放开 D5 的理由**：
  样本 22 首 / 统计周期 1 天，真跨域组合恰好未被采到。
- **用户真实播放统计**（只读聚合）：36 首 / 24 次 / 5093 秒，
  全部来自 5 个在线插件平台（完整版搜索 / 酷狗 / 哔哩哔哩 / QQ / kuwo），无「本地」条目。
  注意 platform 是插件名、不等于 origin 类型 —— 同一插件的源可能被转发服务改写为同源。
- **切歌时序已补**（元素级媒体事件，只读挂监听，不改 src / 不调命令）：
  事件链 `emptied → waiting → loadstart → durationchange → loadedmetadata →
  loadeddata → canplay → playing → canplaythrough`；
  本地 `file:` 换源 ~54ms，同源转发 247–1091ms（波动大，含取源等待）。
  附带查明：`mediaResourceTimeline` 用 Resource Timing 采不到 `file:`，
  本地音源下恒空是**采集方式与音源类型不匹配**，不是 bug；
  故不改阶段 0 探针（须保持零触碰），改用独立元素级观测夹具。
- **G4 缺口性质查清**（三态实测：可视化关 / 改配置 / 真开窗口）：
  `alive` AudioContext **恒为 1** —— `startVisualizationService()` 在主窗口 bootstrap 中
  **无条件启动**、音频元素 `playing` 即 attach，分析链路在「可视化关闭」时已经存在。
  因此 `audioContextCount` **不能**区分可视化开/关；
  「使用强度」（打开频率 × 时长）本质是**长期行为统计**，需埋点而非单次基线。
  附带发现：**手改配置文件无法开启可视化**（主进程在窗口不存在时会把配置回写 false），
  必须走 UI 触发主进程建窗口。
- **准入结论**：均衡器继续搁置（D1/D5 不变）。但卡点性质已改变 ——
  从「数据缺失」转为「**观测维度不对**」：阶段 3 需要的是时间序列，不是快照。
  顺带给阶段 3 一条硬约束：若做需要在新源就绪前介入的均衡器（如预挂载），
  必须按在线源最坏情况（~1.1s）设计，不能按本地源（~54ms）。

**G4 埋点落地（2026-12-07，解开阶段 3 准入僵局）**：

- 背景：G4「可视化使用强度」是阶段 3 均衡器开工的**唯一卡点**。
  2026-12-07 前一轮观测已查明：`alive` AudioContext **恒为 1**
  （`startVisualizationService()` 无条件启动、元素 `playing` 即 attach），
  `audioContextCount` **不能**区分可视化开/关；
  「使用强度」本质是**长期行为统计**，单次基线永远答不了。
- 方案：加**长期埋点**，而不是再做一次单次观测。
  主进程是窗口生命周期的权威来源 —— 它在窗口显示 / 关闭的当口下发
  `VisualizationWindowOpened/Closed` command，主窗口只负责计时与落库。
  不用配置项推断：配置会被回写、有延迟、还会被手改。
- 实现：`src/renderer/core/visualization-usage/`（三层，与 play-stats 同构）
  - `pure.ts` —— 零依赖聚合：会话时长钳制（上限 12h 防「开着忘了关」污染）、
    最短 1s 防误触灌水、按自然日分桶、保留天数上限 400；
    强度分档 `never / rare / occasional / frequent`（阈值 30min / 5h，按**总时长**而非会话数 ——
    一天开 20 次每次 2 秒与一周一次每次 1 小时，后者才真的与均衡器冲突）。
  - `runtime.ts` —— 会话在**关闭时结算**（开着期间只记起始时间），
    这样崩溃 / 强杀不会把统计永久卡在一个会话里；重复开启事件忽略。
  - `index.ts` —— 装配：只订阅两个 command，不订阅播放器事件、不读播放状态。
- **隐私口径**：只记「什么时候开的、开了多久」，不记窗口位置 / 尺寸 / 效果名 /
  频谱数据 / 歌名。统计结果只有会话数、累计时长、活跃天数。
- 机器防线：48 项新单测（pure 30 + runtime 12 + assembly 6）。
  装配层额外断言「源码不出现 `captureStream` / `AudioContext` /
  `createMediaElementSource` / `crossOrigin` / `new Audio` / `AnalyserNode`」
  与「不出现 `trackPlayer` / `PlayerEvents`」—— 埋点不得碰音频链路。
- **真机验证**（隔离测试实例）：点可视化按钮 → 窗口 target 创建 →
  保持 8 秒 → 再点关闭 → 读 IndexedDB 得
  `sessions=1 / durationMs=8069 / days["2026-12-07"].sessions=1`，5 项判定全过。
- 准入结论变化：均衡器**暂不放开**，但卡点性质从「观测维度不对 / 无法观测」
  变为「**观测器就位，等待数据**」—— 埋点零成本零侵入，可长期挂着，
  累计时长跨过阈值后重跑 `summarizeUsage` 即得判据。
- 回归：1185 单测全过（原 1137 + 新 48）、tsc 0 错、conventions 通过；
  真机 `verify:desktop` 7/7、`verify:isolation` 13/13。

---

## 三、已确认做得好的地方

| 项 | 说明 |
| --- | --- |
| pure.ts 模式 | 纯逻辑与 I/O 彻底分离，测试可直接 node:test 加载 |
| 双段超时 | 代理建连 15s + 首字节 10s，区分 502/504 语义 |
| 版本归一化 | 能剥 `mf-v` 前缀，修过「检查更新永远显示最新」的 bug |
| 音源探测 | 错峰发起（hedged request）+ 整体预算控制 |
| 断流检测 | 用「进度不前进」识别静默断流，自动换源 |
| 便携版识别 | 检测 `portable/` 目录自动切换 userData 路径 |
| 多窗口独立 | 歌词/迷你/可视化各自窗口，互不阻塞 |
| 隐私治理 | 有 `scan-privacy-history.py` 等工具扫全历史 blob |

---

## 四、建议优先级

| 优先级 | 项 | 投入 | 收益 | 状态 |
| --- | --- | --- | --- | --- |
| P0 | 更新器加 SHA256 校验 | 小（半天） | 阻断供应链攻击 | ✅ 已完成 2026-12-05 |
| P1 | 权限请求按类型/来源白名单 | 小 | 收敛插件权限面 | ✅ 已完成 2026-12-05 |
| P1 | 歌单恢复输入校验 + 事务性 | 中 | 防止数据损坏 | ✅ 已完成 2026-12-05 |
| P2 | 长生命周期监听器 dispose 契约 | 中 | 消除潜在累积 | ✅ 已完成 2026-12-05 |
| P2 | 评估 contextIsolation 可行性 | 大 | 根本性安全提升 | ✅ 已评估并显式化 2026-12-05（结论：**已实际生效，无需迁移**；改为收敛残余权限面，见评估文档） |
| P3 | 高风险模块补测试 | 中 | 长期质量 | ✅ 部分完成 2026-12-05（四个零覆盖模块已补，Electron 集成层未覆盖） |
| P3 | 均衡器 / crossfade 等音频 DSP | 大 | 音效能力 | 阶段 0 只读探针 + 阶段 1 默认关闭骨架已落地（2026-12-06），D1–D5 已拍板；**DSP 本体仍不实现**，与「不碰音频链路」物理冲突，按阶段 0→4 独立交付并逐阶段真机回归 |

---

## 五、说明

本报告基于**静态代码审视**，未做动态渗透测试或运行时性能剖析。
「问题」指可改进点，不代表当前版本存在可被利用的漏洞。
上游 MusicFree 的设计取舍（如 nodeIntegration）有其历史原因，
本报告只评估其在本定制版使用场景下的风险。

**已完成项的验证强度**（2026-12-05 补充）：

| 项 | 验证方式 |
| --- | --- |
| P0 更新器 SHA256 校验 | 单元测试 + 真实 Release 的 `assets[].digest` 端到端查询验证；完整「下载 127MB → 哈希 → 比对」需在沙箱外跑 |
| P1 权限白名单 | 单元测试（24 项）+ Electron 25 类型定义逐字段核对；真机行为需人工触发权限弹窗确认 |
| P1 歌单恢复事务性 | 单元测试（24 项）+ **fake-indexeddb 提供真实 IndexedDB 的事务级验证**（10 项，含回滚逐项比对） |
| P2 监听器 dispose 契约 | 登记表单测（15 项）+ **Web 版 messageBus 真实实现的运行时验证**（7 项，含自递归静态防线）+ #51 补测：桌面 preload / 主进程 / 扩展 preload **三处真实实现的行为单测**（15 项，用模块钩子直接加载真实代码） |
| P3 高风险模块补测试 | 单元测试（106 项，覆盖 plugin-manager / downloader / window-manager / service-manager 四个零覆盖模块）+ 打包产物核对新逻辑已进包 |

---

## 六、已知边界：交叉淡入的音量台阶（2026-12-08 调查 / 2026-12-10 沉淀）

> 本节为后续补充（动态录音取证），**不属于 2026-12-05 静态审视的范围**，
> 也不改变第五节关于「基于静态代码审视」的边界说明。
>
> 记录的是一项**已定位、按约束不修**的已知遗留：**不是回归，不影响播放功能**。
> 完整证据链见 `docs/superpowers/specs/2026-12-06-crossfade-stage2-design.md` §8.5 / §8.6。

**现象**：开启「交叉淡入淡出」时，系统立体声混音录回的波形里，
`verify:crossfade-audio` 的「无音量台阶」判据未稳定通过；但同一次录音中
页面内 16ms 采样 `audio.volume` 是连续单调下降（每帧约 0.006、203 帧、
无跳变、无 500ms 平台），Web Audio 旁路在音频线程逐帧测得的包络同样平滑。
即 **DOM 层平滑、录音层有台阶**。

**已排除**：CDP 轮询的观测者效应（完全无轮询、无旁路的 `clean-record` 录音
仍报台阶）、系统 AGC / 整体增益（台阶点多频点对照无同步阶跃）、
素材本身与录音链路（恒定幅度素材、ffplay 播已知线性淡出经同一链路跳变帧 0）。
另两个真实缺陷与此无关且已修：包络阶梯化（缺陷 1，beta.10）、
交接静音（缺陷 2，beta.11 / beta.12）。

**定位与不确定性**：台阶既不在应用写入的 `audio.volume`，也不在音频渲染线程
拿到的值里，而产生在**「属性／音频线程值 → 系统立体声混音输出」之间的音频栈环节**。
可确证的边界仅是「应用代码层面已把包络写成连续的，台阶在其后的音频栈产生」。
Web Audio 旁路因 `createMediaElementSource` 接管音频路由，不能当作原生输出路径的
等价对照，故**未坐实到某个具体 Chromium 组件**，也不推翻「按用户实际听到的
声音判未通过」的结论。

**处置**：受 `AGENTS.md` 红线 4 约束（不给 `<audio>` 加 `crossOrigin`、
不改「全局音量 × 本地增益」模型、不碰音频路径），应用侧没有可继续修改的代码
路径。**不改产品代码、不改判据、不发版**，作为已知遗留保留。
复现脚本与证据在 `tmp/`（未入库）：`clean-record.js`、
`probe-webaudio-volume.js`、`no-poll-experiment.js`、
`tmp/audio-lab/out/capture-clean.wav`。
