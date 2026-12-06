# AB 循环（A-B repeat）设计

> 日期：2026-12-06
> 约束：**不碰音频链路**（`AGENTS.md:120`）
> 状态：本轮实现

## 一、目标与边界

在播放栏提供 A-B 片段循环：用户设两个时间点 A、B，播放进度到 B 时跳回 A，反复练听。

**唯一动作是调用播放器已有的公开命令 `trackPlayer.seekTo(seconds)`**
（`track-player/index.ts:768-770`，内部 `audioController.seekTo()` →
`audio-controller.ts:353-356` 的 `pendingSeek` → 最终设置 `audio.currentTime`）。
这是**播放控制**，不是**音频信号处理**。

## 二、「不碰音频链路」的精确定义

项目里已有明文，本功能严格对齐：

- `AGENTS.md:120`：可视化用 `audio.captureStream()`，不给 `<audio>` 加 `crossOrigin`，
  不动「全局音量 × 本地增益」模型，跨域音源宁可降级也不能让它播不出来。
- `track-player/index.ts:106-107`（`AutoNextInterceptor` 注释）：
  「不进入音频处理路径（不加 `crossOrigin`、不动 `captureStream`、
  不动「全局音量 × 本地增益」模型）」。
- `audio-controller.ts:102`：`<audio>` 元素只读——调用方不得改动 `src / crossOrigin / volume`。

据此列出**白名单 / 黑名单**：

| 允许（本功能只用这些） | 禁止（静态验收会断言未出现） |
| --- | --- |
| `trackPlayer.on/off(PlayerEvents.*)` | `AudioContext` / `createMediaElementSource` |
| `trackPlayer.progress`（公开 getter，返回 `{currentTime, duration}`） | `captureStream` |
| `trackPlayer.seekTo(a)` | `crossOrigin` |
| `trackPlayer.currentMusic` | `createGain` / `GainNode` / `BiquadFilter` |
| `Store` 暴露运行时状态 | `setLocalGain` / `audio.volume` / `<audio>.src` |
| | 直接引用 `audioController` |

`seekTo` 与睡眠定时的 `pause()`、`setAutoNextInterceptor()` 同层级——都是
`trackPlayer` 对外暴露的调度命令，均已被项目认定为「不碰音频链路」。

## 三、状态机

```
off ──点击(记录 A = 当前进度)──► armedA ──点击(记录 B = 当前进度)──► looping
 ▲                                                                    │
 └──────────────────────── 点击(清除) ◄────────────────────────────────┘
```

- `off`：无 A/B，不订阅进度判定。
- `armedA`：已记 A，等待设 B；**不跳转**。
- `looping`：`ProgressChanged` 检测 `currentTime >= B - TOLERANCE` 时 `seekTo(A)`。
- **切歌（MusicChanged）自动回到 `off`**：A/B 是「某一首歌内的时间点」，换歌后失效，
  避免把上一首的 12s→45s 套到新歌上。
- A/B 只存内存（`Store`），重启 / 切歌不续跑，与睡眠定时一致。

## 四、边界处理（全部放 `pure.ts` 可测）

| 边界 | 规则 |
| --- | --- |
| A ≥ B | `normalizeRange` 返回 `null`，停留在 `armedA` 等待重设，不进入 `looping` |
| B 太靠近结尾 | B 钳制到 `duration - END_MARGIN`（1 秒），避免先触发 `onEnded` 自动切歌 |
| 区间太短 | `B - A >= MIN_SPAN`（0.5 秒），否则不启用 |
| 进度未知 / duration 非法 | 钳制到 `[0, duration]`；非法值回退 0，不抛错 |
| **seek 后重复触发** | 冷却 `COOLDOWN_MS`（400ms）：跳回 A 后这段时间内不再判定，防 `ProgressChanged` 在 B 附近的残留帧造成连续 seek |
| 事件频率 | `ProgressChanged` 由 `setProgress()` 触发（`index.ts:1357-1362`），检测容差 `TOLERANCE`（0.15s）吸收事件间隔 |
| 跨域音源 seek 失败 | `seekTo` 本身是 `pendingSeek` + `applyPendingSeek`，元数据未就绪时会挂起等待；本功能不做补偿，退化为不跳，不报错 |

## 五、交互

参照 `SleepTimerBtn` 的循环切换（`MusicBar/widgets/Extra/index.tsx`）：

- 新增 `AbLoopBtn`，**左键**依次 `off → armedA → looping → off`（首版交互不变）。
- **右键**打开精确微调弹窗 `AbLoopTuner`（首版即支持，见 §十）。
- `looping` 时按钮高亮（`highlight`），与睡眠定时 / 桌面歌词一致。
- `title` 显示当前状态与 A/B 秒数（如 `AB 循环 · 12.3s → 45.6s`），
  未启用时显示 `AB 循环（点击设置 A 点）`，并追加「右键打开精确微调」入口提示。
- 点击取点的精度以点击瞬间的 `trackPlayer.progress.currentTime` 为准
  （主流播放器的 AB 循环交互即是如此）；需要更精确时用右键微调面板。

## 六、分层与零音频静态验收

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 纯逻辑 | `src/renderer/core/ab-loop/pure.ts` | 状态机、钳制、区间校验、跳回判定（含冷却）、精确输入解析、步长微调 |
| 单测 | `pure.test.ts` | 每个具名值导出直接断言 |
| 装配 | `index.ts` | 订阅 `ProgressChanged` / `MusicChanged`、调 `seekTo`、`Store` 暴露 `useAbLoop()`、`cycleAbLoop()` / `nudgeAbLoopPoint()` / `setAbLoopPoint()` / `setAbLoopPointToCurrent()` / `clearAbLoop()` |
| **装配验收** | `assembly.test.ts` | `registerHooks` 加载**真实 `index.ts`**，断言①只注册 2 个事件 ②`forbiddenCalls` 为空 ③驱动 `off→A→B→跳回` 与精确微调链路 |
| UI | `Modal/templates/AbLoopTuner/` | 精确微调弹窗（右键打开） |
| 挂载 | `bootstrap.ts` | `setupAbLoop()` 幂等 |

`assembly.test.ts` 是「不碰音频链路」的机器防线：把黑名单里的调用做成 mock，
只要装配层碰到其中一个就立刻失败——比人工读代码可靠。

## 七、与既有功能的共存

| 功能 | 关系 |
| --- | --- |
| 睡眠定时 | 互不干扰；AB 循环不注册 `setAutoNextInterceptor`，睡眠定时不动进度 |
| Last.fm scrobble | 独立事件订阅；scrobble 的「增量 (0,2]」过滤会自动忽略 AB 跳回产生的负增量 |
| 播放统计 | 同上，跳回不计入有效时长 |
| 可视化 | AB 循环不碰 `captureStream` / `AudioContext`，频谱采集不受影响 |
| 单曲循环 RepeatMode.Loop | B 被钳制在 `duration - 1s`，正常情况先跳回 A，不会走到 `onEnded` |

## 八、验证

| 层次 | 手段 | 期望 |
| --- | --- | --- |
| 纯逻辑 | `node:test` | 状态机三态、A≥B、B 贴尾、区间过短、冷却、切歌重置、输入解析、步长微调、区间长度全有断言 |
| 装配 | `assembly.test.ts` | 真实 `index.ts` 接线正确、`forbiddenCalls` 为空、循环与微调链路均可驱动 |
| 静态 | `tsc` / `eslint ./src` / `verify:conventions` | 0 错、三语 key 一致 |
| 真机 | `verify:desktop` / `verify:isolation` | 7/7、13/13 |
| **人工** | 播放一首歌 → 点一次设 A → 播几秒点第二次设 B → 观察是否跳回 A → 再点关闭；右键微调面板逐项验证 | 需在有桌面会话时确认，自动化冒烟不覆盖进度条与弹窗交互 |

## 九、已知边界

- A/B 不持久化、不跨歌曲保留（与睡眠定时一致）。
- `seekTo` 精度受音源与浏览器限制；部分流媒体 seek 有缓冲延迟，可能听到短暂卡顿。
- 不处理「A/B 点落在歌词/章节」这类语义，纯时间点。
- 微调面板的 duration 取 `trackPlayer.progress.duration` 的即时值；元数据未就绪时
  duration 可能为 0，此时 `clampPoint` 不设上界，用户仍可输入，但跳回行为以实际音源为准。
- 网页版与桌面版共用渲染层，微调弹窗两端都可用；但 `contextmenu` 在网页端可能被
  浏览器默认菜单干扰（组件已 `preventDefault`）。

## 十、精确微调（首版即支持）

原设计把「手动输入精确秒数 / 拖动微调」列为首版不做，本轮按需求**推翻该边界**，
在首版补齐。入口：`AbLoopBtn` 右键 → `showModal("AbLoopTuner")`；左键循环切换语义不变。

### 纯逻辑（`pure.ts` 新增，全部可测）

| 导出 | 口径 |
| --- | --- |
| `AB_LOOP_FINE_STEP = 0.1` / `AB_LOOP_COARSE_STEP = 1` | 微调步长（秒） |
| `AB_LOOP_NUDGE_STEPS` | 面板按钮步进 `[-1, -0.1, 0.1, 1]` |
| `parsePointInput(raw)` | 解析 `"83.4"` / `"1:23.4"` / `"0:01:23.4"` / `"45.678s"`；最多 3 段；空 / 负数 / 非数字 / 非字符串一律 `null`；三位小数截断 |
| `setPoint(state, which, seconds, duration)` | 精确设定 A 或 B。off 设 A→armedA（设 B 无效）；armedA 设 B 合法→looping；looping 调单点**钳制到「刚好合法」**，不因一次微调丢掉循环态；任何改动重置 `lastLoopAt` |
| `nudgePoint(state, which, delta, duration)` | 在当前值上按步长微调；off 无点可调、armedA 无 B 可调；`round3` 消除 0.1 累加浮点误差 |
| `rangeSpan(state)` | 区间长度（秒），非 looping 为 0 |
| `formatPointPrecise(seconds, digits=2)` | 面板用高精度展示（0–3 位），tooltip 仍用一位小数的 `formatPoint` |

### 弹窗交互

- A / B 各一个输入框：回车或失焦应用 `parsePointInput` → `setAbLoopPoint`；
  非法输入高亮并提示，不改动状态。
- 每行四个步长按钮 `−1 / −0.1 / +0.1 / +1` → `nudgeAbLoopPoint`；
  off 态 A 行、armedA 态 B 行的微调按钮置灰（与 pure 契约一致）。
- 「取当前进度」→ `setAbLoopPointToCurrent`，只读 `trackPlayer.progress.currentTime`。
- 顶部显示状态 / 区间长度 / 时长；底部「清除」「关闭」。
- 输入框由 `useAbLoop()` 驱动：外部状态变化（微调 / 取当前 / 切歌清空）时同步，
  用户正在输入不写 Store 因此不会被覆盖。

### 「不碰音频链路」如何保持

新增的 `nudgeAbLoopPoint` / `setAbLoopPoint` / `setAbLoopPointToCurrent`
**都只改 Store**，唯一播放器动作仍是装配层 `ProgressChanged` 里的 `seekTo(a)`。
`assembly.test.ts` 已把这些新动作纳入 `forbiddenCalls` 机器防线：
驱动微调 / 取当前进度后 `seeks` 必须为空、`forbiddenCalls` 必须为空。
弹窗组件只 import `core/ab-loop` 的 Store 动作与 `pure.ts`，不引用
`audioController` / `AudioContext` / `captureStream` / `crossOrigin`。

### i18n

三语各新增 13 个 `music_bar.ab_loop_*` key（标题、右键入口、提示、A/B 标签、
取当前、区间、时长、输入占位、非法输入、三态文案），`verify:conventions` 校验一致。
