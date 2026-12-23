# Electron 升级阶段 1 可行性与环境诊断报告

> 日期：2026-12-21
> 触发：`docs/review-2026-12-16.md` §4.1 架构审视将「Electron 升级路线」列为最高优先级技术债，
> 阶段 1 的关键前置是「恢复原生模块重编译」。本报告记录该前置的实测结论。
> 状态：**诊断完成，未改任何源码 / 构建配置 / 便携版产物**。
> 用户决策：先只落文档与诊断，暂不切换配置。

---

## 一、结论摘要

| 项 | 结论 | 置信度 |
| --- | --- | --- |
| 阶段 1 是否可在当前环境执行 | **否** —— 存在环境硬阻塞 | 事实（实测） |
| 阻塞点 1 | 本机 MSVC C++ 编译器本体缺失（BuildTools 的 `VC/Tools/MSVC/14.44.35207` 仅含 6.6 MB 的 `include/` 与 `Auxiliary/`，缺 `bin/Hostx64` 下的 `cl.exe`/`link.exe`） | 事实（文件系统检查） |
| 阻塞点 2 | `better-sqlite3@12.1.1` 无 Electron 25 / ABI 116 的预编译包 | 事实（prebuild-install 实测） |
| 阻塞点 3 | 一旦启用 `rebuildConfig`，打包必触发 node-gyp 并失败，且**会删除现有可用的 `.node`** | 事实（隔离实测） |
| 当前版本是否稳定 | 是 —— `onlyModules: []` 跳过重编译，现成的 ABI 116 二进制与 Electron 25 匹配 | 事实（ABI 符号读取） |
| 是否改动了工作树 | 否 —— 全部实测在临时目录进行，已清理 | 事实 |

**一句话**：阶段 1 的方向正确，但前置条件（可工作的 C++ 工具链或可下载的匹配预编译包）在当前环境不成立；
强行切换配置会破坏用户正在使用的便携版，因此本轮只落诊断、不落改动。

---

## 二、现状基线

### 2.1 构建配置

`forge.config.ts:26-27`：

```ts
// 空数组 = 跳过所有原生模块重编译：better-sqlite3 / sharp 直接用预编译的 .node
rebuildConfig: { onlyModules: [] },
```

`@electron/rebuild@3.6.0`（由 `@electron-forge/core@6.4.1` 以 `^3.2.10` 传递依赖安装，无需新增到 `package.json`）
的 `module-walker.js:99` 判定：

```js
if (this.prodDeps[...] && (!this.onlyModules || this.onlyModules.includes(modulePath))) {
    this.modulesToRebuild.push(realPath);
}
```

`onlyModules: []` 是 truthy 空数组 → `!this.onlyModules` 为 `false`，`includes()` 恒为 `false`
→ **一个模块都不加入重编译队列**。此即「恰好能用」状态的成因。

### 2.2 ABI 对照（来源：`node-abi`，经 `@electron/rebuild` 内部使用）

| 目标 | ABI | 说明 |
| --- | --- | --- |
| Electron 25.3.0 | **116** | 当前版本 |
| Electron 26.0.0 | **116** | 与 25 相同，理论上不触发 ABI 断裂 |
| Electron 27.0.0 | **118** | 首个 ABI 变化点 |
| 本机 Node v22.23.4 | 127 | 与 Electron 目标无关，仅用于运行构建工具 |

> 注：Electron 的 ABI 编号体系独立于 Node。Electron 25 虽内置 Node 18（Node ABI 108），
> 但其模块 ABI 为 116，不可混用两套编号。

### 2.3 当前二进制实测

| 文件 | 大小 | 模块注册符号 | 判定 |
| --- | --- | --- | --- |
| `release/portable/resources/app/.webpack/renderer/native_modules/build/Release/better_sqlite3.node` | 1,889,280 B | `register_module_v116` | 与 Electron 25 ABI 116 匹配 ✅ |
| `release/portable/resources/app/node_modules/sharp/build/Release/sharp-win32-x64.node` | 410,624 B | 无 `register_module_vN` | N-API 模块，ABI 无关 ✅ |

**关键澄清**：`sharp@0.32.6` 的 `package.json` 声明 `binary.napi_versions: [7]`，
是 Node-API 模块，**不受 Electron ABI 变化影响**。原审视文档 §4.1 建议的
`onlyModules: ["better-sqlite3", "sharp"]` 中，`sharp` 一项并无必要，且强制重编译反而增加失败面。

### 2.4 依赖面

`better-sqlite3` 被以下文件引用（三条业务链路的底座）：

| 文件 | 链路 |
| --- | --- |
| `src/shared/database/preload.ts` | 主歌单数据库 |
| `src/shared/database/preload-backup.ts` | 备份恢复 |
| `src/webworkers/db-worker/index.ts` | 本地音乐扫描（worker） |
| `src/server/library/store.ts` | 网页版服务端库 |
| `src/main/window-manager/index.ts` | 窗口管理侧的库访问 |

`better-sqlite3@12.1.1` 的 `engines` 声明为 `node: 20.x || 22.x || 23.x || 24.x`，
**不含 Node 18**；这与 Electron 25 内置的 Node 18 存在版本声明冲突，是升级时的潜在次生问题。

---

## 三、实测过程与证据

所有实测在 `%TEMP%/rebuild-trial*` 隔离目录进行，复制 `node_modules/better-sqlite3` 后操作，
未触碰工作树。测试目录已删除。

### 3.1 尝试一：强制重编译（`force: true`）

```
$ node trial.js   # rebuild({ electronVersion: "25.3.0", onlyModules: ["better-sqlite3"], force: true })
Error: Could not find any Visual Studio installation to use
    at VisualStudioFinder.fail (node-gyp/lib/find-visualstudio.js:122:47)
REBUILD FAIL: node-gyp failed to rebuild 'better-sqlite3'
```

### 3.2 尝试二：常规重编译（`force: false`，即 forge 默认）

```
$ node trial2.js  # 同上，force: false
binary exists before: true
RESULT: FAIL - node-gyp failed to rebuild 'better-sqlite3'
binary exists after: false     ← 关键：失败的编译删除了原有 .node
```

**这是本次诊断最重要的发现**：`@electron/rebuild` 的跳过条件
（`module-rebuilder.js:54` `alreadyBuiltByRebuild()`）依赖 `.electron-rebuild-metadata` 文件；
当前二进制由 prebuild-install 下载，无此元数据，故**不会跳过**，仍进入 node-gyp。
而 `module-walker.js:31-37` 对 prod 模块无条件纳入遍历。因此只要启用 `rebuildConfig`，
打包就必然触发编译；编译失败后二进制被删除 —— **用户便携版会直接失去数据库能力**。

### 3.3 尝试三：下载预编译包

```
$ node prebuild-install/bin.js --target=25.3.0 --runtime=electron --arch=x64 --tag-prefix=v --force
prebuild-install warn install No prebuilt binaries found
  (target=25.3.0 runtime=electron arch=x64 platform=win32)
```

`better-sqlite3@12.1.1` 发布于 2025 年，彼时 Electron 25 已 EOL，官方未发布对应预编译包。

### 3.4 工具链检查

| 组件 | 状态 | 说明 |
| --- | --- | --- |
| Python 3.13.14 | ✅ 可用 | — |
| node-gyp 9.4.1 | ✅ 可用 | 仓库自带 |
| Windows SDK 10 | ✅ 目录存在 | `C:\Program Files (x86)\Windows Kits\10` |
| VS 2022 BuildTools | ⚠️ 部分安装 | 17.14.34 已装，但 `VC/Tools/MSVC/14.44.35207` 仅有 `include/` 与 `Auxiliary/`，缺 `bin/Hostx64` 编译器本体 |
| `cl.exe` / `link.exe` | ❌ 缺失 | 全 VS 目录递归搜索无结果 |
| `vswhere.exe` | ✅ 存在 | `C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe` |

即：MSVC 编译器本体未安装。**这是本机环境的硬限制，无法在项目内无侵入解决。**

---

## 四、分阶段推进方案

保留原审视文档 §4.1 的阶段划分，补充前置条件与风险闸门。

### 阶段 0：基线冻结（已完成）

- 现状行为清单：`docs/desktop-audit.md` + 全套 `verify:*` 脚本
- 本报告 §2 记录 ABI 与二进制基线

### 阶段 1：恢复重编译能力（当前阻塞）

**前置条件（二选一）**：

| 方案 | 动作 | 代价 / 风险 |
| --- | --- | --- |
| A. 补全 MSVC | 安装 Visual Studio 2022 Build Tools 的「使用 C++ 的桌面开发」工作负载 | 数 GB 下载；需管理员权限；沙箱可能拦截安装器（参见项目记忆中 Inno Setup 的前例） |
| B. 换免编译依赖 | 评估带 N-API 预编译包的 SQLite 实现，或降级到有 Electron 25 预编译的 better-sqlite3 版本 | 改动面较大；需重新验证三条数据库链路 |

**前置满足后才执行配置切换**：

```ts
// forge.config.ts —— 仅在工具链就绪后启用
rebuildConfig: { onlyModules: ["better-sqlite3"] },  // sharp 是 N-API，无需列入
```

切换后必须验证：

1. `npm run package` 成功，`out/.../better_sqlite3.node` 的 `register_module_vN` 仍为 116；
2. 真机 `verify:desktop` 7/7；
3. 歌单数据库读写、备份恢复、本地音乐扫描三条链路手工冒烟。

### 阶段 2：Electron 25 → 26（ABI 不变，低风险）

- 26 与 25 同为 ABI 116，理论上二进制兼容；
- 仍需全套 `verify:*` 回归，确认 Chromium 行为差异（音频、拖拽、缩放）无回归。

### 阶段 3：Electron 26 → 27（ABI 116 → 118，真正考验）

- 此步才真正检验阶段 1 建立的重编译能力；
- 必须先在阶段 1 验证通过，否则歌单库整体失效。

---

## 五、为何不直接在本次切换配置

1. **破坏性明确**：实测 `force: false` 编译失败会删除现有 `.node`，用户便携版将失去数据库能力；
2. **无法回滚到可用状态**：当前 ABI 116 二进制的来源已不可复现（无对应 prebuild、无编译工具链），
   一旦删除无法在环境内重建；
3. **不符合项目约定**：用户 12-16 约定「改动先落便携版再真机验证」——
   一个已知会导致打包失败的改动不应落到便携版；
4. **收益不紧迫**：当前版本稳定，Electron 升级是技术债而非功能缺陷，不值得以可用性为代价抢进度。

---

## 六、补装 MSVC 的实测尝试（2026-12-23）

用户选择「补全 MSVC 工具链后执行阶段 1」，遂尝试安装 `Microsoft.VisualStudio.Workload.VCTools`。
**三条系统级安装路径均在 WorkBuddy 沙箱内受阻**：

| 路径 | 结果 | 证据 |
| --- | --- | --- |
| `winget show Microsoft.VisualStudio.2022.BuildTools` | 卡在 msstore 源，2m23s 无响应，终止 | `搜索源时失败: msstore` |
| VS Installer `modify --passive` / `--quiet`（未提权） | **退出码 5007** | `%TEMP%/dd_installer_20261223190320.log`：`Commands with --quiet or --passive should be run elevated from the beginning`；`iselevated: False` / `isadmin: True` |
| VS Installer `Start-Process -Verb RunAs`（提权） | **拒绝访问** | `An error occurred trying to start process ... 拒绝访问`（沙箱拦截提权） |

> 附：`Start-Process -ArgumentList` 传含空格的 `--installPath` 时须显式加引号，否则退出码 87（参数无效）。

**结论**：VS Build Tools 2022（17.14.34）已安装，但 C++ 编译器本体的补装必须由用户
在**沙箱外**手动执行（下方命令），随后由助手重跑隔离测试并切换配置。

### 沙箱外手动安装命令（PowerShell，以管理员身份运行）

```powershell
& "C:\Program Files (x86)\Microsoft Visual Studio\Installer\setup.exe" `
  modify --installPath "C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools" `
  --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended --passive --norestart
```

完成后检查 `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\<ver>\bin\Hostx64\x64\cl.exe` 是否存在。

### 同期状态核实（2026-12-23）

- **选项 2「线上发版同步」已完成**：并行工作已发布 `1.0.0-beta.25`
  （tag `mf-v1.0.0-beta.25`，2026-12-22 11:30 UTC，4 个资产齐全：便携 zip / payload.7z /
  安装版 / 在线安装版），无需重复发版。
- 工作树另有并行改动 `src/main/proxy-config/pure.ts`（+8 行），未触碰。

---

## 七、改动清单

本轮**未修改任何源码、配置或产物**。新增文件仅本报告（12-23 补入 §6 并订正 VC 目录表述）：

| 文件 | 说明 |
| --- | --- |
| `docs/architecture/electron-upgrade-readiness.md` | 本文档 |

临时测试目录 `%TEMP%/rebuild-trial*` 与 `%TEMP%/electron-rebuild-check.js`（预置的隔离测试脚本）
未污染仓库；`git status` 工作树除本报告与并行改动外干净。

---

## 八、遗留建议

1. 若决定走方案 A（补全 MSVC），安装后**先重跑本报告 §3.1 的隔离测试**，
   确认 `force: false` 能在无预编译包的情况下成功产出 ABI 116 二进制，再切换配置。
2. 无论走哪条路，切换 `rebuildConfig` 前先把当前可用的 `better_sqlite3.node`
   备份到 `tmp/` 之外（如 `docs/` 外的受控位置），作为回滚锚点。
3. `sharp` 是 N-API 模块，后续升级不必为其配置重编译；原审视文档 §4.1 的建议需据此订正。
4. `better-sqlite3@12.1.1` 的 engines 不含 Node 18，升级 Electron 时需关注其运行期兼容性，
   不能只看 ABI 数字匹配。
