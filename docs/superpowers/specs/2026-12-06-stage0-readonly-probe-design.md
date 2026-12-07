# 阶段 0 只读探针设计（验证播放统计真能读）

> 日期：2026-12-06
> 约束来源：`AGENTS.md:120`「绝不动播放器音频路径」、
> `docs/superpowers/specs/2026-12-06-audio-dsp-isolation-plan.md` §六 阶段 0
> 状态：**本轮实现并真机取证**；均衡器 / crossfade 仍然不实现、不插音频链路

## 一、为什么需要这个探针

播放统计（`2026-12-06-play-stats-design.md`）此前的所有验证都是**注入式单测**：
`pure.test.ts` 验聚合逻辑，`runtime.test.ts` 用 mock 外设驱动链路，`assembly.test.ts`
用 `registerHooks` 加载真实 `index.ts` 验接线。设计文档 §九 明确留了一条缺口：

> 统计数字本身需**人工真机确认**：播放两首歌后打开设置页看概览是否变化
> （自动化冒烟目前不覆盖设置页分区渲染）。

同时，均衡器 / crossfade 隔离方案 §六 把「阶段 0 只读探针」列为前置条件：
**零行为改动**地拿到真机基线（音源 origin、可视化开关、captureStream 状态、
AudioContext 数量、切歌时序），确认 C1/C2 的实际表现后再决定是否值得进入阶段 1。

本轮把两件事合并成一个探针：**用只读手段在真机上坐实「播放统计读数链路通」，
顺带采集 DSP 隔离所需的音频环境基线**。它是取证工具，不是新功能，不改变播放器行为。

## 二、硬约束：「只读」的精确定义

| 允许 | 禁止 |
| --- | --- |
| 挂一个只读诊断桥到 `globalThis`（main world） | 订阅 `trackPlayer.on(...)` 任何事件 |
| 读 `getPlayStatsSnapshot()`（内存快照） | 调用 `trackPlayer` 任何播放器命令（`seekTo` / `pause` / `setVolume`…） |
| 读 `trackPlayer` 的公开 getter（`progress` / `currentMusic` / `playerState`） | `setUserPreferenceIDB`（写盘） |
| 读 `getUserPreferenceIDB("playStats")`（只读） | 创建 / 接管 `AudioContext`、`createMediaElementSource` |
| 读 `AppConfig.getConfig("visualization.enabled")` | 修改 `<audio>` 的 `src` / `crossOrigin` / `volume` |
| CDP 侧只读读 DOM / `performance` 资源条目 / WebAudio domain 事件 | 注册 `visibilitychange` / 定时器 / `MutationObserver` |

**默认状态零订阅、零写入、零音频节点**：`installStage0Probe()` 只在 bootstrap 末尾
挂一个 `Object.freeze` 的只读对象，prod 代码路径与探针不存在时逐字一致（只多一个
不可覆写的 window 属性）。所有采样都由 CDP 脚本**主动调用**才发生，调用本身也不写任何东西。

## 三、分层与挂载

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 纯逻辑 | `src/renderer/core/stage0-probe/pure.ts` | 快照摘要、报告组装、可读性判定、文本化；零依赖（连相对 import 都没有） |
| 单测 | `pure.test.ts` | 每个具名值导出都有直接断言（`verify:conventions` 第 5 项硬检查） |
| 装配 | `index.ts` | 只读桥 + 读播放统计快照 / 播放器 getter / IndexedDB；环境基线由 CDP 注入 |
| 装配验收 | `assembly.test.ts` | `registerHooks` 加载**真实 index.ts**，断言零订阅 / 零写盘 / `forbiddenCalls` 为空 / 源码无音频关键词 |
| 挂载 | `renderer/document/bootstrap.ts` | `installStage0Probe()`，幂等，与 `setupPlayStats()` 并列 |
| 真机脚本 | `scripts/verify-stage0-probe.js` | 起真机 → 连 `main_window` → 采环境 → 调桥 → 判定 → 输出基线 |
| 命令 | `package.json` | `npm run verify:stage0`（支持 `--out <file>` 写 JSON 基线） |

**不改** `track-player/index.ts`、`audio-controller.ts`、`play-stats/*`、任何可视化 / karaoke 代码。
播放统计模块只被**读取**（`getPlayStatsSnapshot`），一行未改。

## 四、「播放统计真能读」的机器判据

`judgeReadability()` 五项全过才判 `readable=true`：

| check | 证据 |
| --- | --- |
| `bridgeMounted` | 只读桥挂在真机 window 上 → bootstrap 确实执行、本轮 bundle 生效 |
| `statsSnapshotValid` | `getPlayStatsSnapshot()` 返回 `version=1` 且 `tracks` / `days` 为对象 → `setupPlayStats()` 已挂载、`runtime.start()` 跑完、Store 已初始化 |
| `playerReadonlyReachable` | `trackPlayer.progress` / `currentMusic` / `playerState` 三个公开 getter 可达且进度为有限数 → 播放统计订阅的同一个播放器对象在真机是活的 |
| `persistenceChannelOk` | `getUserPreferenceIDB("playStats")` 未抛错 → 读写通道通（Dexie / IndexedDB 正常） |
| `zeroAudioTouch` | 静态源码复核 + 桥表面只读 + 运行时复核全过 |

### 运行时零音频触碰复核（CDP 侧，比静态断言更硬）

`verify-stage0-probe.js` 在采样**前后**各做一次只读观测并对比：

1. **源码**：`stage0-probe/index.ts` 去注释后不含 `AudioContext` / `captureStream` /
   `crossOrigin` / `createGain` / `setLocalGain` / `seekTo(` / `setUserPreferenceIDB` /
   `trackPlayer.on` 等关键词。
2. **桥表面**：`window.__musicfreeStage0Probe.surface()` 只返回
   `["version", "sample", "surface"]`，不存在任何写入口。
3. **IndexedDB 未变**：原生 `indexedDB` 只读读 `userPerferenceDB/perference` 的
   `playStats`，采样前后 JSON 完全一致 → 反证探针零写盘（库不存在时不 `open`，避免创建空库）。
4. **AudioContext 数量稳定**：CDP `WebAudio.enable` 只订阅 `contextCreated` /
   `contextWillBeDestroyed` 事件计数，采样前后不变 → 反证探针没建音频节点。

任一项不过，最终结论直接判失败，不会「看起来通过」。

## 五、采集的真机基线（DSP 隔离方案阶段 0 要求的字段）

| 字段 | 采集方式 | 隐私处理 |
| --- | --- | --- |
| `sourceOrigin` | `document.querySelector("audio").currentSrc` → `new URL().origin` | **只记 origin，绝不记完整音源 URL**；blob: 记为 `"blob:"` |
| `hasAudioElement` / `crossOrigin` | DOM 只读属性 | 验证 F6「绝不加 crossOrigin」在真机成立 |
| `captureStreamSupported` | `typeof HTMLMediaElement.prototype.captureStream` | 只判能力，**不调用**（不触碰 F3 采集链） |
| `visualizationEnabled` | `AppConfig.getConfig("visualization.enabled")` | 只读配置 |
| `audioContextCount` | CDP WebAudio domain 事件计数 | 不可用则记 `null` 并列入 caveats |
| `mediaResourceTimeline` | `performance.getEntriesByType("resource")` 里媒体条目的 startTime | 只记相对毫秒数，不记 URL；**切歌时序的近似指标**（诚实标注）。**2026-12-07 查明**：Resource Timing 只记录网络资源，`file:` 不产生条目 → 本地音源下恒为空是**采集方式与音源类型不匹配**，不是 bug。切歌时序改由独立的元素级事件观测夹具采集（不改本探针，保持零触碰） |
| `hasPersistedHistory` | IndexedDB 是否有真实结算数据 | 只记「有/无」，不记曲目明细 |

## 六、诚实的边界（不谎报通过）

- **本探针验证的是「读数链路通」**：桥挂载、运行时快照合法、播放器 getter 可达、
  持久化通道通、零音频触碰。2026-12-06 追加有音源复跑后
  （`docs/stage0-baseline-with-source.json`），`observedRealPlayback=true`、
  统计快照 2 曲目 / 1 天 / 154.07 秒 —— 「播放后统计数字真实增长」已由本地
  `file:` 音源自动取证，不再是纯人工确认项；但跨域 / 网络音源场景仍未覆盖。
- 无历史数据时报告会列 caveat：*「需在有音源的真机人工复跑」*、
  `observedRealPlayback=false`，但**不因此判失败**（链路本身是通的）。
  这是无音源环境（如 `docs/stage0-baseline.json`）的正常表现，保留该分支。
- **写基线的隐私约束**：`runtimeMediaEvidence` 只记 `mediaOrigin`（blob:/file:/origin），
  **绝不写完整 `currentSrc`**（含本机绝对路径）。取音源元素用 `window.ad`
  优先、`querySelector("audio")` 兜底 —— DOM 里的 `<audio>` 可能属于卡拉OK等其它功能。
- **跨域音源观测（2026-12-06，G3）**：用 tmp 夹具把 `window.ad.src` 设为跨域 HTTPS URL
  （唯一「写」是制造测试条件，探针本身仍只读），再用与 `verify-stage0-probe.js`
  完全一致的 `COLLECT_ENV` 采集。实测 `sourceOrigin=https://dl.espressif.com`、
  `crossOrigin=null`（证 F6 不加 crossOrigin）、五项 check 全过。
  产物 `tmp/stage0-baseline-crossorigin.json`（gitignored，不入库）。
  **诚实边界**：这是单点测试注入，证明「探针能区分本地/跨域 origin」，
  不等于「用户真实音源分布/占比」；`mediaResourceTimeline` 仍空，切歌时序基线仍缺。
- **2026-12-07 追加观测**（`docs/stage0-baseline-g4-and-origin.json`）：
  - **G3 真实分布**：真实便携版逐行播放 22 首 → `file:` 10 首（下载缓存命中）+
    `http://127.0.0.1:<port>` 12 首（本地转发服务改写，**同源**）+ **跨域 CDN 0 首**。
    用户真实播放统计：36 首 / 24 次 / 5093s，全部来自 5 个在线插件平台。
    诚实边界：样本 22 首、周期 1 天；「未下载且无请求头」的真跨域组合未被采到。
  - **切歌时序已补**（元素级媒体事件，只读挂监听）：
    事件链 `emptied → waiting → loadstart → durationchange → loadedmetadata →
    loadeddata → canplay → playing → canplaythrough`；
    本地 `file:` 换源 ~54ms，同源转发 247–1091ms（波动大，含取源等待）。
  - **G4 缺口性质查清**：三态实测显示 `alive` AudioContext **恒为 1** ——
    `startVisualizationService()` 在主窗口 bootstrap 中无条件启动、元素 `playing` 即 attach，
    分析链路在「可视化关闭」时已存在；`audioContextCount` 因此不能区分可视化开/关。
    「使用强度」属长期行为统计，需埋点而非单次基线。
  - **G4 埋点已落地（2026-12-07）**：`src/renderer/core/visualization-usage/` ——
    主进程按窗口生命周期下发 `VisualizationWindowOpened/Closed` command，
    主窗口只记会话数与使用时长 → IndexedDB `visualizationUsage`；
    真机验证开 8 秒 → `sessions=1 / durationMs=8069`。
    埋点不碰音频链路（装配层有机器防线断言），只记时间不记内容。
- `mediaResourceTimeline` 只是媒体资源加载时序的近似，不等于精确切歌时序；
  拿不到时列 caveat，不编造数据。
- `audioContextCount` 依赖 CDP WebAudio domain；环境不支持时记 `null` 并列 caveat。

## 七、验证

| 层次 | 手段 | 期望 |
| --- | --- | --- |
| 纯逻辑 | `node:test` | 容错解析、五项 check、caveats、文本化全有断言 |
| 装配 | `assembly.test.ts` | 真实 `index.ts` 零订阅 / 零写盘 / `forbiddenCalls` 空 / 幂等 / 卸载 |
| 静态 | `tsc --noEmit` / `eslint ./src` / `verify:conventions` | 0 错、三语 key 一致、pure 导出 0 缺口 |
| 真机 | `npm run verify:stage0` | 五项 check 全过 + 四项零触碰复核全过 |
| 回归 | `verify:desktop` / `verify:isolation` | 7/7、13/13（证明新增桥不影响窗口 / 播放行为） |

## 八、与阶段 1 的关系

探针是**一次性取证工具**，不参与 DSP 决策链：

- 它不订阅事件，因此不会干扰播放统计 / AB 循环 / Last.fm / 睡眠定时的旁路监听；
- 它不持有 `<audio>` 引用，卸载后自然回到现状，无需改 `audio-controller.ts`；
- 阶段 1 若决定实施，应复用本探针做「关闭态零差异」与「启用态节点数」的回归对比。

**结论口径**：阶段 0 完成后，可以说「播放统计在真机上的读数链路已被只读探针证实」；
不能说「播放统计的统计数字已被自动验证」——后者仍需人工真机确认。
