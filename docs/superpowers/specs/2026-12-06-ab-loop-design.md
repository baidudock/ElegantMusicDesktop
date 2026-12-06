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

- 新增 `AbLoopBtn`，单击依次 `off → armedA → looping → off`。
- `looping` 时按钮高亮（`highlight`），与睡眠定时 / 桌面歌词一致。
- `title` 显示当前状态与 A/B 秒数（如 `AB 循环 · 12.3s → 45.6s`），
  未启用时显示 `AB 循环（点击设置 A 点）`。
- 不新增弹窗 / 路由，保持最小改动；精度以点击瞬间的 `trackPlayer.progress.currentTime` 为准
  （主流播放器的 AB 循环交互即是如此）。

## 六、分层与零音频静态验收

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 纯逻辑 | `src/renderer/core/ab-loop/pure.ts` | 状态机、钳制、区间校验、跳回判定（含冷却） |
| 单测 | `pure.test.ts` | 每个具名值导出直接断言 |
| 装配 | `index.ts` | 订阅 `ProgressChanged` / `MusicChanged`、调 `seekTo`、`Store` 暴露 `useAbLoop()`、`cycleAbLoop()` / `clearAbLoop()` |
| **装配验收** | `assembly.test.ts` | `registerHooks` 加载**真实 `index.ts`**，断言①只注册 2 个事件 ②`forbiddenCalls` 为空 ③驱动 `off→A→B→跳回` 完整链路 |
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
| 纯逻辑 | `node:test` | 状态机三态、A≥B、B 贴尾、区间过短、冷却、切歌重置全有断言 |
| 装配 | `assembly.test.ts` | 真实 `index.ts` 接线正确、`forbiddenCalls` 为空、链路可驱动 |
| 静态 | `tsc` / `eslint ./src` / `verify:conventions` | 0 错、三语 key 一致 |
| 真机 | `verify:desktop` / `verify:isolation` | 7/7、13/13 |
| **人工** | 播放一首歌 → 点一次设 A → 播几秒点第二次设 B → 观察是否跳回 A → 再点关闭 | 需在有桌面会话时确认，自动化冒烟不覆盖进度条交互 |

## 九、已知边界

- 首版**不支持**手动输入精确秒数 / 拖动微调 A、B，只能按点击瞬间取点。
- A/B 不持久化、不跨歌曲保留。
- `seekTo` 精度受音源与浏览器限制；部分流媒体 seek 有缓冲延迟，可能听到短暂卡顿。
- 不处理「A/B 点落在歌词/章节」这类语义，纯时间点。
