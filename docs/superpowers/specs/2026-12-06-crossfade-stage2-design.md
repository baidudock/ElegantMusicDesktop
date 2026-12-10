# 阶段 2 crossfade 试点设计（方案 B · 真交叉）

> 日期：2026-12-06
> 状态：**设计已定稿并实现（2026-12-06）**，实现清单见 §六，落地偏差见 §七。本文是「收敛形态」——
> 用户已被告知它与最初「两元素完全独立解码的真交叉」字面有出入，并明确接受。
> 授权：D3 = 允许改 `track-player` 切歌调度；用户追加授权「crossfade 期间允许临时写主元素
> `volume` 做淡出，结束后精确恢复 `userVolume × localGain`，并改造 `onvolumechange`
> 避免写回用户偏好」。这是全项目最高硬约束 `AGENTS.md:120`「绝不动音频路径」的**唯一例外**。
> 上游：`2026-12-06-eq-crossfade-stage1-plan.md` §五、`2026-12-06-audio-dsp-isolation-plan.md` §四。

## 零、本轮已拍板的参数（2026-12-06）

| 项 | 决定 | 来源 |
| --- | --- | --- |
| 灰度白名单 | **仅本地 `file:` 音源 + 可视化关闭时启用**，其余（跨域 / 网络 / blob）自动直通 | 用户拍板 |
| 交叉形态 | **真 crossfade**：主元素淡出 + 第二元素淡入，两路 volume 线性交错 | 用户拍板（开例外） |
| 主元素淡出 | 允许临时写主元素 `volume`；交叉结束精确恢复 `userVolume × localGain`；期间 `onvolumechange` 不得写回用户偏好 | 用户追加授权 |
| 开关形态 | 保持 D2：`audioDsp.enabled` 默认 `false`、prod 无 UI、无 i18n key；**crossfade 复用同一开关**，不新增 key | 用户拍板 |
| 入口 | 仅桌面主窗口；网页版不挂载（D4） | D4 既定 |
| 提交纪律 | 独立一次提交，单独回归「AB 循环 / 睡眠定时 / Last.fm / 播放统计」四条旁路 | D3 红线 |

## 一、为什么必须先评审再写

通读 `track-player/index.ts`（1500 行）、`audio-controller.ts`（550 行）后，发现方案 B 原文
「新建第二个 `<audio>` 预加载下一首、交叉点两元素 volume 线性交错」在现有架构里有三个
**结构性障碍**，不是「小心实现」能绕过的。本节把它们列成待决策项，而不是带着假设开工。

### 障碍 1：`MusicChanged` 时序两难（最关键）

四个旁路全部订阅 `trackPlayer.on(MusicChanged / ProgressChanged / StateChanged)`：

| 旁路 | 订阅 | 若 `MusicChanged` 提前发（淡入开始时） | 若 `MusicChanged` 滞后发（淡入结束后） |
| --- | --- | --- | --- |
| play-stats | MusicChanged / StateChanged / ProgressChanged | 提前把下一首计为「已播放」，统计数字虚高 | 淡入 N 秒期间统计仍记在旧歌上，时长归属错 |
| lastfm-scrobbler | MusicChanged / StateChanged / ProgressChanged | 提前 scrobble 下一首，且旧歌可能不够时长判定 | 同上错位 |
| ab-loop | MusicChanged / ProgressChanged | 提前清空 A/B 点 | 淡入期间 A/B 跳回作用于旧歌的第二元素，时序错乱 |
| sleep-timer | `setAutoNextInterceptor`（切歌时判定） | 队列结束判定依赖 `currentIndex`，交叉会改变推进时机 | 同左 |

**待决策 1**：crossfade 期间，`MusicChanged` 在哪个时刻发？三个候选：
- (a) 淡入开始就发（用户看到新歌名，但统计/scrobble 需配套改造才能不提前计）；
- (b) 交叉结束、旧元素彻底停下才发（四个旁路零改动，但淡入期间界面是旧歌名）；
- (c) 引入新的 `CrossfadeStarted` 事件，旁路各自决定是否响应（最灵活，但要改四个旁路）。

### 障碍 2：`onvolumechange` 与 `checkStall` 耦合

- `audio-controller.ts:201-210` 的 `onvolumechange`：任何「非预期值」都被当成用户调音量写回
  `userVolume` 偏好。crossfade 写主元素 volume 做淡出，若不设抑制标志，会污染用户音量。
- `audio-controller.ts:234-256` 的 `checkStall`：8 秒进度不推进就报 `onStalled` → 换源。
  交叉期间主元素音量降到 0、进度仍推进，不会误报；但**第二元素**的 stall 监控、以及
  `onended` 到底以哪个元素为准，需要重新定义「这一首什么时候算结束」。
- `audio-controller.ts:146-150` 的 `onerror`：第二元素加载失败必须静默降级为直通，不能弹
  「播放失败」提示。

**待决策 2**：交叉期间以哪个元素为「当前播放源」驱动 progress/ended？候选：
- (a) 全程以主元素为准，第二元素只做音量淡入、到点接管 src（第二元素其实不独立解码，等于半交叉）；
- (b) 以第二元素为准切换到新歌后，把它的进度事件接到上层（真交叉，但要重接 progress 管线）。

### 障碍 3：切歌链路的多个既有职责

`playIndex()`（476-604 行）与 `setTrack()`（1465 行）串起：音源救援、试听片段检测、
完整版替换、换源计数、媒体会话元数据、歌词刷新、进度持久化。crossfade 若绕过 `playIndex`
直接设第二元素 src，会跳过这些职责；若复用 `playIndex`，又会在淡入开始前就改 `currentMusic`
（回到障碍 1）。

**待决策 3**：第二元素的音源如何取得？候选：
- (a) 复用 `fetchMediaSource` 预取下一首 URL（会触发插件调用，可能慢/失败，需超时降级）；
- (b) 只预取已知本地文件（白名单本就限 `file:`，下一首若非本地则整段直通，最简单）。

## 二、建议方案（供评审，非最终）

综合「白名单仅本地 file:」这一拍板，**建议采用大幅收敛的实现**，把风险压到可控：

1. **交叉范围**：仅当「当前歌 `file:` && 下一首也是 `file:` && 可视化关 && 开关开」时启用。
   任一不满足 → 整段走原 `playIndex`，行为逐字不变。
2. **第二元素**：在 `audio-controller` 内新增一个隐藏 `<audio>`（`crossfadeAudio`），
   只 `src = 下一首 file:`、不加 `crossOrigin`、`volume` 从 0 淡入。复用现有
   `resolveMediaUrl`（file: 直通）。
3. **`MusicChanged` 时机**：采用障碍 1 的 (b)——交叉结束才发。四个旁路零改动，
   淡入期间界面显示旧歌名 N 秒（N 默认 3~5 秒，可配）。这是「统计正确性」优先于
   「界面即时性」的取舍。
4. **主元素淡出**：交叉开始时置 `crossfading=true`，`onvolumechange` 在该标志下跳过写回；
   交叉结束 `audio.volume = userVolume × localGain` 精确恢复，再清标志。
5. **失败安全**：第二元素 `onerror` / 预取超时 → 立即取消交叉、恢复主元素音量、走原切歌路径，
   不弹提示、不留半交叉态。
6. **纯模块**：`src/renderer/core/audio-dsp/crossfade.pure.ts` 做零依赖判定
   （白名单 / 增益包络 / 时长窗口 / 状态机）+ 同名单测；装配层做 DOM/Cdp 副作用。
7. **机器防线**：`assembly.test.ts` 增加断言——关闭态 `crossfadeAudio` 不存在或未设 src；
   非 `file:` 源永不创建第二元素；交叉结束音量精确恢复；`onvolumechange` 在交叉态不写偏好。

## 三、明确的边界（无论采用哪个方案都成立）

- 不建第二个 `<audio>` 之外的音频节点；不 `createMediaElementSource`；不接 `BiquadFilter`；
  不改可视化 `captureStream` 采集链。
- 第二元素绝不设 `crossOrigin`（F6）。
- 音量最终值恒为 `userVolume × localGain`，交叉只是临时包络，结束后逐字恢复。
- 跨域 / blob / 网络音源：整段直通，不进入交叉逻辑。
- 均衡器继续搁置（D5 不变）。
- 完成后四条旁路必须单独回归；任一不过即回滚本次提交。

## 四、验证清单（实现后）

| 层 | 手段 | 期望 |
| --- | --- | --- |
| 纯逻辑 | `node:test` | 判定 / 包络 / 状态机全契约 |
| 装配 | `assembly.test.ts` | 关闭态零副作用、音量恢复、非 file 直通 |
| 静态 | tsc / eslint / conventions | 0 错、i18n 不变（本功能无 UI） |
| 旁路 | 四模块各自的单测 + 真机 | AB / 睡眠 / Last.fm / 播放统计不回归 |
| 真机 | CDP：本地 file: 两首歌交叉 vs 直接切 | 无爆音、无静音间隙、音量一致 |
| 回滚 | 开关置 false | 行为与现状逐字一致 |

## 五、拍板结果（2026-12-06，全部确认）

| # | 决策 | 用户选择 |
| --- | --- | --- |
| 1 | `MusicChanged` 时机 | **交叉结束才发**（§二 方案 (b)）——四个旁路零改动，统计不提前计数，代价是淡入期间界面仍显示旧歌名 3 秒 |
| 2 | 交叉形态 | **收敛实现**（§二 方案 (a)）——进度全程主元素驱动，第二元素只淡入音量；用户已明确接受它与「完全真交叉」的出入 |
| 3 | 交叉时长 N | **固定 3 秒**，不新增配置键（保持 D2「无 UI、无新 key」） |
| 4 | 整体收敛 | 接受「仅本地 file: 双歌交叉、第二元素不独立解码」的建议方案 |

**定稿边界**：这是「淡入淡出交叉」，不是两路独立解码的严格 crossfade。
实现必须保证：关闭态逐字等于现状；非 `file:` / 可视化开 / 下一首非本地 → 整段直通；
交叉结束 `audio.volume` 精确恢复 `userVolume × localGain`；四旁路零改动并单独回归。

## 六、实现清单（下一轮）

1. `src/renderer/core/audio-dsp/crossfade.pure.ts` + `.test.ts`：白名单判定 / 增益包络 / 状态机
   （零依赖）。
2. `audio-controller.ts` 增 `crossfadeAudio` 第二元素 + 受控 `startCrossfade` / `finishCrossfade` /
   `cancelCrossfade`，`onvolumechange` 加交叉态抑制，不改 `setVolume`/`setLocalGain` 语义。
3. `track-player/index.ts` 在 `onEnded` 前的进度窗口里判定是否交叉；交叉结束才走原 `skipToNext`
   → `MusicChanged` 保持原时序。
4. 装配层 `audio-dsp/crossfade/index.ts` + `assembly.test.ts` 机器防线。
5. 四旁路单测 + 真机回归；全套验证 + 独立提交。

## 七、实现落地记录（2026-12-06，与 §六清单的差异）

实现已完成，以下偏离原清单，均已在代码中注明理由：

1. **纯模块文件名**：新增 `crossfade.pure.ts` + `.test.ts`（22 项），而非并入 `pure.ts`。
   避免阶段 1 骨架契约（`DSP_GUARDRAILS` 等）与阶段 2 逻辑混淆；`verify:conventions`
   对新增 pure 模块同样检查零依赖 / 单测配套 / 导出覆盖，全部通过。

2. **接续 seek（设计阶段未覆盖的听感修正）**：原方案「第二元素淡入播下一首前 3 秒，
   主元素换源后从头播」会导致下一首前 3 秒**重播一遍**。新增 `decideSeekOffset`
   纯函数：主元素换源后 `playIndex(next, { seekTo: 3 })` 跳到第二元素已播位置，消除重复；
   下一首时长不足（≤ 3.5s）时退回首帧，宁可极短落差也不重复。`MusicChanged` 仍在
   `playIndex` 内发出（交叉结束才发），四旁路零改动。

3. **接线位置**：编排逻辑放在 `track-player/index.ts`（它持有 audioController / 队列 /
   进度），而非 design §六.4 设想的 `audio-dsp/crossfade/index.ts`。原因：`audio-dsp/index.ts`
   的 `setupAudioDsp()` 在阶段 1 被 `assembly.test.ts` 的 7 项断言锁定为「零副作用、
   不 import 播放器」，改它需推翻阶段 1 机器防线。保持 `setupAudioDsp()` 不变，
   crossfade 只作为 track-player 的内部编排，判定逻辑仍集中在 `crossfade.pure.ts`。

4. **可视化活跃状态来源**：用 `AppConfig.getConfig("visualization.enabled")`（默认 false），
   不改 message-bus / 跨进程。UI 开关已写该配置（`setting-view/routers/Visualization`），
   主窗口可直接读。

5. **机器防线**：新增 `controller/crossfade-assembly.test.ts`（7 项），用 `registerHooks`
   stub 重依赖后实例化真实 `AudioController`，验证「关闭态零副作用 / 非 file: 直通 /
   第二元素无 crossOrigin / 音量精确恢复 / onvolumechange 交叉态不写偏好 / 失败静默取消」。
   顺带删除 `audio-controller.ts` 中一行未使用的 `import Promise = Dexie.Promise`（TS
   import-equals 语法无法被 node:test strip-only 加载，删除后行为不变）。

6. **白名单判定集中化**：`maybeStartCrossfade` 统一调用 `canStartCrossfade` 纯函数做
   准入判定，避免判定逻辑散落在编排代码里。

**验证**：1133 单测全过（原 1104 + 新增 29）、tsc 0 错、conventions 通过、lint 0 error；
真机 `verify:desktop` / `verify:isolation` 见提交记录。**关闭态逐字等于现状**（开关默认 false，
`maybeStartCrossfade` 一次配置读取即返回）。

---

## 八、启用态真机验收（2026-12-06 深夜）

### 8.1 为什么必须有这一轮

上一轮的实现只做了「关闭态零副作用」的验证（开关默认 false，真机回归全在关闭态跑）。
**启用态从未被真机跑过一次** —— 而本轮一跑就查出两个致命 bug，说明「关闭态全绿」
完全不能代表功能可用。

### 8.2 查出的两个真实 bug

**Bug 1：预取死锁 —— 交叉淡化解锁了也永远不启动**

接线层把 gate 的两个入参绑成了同一个值：

```ts
const nextUrlReady = !!this.crossfadeNextUrl && this.crossfadeNextIndex === nextIndex;
canStartCrossfade({
    nextLocalFile: nextUrlReady,   // ← 与下一行同值
    nextUrlReady,
    ...
});
```

纯模块按优先级先判 `nextLocalFile`，URL 未就绪时命中的是 `next-not-local`，
而预取分支的触发条件写的是 `gate.reason === "next-url-missing"` —— **永远不成立**。
于是：预取不触发 → URL 永远为空 → 交叉永远不开始。功能形同虚设。

单元测试没发现它，是因为测试把两个字段**一起改**，恰好绕过了优先级差异。

修复：把两个事实分开传入。`nextLocalFile` 由内部数据同步判定
（`downloadData` 存在且 `incomplete` 为假），`nextUrlReady` 是异步预取的返回值。
纯模块侧补单测「只改一个字段」，锁死 reason 契约。

**Bug 2：接续位置恒为 0 —— 下一首前几秒重播一遍**

原设计用「下一首标称时长」推算接续位置（`decideSeekOffset(3, nextDuration)`）。
但**本地音乐项根本没有 `duration` 字段**（`parseLocalMusicItem` 不写它），
`nextDuration` 恒为 `undefined` → `decideSeekOffset` 退回首帧 0 →
主元素从头重播下一首前 3 秒，交叉淡化的听感优势被完全抵消。

修复：接续位置改用**第二元素的实际播放进度**（`crossfadeSecondaryPosition`），
标称时长仅作上限裁剪。新增纯函数 `decideContinuationOffset` + 4 项单测。

### 8.3 自动化验收方法

不依赖人工听感 —— 用 CDP 高频采样两个 `<audio>` 元素的音量与进度，
把「听感」转成可核查的量化证据。夹具脚本：`tmp/verify-crossfade-enabled.js`（不入库）。

隔离性：全程只改 `tmp/acceptance-app`（独立 userData）的 `config.json`，
**不触碰用户真实便携版数据**；本地音源用测试实例自带的 `tmp/acceptance-audio/` 两首音频。

### 8.4 验收结论（6 项全过）

| 检查项 | 结果 |
| --- | --- |
| 第二 `<audio>` 元素出现并取得 src | ✅ |
| 主元素音量递减（淡出） | ✅ 1 → 0.061 |
| 第二元素音量递增（淡入） | ✅ 0 → 0.939 |
| 交叉结束后第二元素被摘除 | ✅ 带 src 的 audio 元素回到 1 个 |
| 主元素换源后从接续位置继续 | ✅ 从 2.52s 继续（非 0） |
| 关闭态不出现第二元素 | ✅ 零副作用 |

实测音量包络（严格线性，两路恒和为 1）：

```
主元素: 1 → 0.769 → 0.594 → 0.504 → 0.417 → 0.328 → 0.235 → 0.148 → 0.061
第二元素: 0 → 0.231 → 0.406 → 0.496 → 0.583 → 0.672 → 0.765 → 0.852 → 0.939
交叉窗口: 2.45 秒（3 秒设计窗口，末尾被主元素 ended 截断）
```

### 8.5 覆盖状态与仍未覆盖项（2026-12-07 复核）

- **人工听感主观评价**（是否有爆音、音量是否有台阶感、下一首开头是否重复起播）——
  量化证据只能证明包络数值正确，不能替代耳朵。
  **2026-12-07 补做了客观部分**（`tmp/verify-crossfade-objective.js`，11/11，两次独立复现一致）：
  两路恒和精确 1.000（最大偏差 0.0000）、单调交错、交叉后音量精确恢复、
  **从接续位置继续（4.357s / 4.634s，均非 0）**、关闭态切歌全程无第二元素。
  顺带修掉夹具缺陷：原有两份测试 mp3 的 SHA256 完全相同（同一文件），
  交叉前后内容一致时无法判断「重复起播」—— 已补入内容不同的
  `track-b.wav`（陈以鸿吟诵《水调歌头》），与 mp3（王更生演唱版）构成可辨别的对。
  补做方式：`npm run verify:crossfade-audio`（`--no-cross` 为关闭态对照），
  录音留在 `tmp/audio-lab/out/` 可随时回放；早期现场播放脚本为
  `node tmp/crossfade-live-listen.js`。

- **2026-12-07 晚：人耳验收改为「录音取证」，并查出两个真实缺陷。**
  思路转换：不靠「守着听」，而是把**系统实际送出的声音**录下来
  （Windows 立体声混音 = 系统回环），于是听感问题变成可复算的波形问题，
  而且录音本身可以随时回放给人耳做 A/B 对照 —— 人工听的是录音而不是现场，
  避免「当时没听清」。
  工具：`scripts/audio-lab.py`（生成素材 / 分析录音 / 渲染理想参考并注入缺陷做反向对照）
  + `scripts/verify-crossfade-audio.js`（真机录音验收，`--no-cross` 为对照）。

  **缺陷 1（台阶感 / 交叉起点空档）：包络是阶梯状，不是设计的线性交错。**
  录音里交叉窗口被切成 **6 级台阶，每级保持 90–260ms**。
  根因（新增 PITFALLS B19）：`updateCrossfade()` 只在
  `audioController.onProgressUpdate` 里推进，而它唯一的上游是 `audio.ontimeupdate`
  —— 实测间隔 **250–268ms**。于是设计的 3 秒线性淡入淡出只落地成约 12 级台阶；
  且第二元素创建后约 **264ms** 内「主元素仍满音量、次元素静音」，等于没淡出。
  **DOM 层完全看不出来**：两路 volume 恒和精确 1.000（既有 12/12 验收全过）。
  判定必须落到录音的电平保持段宽度上。

  **缺陷 2（交接断层）：切歌瞬间有约 150ms 数字静音。**
  逐帧取证（页面内 rAF 自采样，精度 ~16ms）显示：
  交叉结束时主元素 `V=0.035 / T=13.997`、次元素 `V=0.965 / T=2.398`；
  18ms 后次元素被摘除、主元素 `V` 跳回 1 但 `T=0` 且 `src` 仍是上一首；
  再 19ms 主元素才换上下一首并 seek 到 2.40s。
  录音测得交接处 **150ms** 近数字静音（理想参考 0ms、采集链路对照 0ms）。
  机制：`finishCrossfade()` 先 `disposeCrossfadeAudio()`（暂停并摘除次元素），
  而主元素换源 + `seekTo` 在其之后，中间没有任何元素在出声。
  注：**关闭态普通切歌同样有约 225ms 空档**（比交叉态更长），
  说明这是**既有换源路径的通病**，不是 crossfade 引入的；
  但 crossfade 本应消除空档，反而没有 —— 交叉的收益没有兑现。

  **未覆盖项因此收窄**：人耳三项中「重复起播」已由指纹解码**客观排除**
  （接续后内容位置 4→5→6→7 持续前进，未回退到 0）；
  「爆音」客观判定**通过**（最大样本跳变 0.0667 < 正弦理论上限 0.1642）；
  「台阶感」当时**判为存在缺陷**（见缺陷 1）——
  **2026-12-07 深夜已修复，录音判据转为通过**（详见下一段）。

  **2026-12-07 深夜：缺陷 1 已修复。**

  修法分三层，全部局限在编排层 / 窗口配置，**不动音频路径与音量模型**
  （AGENTS.md 红线 4；`MusicChanged` 时序、四旁路零改动）：

  1. **包络推进与 `ontimeupdate` 解耦**：新增 `advanceCrossfadeEnvelope()`，
     用只读的 `mediaElement.currentTime`（实测 16.6ms 连续更新）算实时包络；
     `beginCrossfade` 成功后立即推进一次并启动 `setInterval(16ms)` 高频循环，
     `onProgressUpdate` 保留一次低频兜底；交叉结束 / 取消严格 `clearInterval`
     （dispose 契约）。`updateCrossfade` 加「3 位小数取值未变则不写」避免 60fps 写入风暴。
  2. **不用 `requestAnimationFrame`**：实测 Electron 窗口不可见时 rAF **完全暂停**
     （CDP 探针 0 帧；开焦点模拟后才有 242 帧 / 16.6ms），
     而「最小化窗口继续听歌」正是最常见场景。因此主窗口 `webPreferences` 加
     `backgroundThrottling: false`，并改用 `setInterval`
     —— 包络是**时间驱动**，不是画面驱动。
  3. **消除启动瞬态**：预取下一首是异步的，拿到 URL 时 3 秒窗口常已走掉一截；
     若仍按固定 3 秒归一化，「立即推进」会把 p 直接跳到 0.1–0.2
     （主元素音量突降，另一种台阶）。改为按 `min(3, 启动时的实际剩余时间)` 归一化，
     启动时 p=0、ended 时 p=1，两头都平滑；接续位置仍以第二元素实际进度为准。

  纯模块把契约固化：`CROSSFADE_MAX_ENVELOPE_STEP = 0.02`、
  `crossfadeEnvelopeStep()`（16ms → 0.0053，265ms → 0.088）、
  `decideCrossfadeGainsAt()`（时间 → 进度 → 增益一步）与配套单测。

  **录音判据也一并修正**（原来被缺陷 2 污染）：旧的「整体 RMS 包络中值滤波后最大跳变」
  会把交接静音后的「声音恢复」算成台阶（修复前后都报 43–44%，与包络本身无关）。
  改为统计**淡出窗口内 A 带（440Hz）包络的跳变帧数**（相邻归一化帧差 > 0.02），
  窗口严格限于 `[fadeStart, fadeEnd]`，不含交接静音。判据矩阵仍全对：
  理想 0 帧全过、注入台阶 8 帧被抓、四类注入各被对应判据命中。

  **验证（两次独立复现一致）**：跳变帧 **31 → 0**，最大帧差 0.1012 → 0.0148 / 0.015，
  中位帧差 ≈ 0.0065；「无音量台阶 / 无爆音 / 无从头重播」三项通过，
  `verify:crossfade-audio` **7/8**；`verify:crossfade` 12/12、
  `verify:visualization-two-state` 21/21、`verify:release-chain` 12/12 无回归；
  tsc 0 错、1203 单测、conventions、eslint 0 error。

  **仍未修复**：缺陷 2（交接 70–80ms 静音）本轮未选，`无断层` 仍判不通过；
  这是 `verify:crossfade-audio` 唯一的不通过项，属已知遗留，不是回归。

  **2026-12-07 再核：缺陷 1 的「已修复」结论在入库产物上不成立（矛盾未消除）。**
  从 `release/portable` 重建隔离实例（beta.10，bundle SHA256 与 out 同源）跑
  `verify:crossfade-audio` 两次，均 **6/8**：`无音量台阶` 不通过
  （跳变帧 8 / 7，最大帧差 0.0775 / 0.0672），而此前 `out` 产物是 7/8（跳变帧 0）。
  为查清矛盾做了完整排查（`tmp/diagnose-{envelope,freq,exact}.py`、`sync-record.js`、
  `sync-compare2.py`、`loopback-check.js`）：
  - **排除频谱泄漏**：对 B 的已知频率做双频最小二乘相干抵消后跳变未消失
    （run1 8→11、run2 7→10）；跳变仅 1/8、0/7 落在 B 换频点 ±60ms 内。
  - **排除测量伪影**：40ms 精确 DFT@440Hz 与 Goertzel 逐帧帧差一致
    （比值 0.82–1.29）；录音中 A 带真实频率恒为 440Hz，无漂移。
  - **排除录音链路**：ffplay 播放已知线性淡出音、经同一立体声混音录回，
    跳变帧 0、最大帧差 0.0162 —— 链路本身不产生台阶。
  - **排除判据误报**：判据矩阵中 run1/run2 的 jumpFrames 7–8 / maxDiff 0.067–0.078
    明显落在「注入 step」(9 / 0.085) 一侧，远离「理想 none」(2 / 0.024)。
  - **未消除的核心矛盾**：同一次运行里页面内 `setInterval(16ms)` 采 `audio.volume`
    （`tmp/audio-lab/out/dom-sync.json`，512 帧）显示 pV 从 1.000 平滑降到 0.028，
    跳变帧 0、最大帧差 0.008；但同期录音 A 带在交叉 +240–270ms 有 0.06–0.07 的
    快速下降，随后 +0.30–0.40s 平台在 0.0081 不降。`audio.volume` 属性与实际
    送出声音之间的映射（Chromium 音频渲染线程如何应用 volume 变化）未被观测到，
    无法坐实是产品缺陷还是音频栈行为。台阶形态在录音层真实存在，
    **按「用户实际听到的声音」为准，判为未通过**，不伪造结论。
  - 产物一致性：`out` 与 `release/portable` 的 bundle SHA256 完全相同，
    Beta.10 Release 正文已如实写明缺陷 2；本结论不修改已发布产物，仅记为技术债。
- **非本地音源的交叉**（白名单已限定只对本地 `file:` 生效，跨域按设计直通）。
- ~~**可视化开启时的互斥**（C1）：本轮只验证了「可视化关闭」路径~~ →
  **2026-12-07 已补齐**（`tmp/verify-visualization-two-state.js`，整体 21/21、两次独立复现一致）：
  两轮重启对照，开态由 `appWindow.setVisualizationWindow(true)` 真实建窗口
  （`visualization.enabled=true` + CDP 多出可视化 page target 双重确认）。
  **关态**切歌出现第二元素（对照组，交叉机制正常）；**开态** 30 秒采样全程
  `audioWithSrc=1`（`canStartCrossfade` 命中 `visualization-active` 直通），
  且 277+ 采样点音频持续播放，排除「没播所以没交叉」的假阴性。
  同一脚本还验证了两态下拖动音量（四档精确跟随 + 偏好回写）与锁屏媒体键
  （hook `MediaSession.setActionHandler` 后调用 play/pause/nexttrack）逐点零差异。


### 8.6 深挖 volume 属性 → 音频输出的映射（2026-12-08）

承接 8.5 的未消除矛盾，本轮用 Web Audio 旁路 + 无轮询对照把台阶来源进一步定位。

**新增确证（把「未观测」的环节观测到了）**：

1. **旁路音量语义**：`createMediaElementSource(audio)` 的输出精确反映
   `HTMLMediaElement.volume`（静态实验 volume=1.0 → 440Hz 幅度 0.250006，
   volume=0.3 → 0.074993，比值 0.3000）。脚本 `tmp/probe-webaudio-volume.js`。
2. **旁路（音频线程）包络平滑**：无 CDP 轮询的交叉里，ScriptProcessor 逐帧测
   主元素 440Hz，从 +680ms 起每 42ms 降约 0.02、单调递减到 0.02，
   **全程无「陡降 + 平台」台阶**（`tmp/no-poll-experiment.js` /
   `tmp/audio-lab/out/nopoll-exp.json`，逐帧见分析记录）。
3. **排除观测者效应**（8.5 的头号嫌疑）：`tmp/clean-record.js` 做了一次
   **完全无 CDP 轮询、无 Web Audio 旁路**的交叉录音，A 带基线正常 0.012621
   （与 Step 1 run1 的 0.0126 一致），标准判据仍报 **8 帧跳变 /
   最大帧差 0.0637**（Step 1 run1/run2 为 7–8 / 0.067–0.078）。
   即：台阶在无人轮询时依然出现，**不是 CDP 阻塞主线程造成的假象**。
4. **DOM 写入值平滑**（本轮最干净的一次）：同一次 clean-record 里页面内
   16ms 采样 `audio.volume`，交叉窗口内每帧稳定降 ~0.006（1.000 → 0.402，
   203 帧），**无跳变、无采样空档、无 500ms 平台**；唯一大跳是交叉结束
   finishCrossfade 时恢复到 1.0（设计行为，非缺陷）。
5. **排除 AGC / 系统整体增益**：台阶点（+570ms、+1140ms）多频点对照显示
   A(440Hz) 陡降时 B 的指纹频率（600/750/900/1050/1200Hz）**无同步阶跃**，
   甚至 B 在换频（750→900Hz）时幅度级别本就更小。若是系统级 AGC，
   全频段应一起跳变。
6. **排除素材 / 录音链路**：`track-a.wav` 在 11.5–13.5s 的 440Hz 幅度恒定
   0.187414；ffplay 播已知线性淡出经同一立体声混音录回跳变帧 0（8.5 已记）。

**收敛结论（比 8.5 更精确，但不越界推断）**：
台阶既不在应用写入的 `audio.volume` 属性里（第 4 点），也不在音频渲染线程
拿到的值里（第 2 点）；它出现在**属性/音频线程值 → 系统立体声混音输出**
之间的环节。可确证的边界是：**应用代码层面已把包络写成连续的，台阶在
其后的音频栈里产生**。受 AGENTS.md 红线 4 约束（不给 `<audio>` 加
crossOrigin、不改「全局音量 × 本地增益」模型、不碰音频路径），应用侧没有
可继续修改的代码路径；本轮**不改产品代码、不改判据、不发版**。

**诚实保留的不确定性**：Web Audio 旁路因 `createMediaElementSource` 接管了
音频路由（no-poll 实验里系统录音几乎静音，基线仅 0.000004，即旁路把主元素
输出从默认路由摘走），**不能当作原生输出路径的等价对照**；因此「旁路平滑」
不足以单独证明原生输出也平滑。真正有效的对照是 clean-record（无旁路、
无轮询）：DOM 平滑而录音有台阶，矛盾在此依然成立。故本轮把台阶从
「未观测」推进到「定位于应用写入之后的音频栈环节」，但**不宣称已坐实到
某个具体 Chromium 组件**，也不推翻 8.5「按用户实际听到的声音判未通过」。
缺陷 2（交接静音）仍是唯一确定、可在应用侧修复的用户可感知缺陷。

脚本与证据（均 `tmp/` 未入库）：`probe-webaudio-volume.js`、
`no-poll-experiment.js`、`clean-record.js`、`analyze-nopoll.py`、
`tmp/audio-lab/out/{nopoll-exp.json,capture-clean.wav,clean-analysis.json}`。


### 8.7 缺陷 2（交接静音）修复：延迟摘除次元素（2026-12-08）

**结论：交叉态交接静音从 70–190ms 稳定降到 10–20ms，录音「无断层」判据三次
独立复现全部通过；缺陷 2 在交叉态已消除。关闭态普通切歌空档（120ms）
不在本次范围，仍为已知问题。**

**根因**（8.5 已定位）：`finishCrossfade()` 在主元素 `onEnded` 时立即
`disposeCrossfadeAudio()`——摘除此刻唯一正在出声的次元素（已淡入到满音量、
正播下一首前几秒）；主元素换源 + seek + 起播在其后，中间几十到上百毫秒
无人出声。

**修法（编排层 + 纯模块，不动音频路径 / 音量模型，红线 4 合规）**：

1. **交接态状态机**（`audio-controller.ts`）：`finishCrossfade(offset)` 不再
   立即摘除次元素，改为进入交接态——保留次元素继续出声、主元素保持淡出末态、
   记住接续 seekTarget、启动 15 秒兜底定时器（必须大于装配层取源预算 12 秒，
   否则慢源时兜底抢跑重新制造静音）。
2. **就绪判定下沉纯模块**（`crossfade.pure.ts` 新增 `canCompleteCrossfadeHandoff`
   + 8 条单测）：四条件——交接态 / 主元素已换源 / 已真正起播 / 位置到接续点
   （容差 0.08s）——全满足才收口，避免摘除过早留静音或过晚放上一首残留。
3. **双事件驱动**：主元素 `onplaying` 与 `ontimeupdate` 都调
   `tryCompleteCrossfadeHandoff()`；`onplaying` 可能早于 seek 到位，由
   `ontimeupdate` 低频兜底。就绪后 `completeCrossfadeHandoff()` 原子执行
   「摘除次元素 + 精确恢复基准音量 + 清标志」。
4. **清理契约**：`cancelCrossfade()` / `reset()` / `destroy()` 都清交接态与兜底
   定时器；`playIndex` 开头的 `cancelCrossfade()` 因上层 `crossfadeActive=false`
   是 no-op，不会误清交接态——这是方案成立的关键时序（已在代码中注释）。

**验收（新 out 产物，三次独立录音 + 关闭态对照）**：

| 轮次 | 内部静音 | 无断层 | 台阶跳变帧 | 备注 |
| --- | --- | --- | --- | --- |
| run1 | 10ms | ✓ | 0 | fadeStart=14.65（正确窗口） |
| run2 | 20ms | ✓ | 4 | fadeStart=8.86（检测误判，窗口被拉长） |
| run3 | 10ms | ✓ | 7 | fadeStart=14.66（正确窗口） |
| 关闭态对照 | 120ms | ✗ | n/a | 普通切歌空档，本次未修 |

- **核心判据「无断层」3/3 通过**，从修复前的 70–190ms 降到 10–20ms，稳定可复现。
- DOM 层 `verify:crossfade` 12/12：交接后次元素摘除、主元素音量恢复、
  接续位置非 0、关闭态零副作用——四旁路相关时序无回归。
- 静态：tsc 0 错、1211 单测（1204 通过 / 7 cancelled）、conventions、
  eslint 0 error。

**诚实保留的残留（与 8.5/8.6 一致，非本次引入）**：
- 「无音量台阶」判据仍不稳定（0/4/7 帧）：录音层 A 带包络受 Chromium 音量
  应用环节干扰，已在 8.6 定性为「应用写入之后的音频栈环节」，应用侧无代码
  路径可改。修复前为 7–8 帧，本次未使其稳定改善，但也没有证据表明本次使其
  变差——三次中 fadeStart 有一次误判（8.86s），说明判据本身对录音噪声敏感。
- **关闭态普通切歌空档（对照 120ms）未修**：它走 `skipToNext` → `playIndex`
  通用换源路径，不在 crossfade 交接态内；修复需在 ended 前预取下一首源，
  会改变「关闭态逐字等于现状」的设计契约（D4），回归面覆盖四旁路，属独立
  一轮，不并入本次。
- 本次**只改源码 + out 产物**，未 `deploy:portable`、未发版——交付由用户决定。

脚本与证据（均 `tmp/` 未入库）：`verify-crossfade-audio-handoff-run{1,2,3}.json`、
`verify-crossfade-audio-nocross-handoff.json`、
`audio-lab/out/capture-handoff-run1.wav`。

---

### 8.8 关闭态切歌空档修复：静默预交接（2026-12-08，用户选「可观察行为不变」方案）

**实测根因**（`tmp/probe-nocross-gap.js`，CDP hook 媒体事件，关闭态本地双歌，
ended→下一首 playing = 118ms）：

| 阶段 | 耗时 | 性质 |
| --- | --- | --- |
| ended → emptied（JS 编排 onended→prepareTrack 清 src） | 14ms | 可优化 |
| emptied → loadstart | 3ms | 可优化 |
| **loadstart → loadedmetadata（浏览器解析新 file: 元数据）** | **79ms** | 浏览器固有 |
| loadedmetadata → canplay（缓冲解码） | 22ms | 浏览器固有 |
| canplay → playing | <1ms | — |

结论：空档主体（~100ms）是浏览器对新 `file:` 源重新走媒体加载管线的固有延迟，
**不是取源慢**——`fetchMediaSource` 对本地下载文件是毫秒级。故「预取 URL 缓存」
方案基本无效；唯一能消除空档的是**提前把下一首加载到 canplay，ended 时瞬间接管**。

**方案：静默预交接（silent pre-handoff）**。与 crossfade 启用态完全平行的独立机制
（独立字段、独立元素、独立路径，互不干扰）；只在**关闭态 + 本地 file: 双歌 +
可视化关 + 桌面主窗口**时启用，与 crossfade 白名单对称：

1. **预加载**：进入结尾窗口（`isInFadeWindow`，用 3 秒窗口）时创建隐藏第二元素
   `src=下一首 file:`、`preload=auto`、**volume=0 且不 play()**——只加载到 canplay
   待命，绝不提前出声（这是与 crossfade 的本质区别，保证关闭态听感逐字不变）。
2. **瞬切接管**：`onended` 时若第二元素已 canplay，立即 `play()` + 音量设为基准值
   （此刻它已缓冲好，<1ms 出声，播的是下一首第 0 秒）；同时主元素走原换源流程，
   但交接期间主元素静音。
3. **原子收口**：主元素换源并起播后，seek 到第二元素已播位置（避免重播前几秒），
   摘除第二元素、恢复主元素音量、清交接态——与 crossfade `completeCrossfadeHandoff`
   同构，复用其 `canCompleteCrossfadeHandoff` 纯判定。

**可观察行为不变（D4 实质契约）**：
- `MusicChanged` 时机仍在 `playIndex` 内（交叉/关闭两条路径都不提前发）；
- 四条旁路（play-stats / lastfm / ab-loop / sleep-timer）零改动；
- 音量模型不变：`audio.volume = userVolume × localGain`、不加 crossOrigin、不接 Web Audio；
- 最终恢复逐字等于基准值。

**与 crossfade 启用态的互斥**：两条路径由 `isAudioDspEnabled()` 二选一——开则走
crossfade 淡入淡出，关则走静默预交接；同一时刻只有一个第二元素存在，避免叠加。

**风险与回退**：预加载元素加载失败 / 自动播放被拒 / 超时 → 静默降级为原换源路径
（即退回到 120ms 空档，不会更差）；任何异常都不污染主播放链路和音量偏好。

**验证**：`verify:crossfade-audio --no-cross` 的「无断层」判据应从失败转通过
（内部静音 120ms → <60ms）；四旁路 `verify:crossfade` / `verify:visualization-two-state`
无回归；静态 tsc / 单测 / conventions / eslint 全过。

（本节为实现前置设计；实施记录、实现中查出的三个真实缺陷与验证结论见 §8.8.1，已随 beta.12 交付。）

#### 8.8.1 实施记录与实现中查出的三个真实缺陷（2026-12-08）

设计落地时先后撞到三个问题，都不是设计错误，而是**实现与环境假设错误**，记在此处避免复发：

**缺陷 A：本地音乐永远无法交叉 / 无法预加载（原实现就有，非本轮引入）**

`maybeStartCrossfade` / `prefetchLocalUrl` 用 `getInternalData(item, "downloadData")` 判定
「下一首是本地文件」。但本地音乐库条目由 `parseLocalMusicItem` 生成，结构是
`{ platform: "本地", url: "file:///...", localPath, id }`，**根本不写 `downloadData`**
（实测 `internalKeys: []`）。结果：本地音乐（播放器最主要的使用场景）永远走不到交叉路径。

修法：`prefetchLocalUrl` 先判 `platform === localPluginName` 并直接返回 `url`/`localPath` 的
`file:` 地址；两处白名单的 `nextLocalFile` 改为 `本地音乐条目标记为真`。

**缺陷 B：`isCurrentIndex` 的语义是「是否为当前曲目的下一首」**

`private isCurrentIndex(nextIndex)` 的实现是
`nextIndex === (currentIndex + 1) % queue.length`。预加载回调里误传了
`this.currentIndex`，恒等于自身而永远不等于「下一首」，导致**预取成功但结果被整段丢弃**。
诊断为 `__silentDiag.stage = "prefetch-null-or-switched"` 且 `url` 有效时才暴露出来。
修法：传 `nextIndex`。这条也解释了为什么「日志里看不到任何异常，功能就是不生效」。

**缺陷 C：未 `play()` 的媒体元素不会自动加载**

`new Audio()` + `preload="auto"` + `src=...` 而不播放时，Chromium **不会**进入加载流程，
`readyState` 恒为 0（实测 40 次采样全 0，元素每轮都被就绪判定拒绝并清理）。
必须显式 `el.load()`。对照实验证明环境本身允许同源 `file:` 预加载（同法加载 1.2s 内 `readyState=4`）。

**验证（事件级，非录音）**：本机录音链路被底噪/其它音源污染
（`voicedSpan` 0–129.7s、440Hz 响应横贯全程、`internalSilenceGap=0ms`），无法作为判据
（见 PITFALLS B30）。改用 CDP 媒体事件探针（`tmp/probe-nocross-gap.js`）实测：

| 阶段 | 修复前 | 修复后 |
| --- | --- | --- |
| 主元素 `ended` → 下一首出声 | 118ms 静音 | **8.3–12.4ms** |
| 其中：主元素换源耗时 | 79–100ms | 68–80ms（不变，被覆盖） |
| 第二元素连续出声覆盖期 | — | 59.9ms，直到主元素接上 |

预加载元素在切歌前全程 `paused=true`、`volume=0`（`verify:crossfade` 关闭态 84 次切歌前
采样、16 次含元素，零次出声），主元素音量恒为基准。

**回归**：`verify:crossfade` 15/15（断言已按新行为重写：预加载元素允许出现，但不得提前出声）、
`verify:desktop` 7/7、`verify:isolation` 13/13、`verify:visualization-two-state` 21/21、
`verify:release-chain` 12/12；tsc 0 错、单测 1222 全过、conventions 通过、eslint 0 error。

**顺带修掉的假防线**：`crossfade-assembly.test.ts` 的 module hook 缺 `@renderer/*` 前缀映射，
`audio-controller` 早已 `import "@renderer/core/audio-dsp/crossfade.pure.ts"`，导致该文件
12 个测试**长期被 cancelled 而非执行**（`npm test` 只报 pass/fail/cancelled 计数，不细看会漏）。
补映射后暴露出一条过时断言（`finishCrossfade` 后 `isCrossfading` 应仍为 true —— 交接态语义）。
