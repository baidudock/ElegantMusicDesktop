# 均衡器 / crossfade 阶段 1 实施方案（只出方案，不实现）

> 日期：2026-12-06
> 上游：`docs/superpowers/specs/2026-12-06-audio-dsp-isolation-plan.md`（隔离骨架与冲突矩阵）
> 前置：`docs/superpowers/specs/2026-12-06-stage0-readonly-probe-design.md`（阶段 0 只读探针，本轮落地）
> 约束：`AGENTS.md:120`「绝不动播放器音频路径」
> 状态：**本轮只产出方案与准入判断，不改任何代码、不插入任何音频节点、不建第二个 `<audio>`**

## 一、结论先行

**本轮不实现均衡器，也不实现 crossfade。** 原因不是工作量，而是边界：

- 二者都必须介入「声音怎么从 `<audio>` 到扬声器」这条路径本身
  （均衡器要插 `BiquadFilter`，crossfade 要同时输出两路音频），
  这与「不碰音频链路」在物理上矛盾；
- 一旦动音频链路，回归面覆盖「所有音源 × 可视化开/关 × 多窗口 × 锁屏媒体键」，
  不适合与旁路功能（播放统计 / AB 循环 / Last.fm）同批交付；
- 阶段 0 探针本轮刚落地，**真机基线与 C1/C2 的实际表现需要先有观测数据**，
  再据此判断阶段 1 是否值得进入。

本方案给出的是「如果决定进入阶段 1，第一步具体怎么做」以及「哪些决策需要拍板」。
它与阶段 0 探针的关系是：**探针负责取证，本方案负责把取证结果转成准入条件**。

## 二、阶段 0 已交付什么（本轮）

| 交付 | 位置 | 作用 |
| --- | --- | --- |
| 只读诊断桥 | `src/renderer/core/stage0-probe/` | 零订阅 / 零写入 / 零音频节点，默认与现状逐字一致 |
| 真机脚本 | `scripts/verify-stage0-probe.js`、`npm run verify:stage0` | 采音源 origin / 可视化开关 / captureStream 能力 / AudioContext 数 / 媒体资源时序 |
| 机器防线 | `assembly.test.ts` | 断言零订阅、零写盘、`forbiddenCalls` 空、源码无音频关键词 |
| 附带收益 | 五项 check | 顺带把「播放统计真能读」从「人工真机确认」变成可自动取证 |

**探针只读观测，不产生任何 DSP 决策所必需的「接管可行性」结论**：
它不调用 `createMediaElementSource`、不建 `AudioContext`、不读 `<audio>` 是否被接管。
因此阶段 0 能确认的是「现状长什么样」，不能确认「接管后会不会静音」——
后者必须靠阶段 2/3 的受控试点真机验证。这一点在准入判断里必须写清，避免过度解读基线。

## 三、阶段 1 准入判断（Go / No-Go）

进入阶段 1 只做**开关与探测骨架**（不改行为），仍需同时满足：

| # | 条件 | 判据 | 不满足时 |
| --- | --- | --- | --- |
| G1 | 阶段 0 真机基线已留存 | `verify:stage0` 五项 check 全过 + 四项零触碰复核全过 | 不进入，先修探针 |
| G2 | 关闭态零差异 | `verify:desktop` 7/7、`verify:isolation` 13/13、人工全量回归 | 不进入 |
| G3 | 音源分布已知 | 基线里 `sourceOrigin` 能区分本地 / 同源 / 跨域；跨域占比高则均衡器试点价值下降 | 只做 crossfade 方案 B，跳过均衡器 |
| G4 | 可视化使用强度已知 | `visualizationEnabled` + 用户是否常用可视化窗口；常用则 C1 互斥代价高 | 均衡器继续搁置，或先排期方案 E |
| G5 | 决策点 D1–D4 已拍板 | 见 §七 | 不进入（避免边做边改方向） |

**Go 之后的阶段 1 依然不改播放行为**，只是把「默认关闭的骨架」放进去。
真正改变行为的是阶段 2（crossfade 试点）与阶段 3（均衡器试点），
这两阶段必须各自独立提交、独立真机回归，不与旁路功能同批。

## 四、阶段 1 模块骨架（只描述，不落地）

```
src/renderer/core/audio-dsp/
├── pure.ts                 # canEnableDsp / classifySource / decideGainEnvelope（零依赖、可单测）
├── pure.test.ts
├── capability.ts           # 只读能力探测：同源判定、AudioContext 可用性、可视化窗口状态
├── ownership.ts            # 单一所有权登记：谁先 createMediaElementSource 谁持有
├── config.ts               # 特性开关读取（AppConfig，默认 false）
├── index.ts                # setupAudioDsp()：关闭时立即 return
├── assembly.test.ts        # registerHooks 加载真实 index.ts，断言关闭态零订阅 / 零节点 / 零写盘
└── README.md               # 与 AGENTS.md:120 的边界说明
```

### 七条硬规则（沿用隔离方案 §五，阶段 1 必须全部可静态验收）

1. **独立目录**，不 import、不修改 `audio-controller.ts` 任何私有字段；
   只允许通过 `trackPlayer` 公开 API 读状态。
2. **特性开关默认 `false`**：关闭时 `setupAudioDsp()` 立即 return，
   **不订阅事件、不创建 `AudioContext`、不建第二个元素** —— 代码路径与现状逐字一致。
3. **能力探测 `canEnableDsp(source)`**：同源 / 本地文件 + 无可视化窗口 +
   `AudioContext` 可用 + 主元素未被其他模块接管，四条全真才允许。
4. **接管登记（单一所有权）**：模块内维护全局登记，后来者一律降级直通，杜绝 C4。
5. **跨域音源一律直通**：绝不设置 `crossOrigin`；探测失败静默降级、不弹错、不中断播放。
6. **音量只复算不改写**：第二元素用复制的 `userVolume × localGain` 公式；
   主元素 `volume` 仍由 audio-controller 独占。
7. **可视化仲裁**：均衡器启用期间禁用 `captureStream` 可视化（互斥），并在 UI 明示。

### `setupAudioDsp()` 关闭态的伪代码（阶段 1 唯一新增的运行时代码）

```ts
export function setupAudioDsp() {
    if (!AppConfig.getConfig("audioDsp.enabled")) {  // 默认 false
        return;                                      // ← 与现状逐字一致
    }
    // 阶段 1 到此为止：只登记配置监听，不建任何节点、不订阅播放器事件
    // 阶段 2/3 才在此之后接入 crossfade / BiquadFilter
}
```

阶段 1 的验收不是「效果对不对」，而是**「开关关着时，应用和没加这个模块时完全一样」**。

## 五、阶段 2 / 3 落地顺序（方案 B → 方案 A+D）

隔离方案 §四 的结论继续有效：**D 为骨架，crossfade 走 B，均衡器走 A 但受 D 约束并互斥可视化**。

### 阶段 2：crossfade 试点（方案 B，优先）

- 新建**独立第二个 `<audio>` 元素**预加载下一首，交叉点两元素 volume 线性交错，
  结束后交回主元素。**不接管主元素**、不动 F1 主音量模型、不动 `captureStream`。
- 必须复制 `userVolume × localGain` 公式（只复算，不写主元素 `volume`）。
- 第二个元素同样**绝不加 `crossOrigin`**（F6）。
- 需要改 `track-player` 切歌调度 —— 这是本方案里**唯一可能碰到播放调度**的地方，
  必须独立提交、单独回归「AB 循环 / 睡眠定时 / Last.fm / 播放统计」四个旁路功能。
- 灰度：仅本地 / 同源音源 + 可视化关闭时可启用；其余自动直通。

### 阶段 3：均衡器试点（方案 A + D）

- `createMediaElementSource` → `BiquadFilter` 链 → destination。
- 触发 C1（`captureStream` 互斥）必须在 UI 明示并强制关闭可视化采集。
- `MusicChanged` 时重建节点、seek 后加淡入淡出包络，避免爆音。
- 各频段极值、恢复直通后音量一致性、AudioContext 不泄漏（反复开关 20 次节点数回落）
  都要真机验收。

### 阶段 4（可选，独立大变更）

方案 E：可视化采集统一到 Web Audio `AnalyserNode`，解除 C1 互斥。
**触碰 F3/F4，需桌面 / 网页 / iOS 三端全量真机回归**，不与阶段 2/3 同批。

## 六、回滚、监控与失败安全

- **回滚**：开关置 `false` 或删除 `setupAudioDsp()` 调用即可；模块不持有主 `<audio>`
  引用，卸载后自然回到现状，**无需改 `audio-controller.ts`**。
- **监控**：dev 记录每次探测结果 / 降级原因 / 节点数；prod 只记降级计数，不记音源 URL。
- **失败安全**：任何异常（`AudioContext` 创建失败、节点连接抛错、CORS）→
  立即拆图 + 恢复直通 + 关闭本模块本次会话，**绝不 throw 到播放链路**。
- **隐私**：沿用阶段 0 探针口径，日志只记 origin / 降级计数，不记完整音源 URL 与凭据。

## 七、需要拍板的决策点（进入阶段 1 之前）

| # | 决策 | 选项 | 影响 |
| --- | --- | --- | --- |
| **D1** | 是否接受「均衡器与可视化互斥」 | 接受（阶段 3 前） / 先做方案 E | 决定阶段 3 能否开工；互斥是绕过 C1 的唯一低成本路径 |
| **D2** | 特性开关形态 | AppConfig 持久化 / 仅 dev 强制开关 / 灰度白名单 | 影响 prod 暴露面与回滚速度 |
| **D3** | crossfade 是否允许改 `track-player` 切歌调度 | 允许（方案 B 必需） / 不允许（则 crossfade 无法实现） | 这是「不碰音频链路」边界里最需要明确的一条：**改调度 ≠ 改音频链路**，但必须用户确认 |
| **D4** | 网页版 / iOS 是否纳入 | 仅桌面 / 全端 | 全端需方案 E + 三端回归，工作量数量级上升 |
| **D5** | 阶段 0 基线里跨域音源占比高时 | 只做 crossfade / 均衡器继续搁置 | 直接来自 G3 的观测结果 |

## 八、每阶段通用验收清单（沿用隔离方案 §七）

自动化：`npm test`、`tsc --noEmit`、`eslint ./src`、`verify:conventions`、
`verify:desktop`（7/7）、`verify:isolation`（13/13）、`verify:stage0`（五项 check + 四项零触碰）。

人工（CDP 冒烟不覆盖音频听感，必须真机）：

- [ ] 本地 mp3 / 插件跨域直链 / 网络歌单，三类音源各播一遍，**都不能播不出来**
- [ ] 可视化窗口开 / 关两种状态下切歌、拖动音量、锁屏媒体键
- [ ] 均衡器各频段拉到极值，无削波爆音；恢复直通后音量与之前一致
- [ ] crossfade 衔接处无断层 / 无重复起播；拖进度条、AB 循环、睡眠定时同时启用
- [ ] 桌面歌词 / 迷你模式 / 可视化三个独立窗口不出现静音或崩溃
- [ ] 特性开关关闭后，逐项复跑上述用例，确认与现状无差异
- [ ] CPU / 内存：`AudioContext` 不泄漏（反复开关 20 次后节点数回落）
- [ ] 阶段 0 探针在关闭态复跑，AudioContext 数量与基线一致

## 九、本轮明确不做（边界声明）

- 不新增 `src/renderer/core/audio-dsp/` 任何文件；
- 不往 `AppConfig` 加 `audioDsp.*` 开关；
- 不建第二个 `<audio>` 元素、不创建 `AudioContext`、不接 `BiquadFilter`；
- 不改 `audio-controller.ts` / `track-player/index.ts` 切歌调度；
- 不改可视化采集链路（`captureStream` / `AnalyserNode`）；
- 不把阶段 0 探针改造成「主动接管探测器」——它保持只读。

**下一轮若决定进入阶段 1，第一件事是把本方案 §七 的 D1–D5 拍板结果写进
`audio-dsp/README.md`，然后再动代码。**
