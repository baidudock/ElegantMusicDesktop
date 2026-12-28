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

## 七、遗留

1. **主进程仍执行 PlaylistOut 的代码** —— 等 M2。
2. **结果补救钩子在子进程不可用** —— 需要插件改写成声明式策略（M2）。
3. **子进程内的 `webdav` 包**已在 Tier 0 白名单里，但未实测其网络行为
   （部分插件用它连 WebDAV 音源）。
4. **子进程内的 `axios` 未设超时** —— 主进程侧 legacy 分支设了 15s，
   子进程侧待补（否则子进程里的请求可能无限挂起）。
5. **没有做子进程的资源限额** —— CPU / 内存未设上限。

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
