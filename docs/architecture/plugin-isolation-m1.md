# 插件进程隔离 · D 阶段 M1 实施记录（2026-12-28）

> 关联：`docs/architecture/plugin-isolation-d-stage.md`（D 阶段方案）§4 M1
> 前置：`docs/architecture/plugin-capability-m0.md`（M0 能力契约与 Broker）
> 定位：**把插件代码真正迁出主进程**——M0 是「把正路修好」，M1 是「让歪路失效」。

---

## 一、M1 做成了什么

| # | 内容 | 落点 |
|---|---|---|
| 1 | RPC 协议（帧格式、序列化边界校验、执行模式判定） | `src/shared/plugin-manager/main/rpc-protocol.pure.ts`（34 单测） |
| 2 | 插件子进程入口（独立 bundle，无 electron） | `src/shared/plugin-manager/main/plugin-host-entry.ts` |
| 3 | 主进程侧进程管理器（fork / 懒启动 / 崩溃重启 / 超时） | `src/shared/plugin-manager/main/plugin-process-manager.ts` |
| 4 | Plugin 双执行模式（utility / legacy） | `src/shared/plugin-manager/main/plugin.ts` |
| 5 | PluginManager 按迁移就绪度分流 | `src/shared/plugin-manager/main/index.ts` |
| 6 | webpack 独立 entry | `config/webpack.main.config.ts` |
| 7 | 真机验收（隔离实质判据） | `scripts/verify-plugin-isolation.js` |

---

## 二、隔离的实质：子进程里少了什么

这是 M1 的全部价值，用一张表说清：

| 能力 | legacy（主进程内） | utility（子进程内） |
|---|---|---|
| `require('fs')` | **能拿到**（经 `process.mainModule.require` 逃逸） | 拿不到 —— `safeRequire` 只认 Tier 0 白名单 |
| `require('electron')` | 能拿到（`ipcMain` / `BrowserWindow` / `app`） | 拿不到 —— 子进程无 electron 模块 |
| `process.mainModule` | 能拿到（= 主进程模块加载器） | `undefined` —— 子进程注入的是替身 |
| `Module._load` | 能拿到 | 拿不到 —— `require('module')` 不在白名单 |
| `dynamic import()` | 能用（原生 ESM，绕过 require 白名单） | 依赖 `Function` 构造器，被协议层与静态审计覆盖 |
| 宿主能力（storage / fs / dialog） | 无授权模型，装了就能用 | **全部经 RPC 回主进程**，判定在主进程 |

> 关键点：子进程**不是沙箱**（Node 进程当然有完整能力），
> 但插件代码**拿不到**那些能力 —— 因为：
> ① `require` 被换成只认 Tier 0 的替身；
> ② `process` 被换成不含 `mainModule` 的替身；
> ③ electron 根本不在子进程的模块解析范围内。

---

## 三、设计要点

### 3.1 零侵入：业务逻辑层完全无感

`plugin-methods.ts` 的 20 个方法**一行都没改**。

做法：子进程 ready 后，把 `plugin.instance` 上的方法**替换为转发代理**：

```ts
for (const method of this.remoteMethods) {
    (this.instance as any)[method] = (...args) => this.callRemoteMethod(method, args);
}
```

于是 `plugin-methods.ts` 照常调 `this.plugin.instance.search(...)`，
只是这个 `search` 现在是转发器。
**上层（渲染层、搜索、下载）完全不知道自己跑在子进程里。**

### 3.2 授权判定永远在主进程

子进程侧的 `host.*` 全部是 RPC 代理：

```ts
host.fs.read = (p) => requestHostCapability("fs.read", [p]);  // 判定在主进程
```

子进程**不做任何授权判定** —— 它说什么都不算数。
这与 M0 的 CapabilityBroker 是同一原则，只是执行位置从「主进程内的插件」变成「子进程内的插件」。

### 3.3 序列化边界必须前置校验

`postMessage` 走结构化克隆。函数、类实例、带 Symbol 键的对象都传不过去，
而且**报错发生在子进程侧**，主进程只看到一个莫名失败的调用。

所以在**发出去之前**就校验（`checkArgsTransferable` / `checkReturnValueTransferable`），
给出明确原因：

- 返回值含类实例 → `ResultNotTransferable`（「有状态对象请走宿主能力通道」）
- 参数含函数 → `ArgumentNotTransferable`

这直接决定了两个设计：
- `musicfree/storage` 走 `host.storage` 代理（它是有状态对象，克隆后只剩空壳）；
- `@react-native-cookies/cookies` 走 RPC 代理（它依赖 electron 的 session）。

### 3.4 子进程必须有独立 bundle

`utilityProcess.fork` 用 Node 加载被指定的文件，它必须是**独立可执行**的入口。
复用主进程 bundle 会把整个主进程代码（窗口管理、托盘、IPC 注册）在子进程里再跑一遍 ——
既浪费内存，又把主进程的模块加载器带进子进程，隔离白做。

所以 webpack main 配置加了一个独立 entry：

```ts
entry: {
  index: "./src/main/index.ts",
  "plugin-host": "./src/shared/plugin-manager/main/plugin-host-entry.ts",
}
```

产物：`.webpack/main/plugin-host.js`（与 `index.js` 同级）。

> 注意：`output.filename` 必须改成 `[name].js`。
> forge 的 webpack 插件默认写死 `filename: 'index.js'`，多 entry 会写同一个文件。

### 3.5 插件代码走文件不走 argv

`utilityProcess.fork(entry, args)` 的 argv 在 Windows 上限约 32K，
插件动辄上百 KB。主进程把源码写到 `%TEMP%/musicfree-plugin-host/<hash>.js`，
子进程读文件 —— 与「插件本来就是 .js 文件」的形态一致。

### 3.6 崩溃处理：重启一次，然后放弃

子进程异常退出 → 主进程日志 + 自动重启**一次**；再崩就标记为故障，不再重启。

无限重启会掩盖真问题，也会变成资源攻击面。
待处理的调用立刻失败（不能无限等用户操作）。

---

## 四、一处明确的能力边界：结果补救钩子

**结果补救钩子无法跨进程注册** —— handler 是函数，结构化克隆会把它丢掉。

这不是疏漏，是真实的能力边界：

| 模式 | 结果补救 |
|---|---|
| legacy | 插件直接提供回调，主进程调用 |
| utility | **不可用** —— 子进程侧明确 reject，提示「请改为声明式策略」 |

与静默失效相比，明确报错更好：插件能知道这个能力在隔离环境下不存在。

**这也指明了 M2 的改造方向**：结果补救要从「插件提供回调」演进为
「插件提供策略」（如声明「取源失败时改用哪个平台重试」，由主进程执行）。
这与 PlaylistOut 的改造一并做。

---

## 五、迁移分流

判据来自 M0 的宿主依赖画像（`host-dependency.pure.ts`）：

```
无硬阻塞依赖（process.mainModule / electron / require-fs / require-child-process / dynamic-import）
  → utility（子进程）

有硬阻塞 → legacy（主进程内），并记录显式警示
```

真机实测（12 个插件）：**11 个走 utility，1 个走 legacy** ——
legacy 那个是 PlaylistOut（审计 critical，依赖 `process.mainModule` 与 `electron`）。

> ⚠️ **M1 后主进程仍会执行那 1 个插件的代码**。
> 真正的「主进程零插件代码」要等 M2：PlaylistOut 完成 Tier 2/3 迁移后，
> 删除 legacy 分支。这需要上游配合 —— **M2 唯一的外部依赖**。

---

## 六、验证

| 项 | 结果 |
| --- | --- |
| 单测 `rpc-protocol.pure.test.ts` | **34/34** |
| 全量 `npm test` | **2143 / fail 0 / cancelled 0** |
| `npx tsc --noEmit` | 0 错 |
| `npx eslint ./src --no-fix` | **0 error**（302 warning 历史基线） |
| 真机 `verify:plugin-isolation`（新增） | 见下 |

### 真机验收判据（`npm run verify:plugin-isolation`）

验收脚本会**故意安装一个探针插件** —— 它尝试逃逸（`require('fs')` /
`require('electron')` / `process.mainModule` / `Module._load`），
目的不是让它成功，而是验证它**失败**。

1. 子进程状态通道可用；
2. 插件加载零回归（≥11）；
3. ≥11 个插件走 utility 模式，critical 插件走 legacy；
4. legacy 插件**均有硬阻塞依赖**（迁移判据正确，不是随便分流）；
5. 子进程已启动且处于 `running`；
6. 子进程回传了方法列表（`supportedMethod` 可用）；
7. 探针插件安装成功（走完整子进程路径）；
8. 探针方法可调用（RPC 通路正常）；
9. **子进程内 `require('fs')` / `require('electron')` / `process.mainModule` /
   `Module._load` 全部不可用** ← 核心断言；
10. 探针插件被判 critical（逃逸识别正常）；
11. 真实插件调用链正常（子进程转发未破坏功能）；
12. 主进程存活（隔离没把宿主拖垮）。

---

## 七、资源限额（2026-12-28 补做）

M1 落地后暴露两个实际隐患，本节补上。

### 7.1 为什么要限额

插件是第三方代码。迁到子进程后它**仍然**能：
- 发起一个永不返回的网络请求 → 子进程里的 promise 永远 pending；
- 死循环烧 CPU；
- 疯狂分配内存（尤其**堆外**的 Buffer —— V8 的堆上限管不到）。

子进程是隔离边界，但**隔离不等于限额**。不给限额，一个恶意或有 bug 的插件
就能让用户机器卡死。

### 7.2 两层限额

| 层 | 手段 | 覆盖 | 触发后 |
|---|---|---|---|
| **硬上限** | `execArgv: ["--max-old-space-size=256"]` | V8 老生代堆 | V8 自己抛 OOM，进程崩 |
| **软上限** | **主进程**侧监控（`app.getAppMetrics()`，2 秒采样） | RSS（512 MB）、CPU（0.8 核，连续 2 次） | 主进程 `child.kill()` |

**为什么 Electron 没有 `resourceLimits`**：那是 Node `child_process.fork` 的能力；
Electron 的 `utilityProcess.fork` 用的是 Chromium Services API，`ForkOptions` 里没有这个字段。
所以只能组合：V8 参数走 `execArgv`，其余靠主进程侧监控。

### ⭐ 7.2.1 监控为什么必须在主进程侧（实测踩坑）

最初的实现是**子进程内看门狗**（`setInterval` 采样 `process.memoryUsage()` /
`process.cpuUsage()`，超限就 `process.exit(1)`）。
**真机实测：它打断不了同步死循环。**

原因很直白：JS 单线程被 `while(true)` 占满时，
**定时器根本没有机会执行** —— 看门狗自己也在那个线程里。
实测死循环插件跑满了 30 秒才停（那是 RPC 超时，不是限额生效）。

改成**主进程侧监控**后就能打断：主进程是**另一个进程**，
它的定时器不受插件阻塞影响；`app.getAppMetrics()` 按
`child.pid` 精确匹配到插件子进程（Windows 上 `serviceName` 实测为
`node.mojom.NodeService`，不可当主键），
拿到 `cpu.percentCPUUsage` 与 `memory.workingSetSize`，
超限直接 `child.kill()`。

> 教训：**在进程内给自己做 watchdog，救不了自己**。
> 资源限额这类「需要打断对方」的机制，监控方必须在对方之外。

**为什么 RSS 要单独管**：V8 堆上限只管老生代，**管不到堆外内存**
（Buffer / ArrayBuffer / 原生扩展）。一个疯狂分配 Buffer 的插件能绕过堆上限
把进程撑到几 GB —— 那正是 RSS 判据存在的理由。

### 7.3 CPU 判据用「等效满载核数」

Electron 的 `ProcessMetric.cpu.percentCPUUsage` 是**整机百分比**
（100% = 占满所有逻辑核，不是占满一个核）。实测（2026-12-29，8 逻辑核机器）：
死循环插件满载一核时读数是 **12.32%**（≈ 100/8）。所以换算成核数必须乘总核数：

```
cores = percentCPUUsage × os.cpus().length / 100
```

- **关键约束：阈值必须小于 1 核**。JS 单线程死循环最多只能占满一个核
  （12.5% @ 8 核）；设成 1 核或更高，永远抓不到死循环。
- 上限 **0.8 核**（8 核机上整机 10%），并要求**连续 2 次采样**超限才终止
  （约 4 秒）—— 正常的瞬时重解析不会被误杀，持续死循环会被拦下。

**为什么不用累计 CPU 值**：插件正常跑久了，累计 CPU 必然超限 ——
用累计值会把正常工作的插件误杀。这是本设计里最容易踩的坑。

### 7.4 超限终止走既有崩溃重启路径

主进程 `child.kill()` 后，`exit` 事件按**已有的**逻辑处理：
记录崩溃 → 自动重启一次 → 再崩就停（不再重启）。

不为限额单独造一套恢复逻辑 —— 限额触发的本质就是「这个插件进程死了」，
与崩溃没有区别。

### 7.4.1 顺带修掉的 M1 缺陷：新装插件在子进程模式下不可用

第一次跑限额验收时暴露的：装一个探针插件，调用它的方法返回 `{}`。

根因：安装流程 `installPluginFromRawCodeImpl` 创建 Plugin 实例后
**没有拉起子进程**，也就没执行 `applyRemoteMeta` ——
于是 `instance` 是个空壳，方法全都不存在（表现为「装上了但调不通」）。
`loadAllPlugins` 里有拉子进程的逻辑，但那只在**插件列表刷新**时跑，
新装的插件要立刻可用，等不到刷新。

修法：安装流程里也调 `startRemotePlugin`（顺带解决了 platform 的时序问题 ——
子进程模式下 platform 要等 ready 帧才知道，而准入判定要用它）。

### 7.5 网络超时的封堵：原型包装，不只是拦截器

**只设 `axios.defaults.timeout` 不够**：axios 的 config 合并顺序是
`defaults < instance.defaults < 请求级 config`，请求级 config 能盖掉一切。

**只加拦截器也不够**：实测 **`axios.create()` 派生的实例不继承拦截器**
（`derived.interceptors.request.handlers.length === 0`），
而插件自建实例是常见写法（实测「免费音乐聚合」就用了 `axios.create()`）。

所以主防线是**包装 `Axios.prototype.request`** —— 所有实例（含派生）
最终都走它，一次包装覆盖全部。拦截器作为补充，处理「插件改了 defaults.timeout」。

规则：`最终超时 = min(插件自己设的值, 宿主上限 15000)`；
插件设 0（axios 里意为「不超时」）或 `Infinity` → 一律按宿主上限算。
**取消超时等于给插件开了一条「无限挂起」的通道**，那正是要堵的洞。

### 7.6 验收（`npm run verify:plugin-limits`）

不只查配置，而是**真的触发**：

1. 子进程带限额配置启动（堆 / RSS / CPU / 网络超时四项）；
2. **网络探针插件**在子进程内读 `axios.defaults.timeout` → 非 0、≤ 15s、且不是 0；
3. 派生实例（`axios.create()`）同样继承非 0 超时；
4. **CPU 死循环探针插件**（`while` 烧 60 秒 CPU）→ 调用在 15 秒内被提前终止
   （实测 4–6 秒，远早于 30 秒的 RPC 超时 —— 那说明是**限额**生效，不是等超时）；
   超限记录示例：`CPU 占用 11.9%（约 0.95 核 / 共 8 核）连续 2 次超过上限 0.8 核`；
5. 超限被记入违规记录（trigger = cpu）与崩溃记录；
6. 主进程存活；
7. 其余插件调用链正常。

实测结果：**22/22 通过**；纯逻辑单测 **30/30 通过**。

---

## 八、遗留

1. **主进程仍执行 PlaylistOut 的代码** —— 等 M2。
2. **结果补救钩子在子进程不可用** —— 需要插件改写成声明式策略（M2）。
3. **子进程内的 `webdav` 包**已在 Tier 0 白名单里，但未实测其网络行为
   （部分插件用它连 WebDAV 音源）。
4. **限额的具体数值未做产品化调参** —— 当前是保守默认值
   （堆 256 MB / RSS 512 MB / CPU 0.8 核 / 网络 15s），
   需要用真实插件跑一段时间后看是否误杀，再调整。
5. **子进程无进程级 CPU 硬限额** —— 只有采样判据，
   两秒窗口内的突发占用抓不到（`execArgv` 也没有 CPU 限额参数）。
6. **限额触发后插件会被重启一次** —— 死循环插件会再烧一轮 CPU 才被彻底停掉
   （既有崩溃重启策略）。若要「一次超限就永久停用」，需另加策略。

---

## References

- `docs/architecture/plugin-isolation-d-stage.md`（2026-12-23，D 阶段方案，本文实施其 §4 M1）
- `docs/architecture/plugin-capability-m0.md`（2026-12-28，M0 能力契约与 Broker）
- `src/shared/plugin-manager/main/rpc-protocol.pure.ts`（2026-12-28，RPC 协议与序列化边界）
- `src/shared/plugin-manager/main/plugin-host-entry.ts`（2026-12-28，子进程入口）
- `src/shared/plugin-manager/main/plugin-process-manager.ts`（2026-12-28，主进程侧管理器）
- `src/shared/plugin-manager/main/plugin.ts`（2026-12-28，双执行模式与转发代理）
- `config/webpack.main.config.ts`（2026-12-28，`plugin-host` 独立 entry）
- `scripts/verify-plugin-isolation.js`（2026-12-28，真机验收）
- `src/shared/plugin-manager/main/process-limits.pure.ts`（2026-12-28，资源限额策略，30 单测）
- `src/shared/plugin-manager/main/process-limits.pure.test.ts`（2026-12-28，限额策略单测）
- `src/shared/plugin-manager/main/resource-monitor.ts`（2026-12-28，主进程侧资源监控）
- `scripts/verify-plugin-limits.js`（2026-12-28，限额真机验收）
