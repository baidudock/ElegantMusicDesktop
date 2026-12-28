# 插件宿主能力通道 · D 阶段 M0 实施记录（2026-12-28）

> 关联：`docs/architecture/plugin-isolation-d-stage.md`（D 阶段方案）§4 M0
> 定位：**契约归一化 + 正式能力 API**——零进程变更、零破坏，为 M1（迁出主进程）铺路。
> 前置：`docs/architecture/plugin-escape-audit.md`（B+ 阶段审计与告知）

---

## 一、M0 做了什么、没做什么

### 做了

| # | 内容 | 落点 |
|---|---|---|
| 1 | 抽象能力契约与授权判定（纯模块） | `src/shared/plugin-manager/main/capability.pure.ts` |
| 2 | 实现 CapabilityBroker —— 主进程侧唯一宿主能力出口 | `src/shared/plugin-manager/main/capability-broker.ts` |
| 3 | 为插件注入正式 `host.*` API | `src/shared/plugin-manager/main/plugin.ts` |
| 4 | 宿主依赖探测（静态画像），给出 M1 迁移顺序 | `src/shared/plugin-manager/main/host-dependency.pure.ts` |
| 5 | 结果补救链接入 `callPluginMethod` 返回链 | `src/shared/plugin-manager/main/index.ts` |
| 6 | 只读通道：能力授权快照 | IPC `@shared/plugin-manager/get-capability-grants` |

### 明确没做（且是有意不做）

1. **不删 `Function()` 加载分支** —— 老插件（PlaylistOut）靠逃逸跑着的功能不能被打断；
   按方案，M2 才删。
2. **不阻断逃逸** —— M0 是「把正路修好」，不是「把歪路封死」；歪路要等 M1 才真正关掉。
3. **不改进程模型** —— 插件仍在主进程执行。

> 这条边界必须写死：M0 完成后，**主进程仍然执行插件代码**，
> 逃逸路径依然存在。真正的边界收口在 M1（`utilityProcess` 隔离）与 M2（删 legacy 分支）。

---

## 二、核心设计：授权判定全部在主进程侧

### 能力分级（与方案 §3.3 一致）

| 层级 | 能力 | 授予方式 |
|---|---|---|
| Tier 0 | `cheerio` / `axios` / `dayjs` 等纯计算与网络包 | 子进程内直接 require（M1 起生效） |
| Tier 1 | `musicfree/storage` / `env` / `getSourceHealth` / 日志 | 默认可用，经 broker |
| Tier 2 | 受限 `fs.read` / `fs.write` | **显式声明** + 审计等级非 critical + 路径白名单 |
| Tier 3 | `dialog.showOpenDialog` / `registerResultRescue` | **显式声明**，禁止插件接触 `ipcMain` / `BrowserWindow` |

### 判定链（`decideCapabilityGrant`，先否决后放行）

```
1. 能力标识未知            → 拒绝
2. 审计等级 = critical     → 拒绝 Tier 2/3（除非显式豁免）
3. 插件未声明该能力        → 拒绝
4. fs.write 未开 write     → 拒绝
5. fs 能力无 allowedRoots  → 拒绝
6. 全部通过                → 按能力所属层级授予
```

### 三条硬判据

1. **未登记 = 未授权。** 没在插件实例上声明能力的插件，走正路拿不到任何宿主能力。
   这是 Broker 存在的主要价值：老插件靠逃逸继续工作，但想走正路必须先声明。
2. **默认拒绝。** 空白名单、非正数上限、未知能力标识一律拒绝 ——
   「配置漏填」不等于「放开」。
3. **判定逻辑下沉纯模块。** 授权判定、路径判定全在 `capability.pure.ts`，
   可被 `node:test` 直接加载；I/O 只留在 Broker 里。

> 这是本仓库的第三次因「判定散在实现层」而误伤的教训延续
> （前两次：歌手档案匹配、三字中文歌名护栏）。

---

## 三、路径安全：四道闸门

`decideFileAccess` 逐项判定，任一不过即拒绝：

| 闸门 | 判据 |
|---|---|
| 路径归一 | 分隔符统一为 `/`，Windows 盘符 / UNC / POSIX 前缀分别处理 |
| 边界检查 | `isPathInsideRoot` **边界感知**：`/a/bc` 不算在 `/a/b` 内；大小写不敏感 |
| 扩展名 | 白名单默认 `.json` / `.m3u` / `.m3u8` / `.txt`；**空白名单一律拒绝** |
| 大小 | 默认上限 2 MB；非正数上限退回默认值（**不关闭闸门**） |

### 相对路径解析用标准 resolve 语义

`resolveAgainstRoot("C:/data", "../../etc/passwd")` → `C:/etc/passwd`（真实落点），
越界与否由 `isPathInsideRoot` 判定。

> **订正一处设计错误**：最初实现想「保留前导 `..` 以便判定越界」，
> 但那与真实文件系统行为不符。算出真实落点再由边界判定拒绝，才是可验证的事实判据。
> 单测里两种写法的差异被直接断言，已修正。

---

## 四、宿主依赖探测（M0 第 4 项契约测试）

### 为什么用静态探测而不是「在纯 Node 里加载」

方案原文写的是「在纯 Node 环境加载插件，断言不依赖 `process.mainModule` / `electron`」。
实现时发现这个判据**在逻辑上无法证伪**：

> 要在纯 Node 里加载插件，就得先提供一套假的 `process` / `electron` ——
> 而**一旦提供了假对象，插件就一定能拿到它们**，
> 「不依赖」这个命题无法通过「提供它」来证明。

所以判据反过来：**在提供任何宿主对象之前，先看代码里有没有伸手要**。
这与 `escape-audit.pure.ts` 是同一套方法论，但关注点不同：

- escape-audit 判「有没有逃逸路径」（有 = 风险）；
- 宿主依赖探测判「有没有依赖宿主对象」（有 = 迁到隔离进程时会断）。

### 探测类别与迁移判据

| 类别 | 迁移判据 |
|---|---|
| `process.mainModule` / `electron` / `require-fs` / `require-child-process` / `dynamic-import` | **硬阻塞** —— 必须先改造 |
| `process`（字段读取） / `globalThis` | **可延后** —— 可先用正式 API 顶住 |

`classifyMigrationReadiness` 据此给出每个插件的 `ready` / `blockers` / `deferrable`，
**这就是 M1 的迁移顺序**。

### 探测与审计的一致性

验收脚本断言：**依赖画像含硬依赖的插件，逃逸审计等级不可能是 clean**。
两条独立链路（静态特征匹配）交叉验证，防单侧漏判。

---

## 五、结果补救链：替代 `ipcMain._invokeHandlers` 改写

PlaylistOut 原来的做法：加载时改写 `ipcMain._invokeHandlers` 里的
`@shared/plugin-manager/call-plugin-method`，在取源失败时接管并兜底换源。

M0 给出的正路：

```ts
// 插件侧：只登记回调，不接触 ipcMain
host.registerResultRescue({
    platforms: ["qq"],
    handler: (method, args, result) => { /* 兜底换源 */ },
});
```

宿主侧在 `callPluginMethod` 拿到返回值后调用该链（按注册顺序，前一个的输出是后一个的输入）。

> **零回归保证**：没有任何插件注册时，这条链是空转，不改变既有行为。
> 现有 PlaylistOut 仍在用老方法，两者并存不冲突。

---

## 六、验证

| 项 | 结果 |
|---|---|
| 单测 `capability.pure.test.ts` | **48/48** |
| 单测 `host-dependency.pure.test.ts` | **18/18** |
| 全量 `npm test` | **2091 / fail 0 / cancelled 0** |
| `npx tsc --noEmit` | 0 错 |
| `npm run verify:conventions` | 通过（92 个 pure 模块） |
| `npx eslint ./src --no-fix` | **0 error**（309 warning 为历史基线） |
| 真机 `verify:plugin-capability`（新增） | 见下方「验收判据」 |

### 真机验收判据（`npm run verify:plugin-capability`）

1. `getCapabilityGrants` 只读通道可用；
2. 现有插件正常加载（≥11，零回归）；
3. 每个插件都有授权记录；
4. **未声明的能力一律拒绝**；
5. **审计 critical 的插件不授予 Tier 2/3**；
6. 审计等级分布不变（clean + critical 并存）；
7. 每个插件都有宿主依赖画像；
8. 依赖画像与审计等级一致（硬依赖必非 clean）；
9. 迁移就绪度已计算（存在可直接迁出的插件）；
10. 插件方法调用链未被结果补救链破坏。

---

## 七、遗留与下一步

### 遗留

1. **主进程仍执行插件代码** —— M0 的正路已通，歪路仍在。M1 才关。
2. **PlaylistOut 未迁移** —— 仍靠 `process.mainModule` 逃逸读本地歌单，
   审计等级 critical，不授予 Tier 2/3。它是 M2 的唯一外部依赖：
   - 路径①：与上游作者协作提 PR；
   - 路径②：在本 fork 维护补丁版本。
3. **插件能力声明尚无 UI** —— 目前只能通过只读 IPC 通道查看，设置页未加展示。

### 下一步（M1）

1. 新增 `utility-process/plugin-host-entry.ts` 子进程入口；
2. `PluginManager` 按 `migrationReadiness.ready` 选 `utilityProcess` 或 legacy 分支；
3. 主进程 `Function()` 仅在 legacy 分支保留，调用前强制 `escapeAudit` 留痕；
4. 崩溃处理：`exit` 事件 → 日志 + 自动重启一次 + 插件列表标红。

---

## References

- `docs/architecture/plugin-isolation-d-stage.md`（2026-12-23，D 阶段方案，本文实施其 §4 M0）
- `docs/architecture/plugin-escape-audit.md`（2026-12-23，B+ 阶段审计与告知）
- `src/shared/plugin-manager/main/capability.pure.ts`（2026-12-28，能力契约与授权判定）
- `src/shared/plugin-manager/main/capability-broker.ts`（2026-12-28，主进程侧唯一能力出口）
- `src/shared/plugin-manager/main/host-dependency.pure.ts`（2026-12-28，宿主依赖探测）
- `src/shared/plugin-manager/main/plugin.ts`（2026-12-28，`host.*` 注入与能力登记）
- `src/shared/plugin-manager/main/index.ts`（2026-12-28，结果补救链与只读快照通道）
- `scripts/verify-plugin-capability.js`（2026-12-28，真机验收）
