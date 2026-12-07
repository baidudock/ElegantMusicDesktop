# 均衡器 / crossfade 阶段 1 实施方案

> 日期：2026-12-06（阶段 1 骨架落地后更新：同日）
> 上游：`docs/superpowers/specs/2026-12-06-audio-dsp-isolation-plan.md`（隔离骨架与冲突矩阵）
> 前置：`docs/superpowers/specs/2026-12-06-stage0-readonly-probe-design.md`（阶段 0 只读探针，已落地）
> 约束：`AGENTS.md:120`「绝不动播放器音频路径」
> 状态：**阶段 1「默认关闭骨架」已落地；均衡器 / crossfade 本体仍未实现。**
> 未插入任何音频节点、未建第二个 `<audio>`、`track-player` 切歌调度零改动。
> **D1–D5 拍板结果与边界红线**：`src/renderer/core/audio-dsp/README.md`

## 一、结论先行

**均衡器与 crossfade 本体依然不实现**，原因不是工作量，而是边界：

- 二者都必须介入「声音怎么从 `<audio>` 到扬声器」这条路径本身
  （均衡器要插 `BiquadFilter`，crossfade 要同时输出两路音频），
  这与「不碰音频链路」在物理上矛盾；
- 一旦动音频链路，回归面覆盖「所有音源 × 可视化开/关 × 多窗口 × 锁屏媒体键」，
  不适合与旁路功能（播放统计 / AB 循环 / Last.fm）同批交付；
- 阶段 0 探针已落地并产出真机基线；2026-12-06 追加有音源复跑
  （`docs/stage0-baseline-with-source.json`：`sourceOrigin=file:`、
  `observedRealPlayback=true`、真实播放 2 曲目 / 154.07s），并用 tmp 观测夹具注入
  跨域 HTTPS 音源验证探针能正确识别 `https://dl.espressif.com`（`crossOrigin=null` 证 F6），
  **G3 识别能力已补齐**。
- 2026-12-07 补观测（`docs/stage0-baseline-g4-and-origin.json`）：
  ① **G3 真实分布** —— 真实便携版 22 首采样，`file:` 10 首（下载缓存）+
  `http://127.0.0.1:<port>` 12 首（本地转发服务，**同源**）+ **跨域 CDN 0 首**；
  用户真实播放统计 36 首全部来自 5 个在线平台。
  ② **切歌时序已补** —— 元素级媒体事件（`mediaResourceTimeline` 用 Resource Timing
  采不到 `file:`，属采集方式与本地音源不匹配，非 bug）：
  本地 ~54ms、同源转发 247–1091ms。
  ③ **G4 缺口性质查清** —— 三态实测（关 / 改配置 / 真开窗口）显示
  `alive` AudioContext **恒为 1**：`startVisualizationService()` 在主窗口 bootstrap 中
  无条件启动、元素 `playing` 即 attach，分析链路在「可视化关闭」时已存在；
  故 `audioContextCount` 不能区分可视化开/关，「使用强度」本质是**长期行为统计**，
  需埋点而非单次基线。

  ④ **G4 已加埋点**（`src/renderer/core/visualization-usage/`）——
  主进程按窗口生命周期下发 `VisualizationWindowOpened/Closed` command，
  主窗口只记「开了多久」（会话数 / 累计时长 / 自然日分桶）→ IndexedDB；
  **不记窗口位置 / 尺寸 / 效果名 / 频谱 / 歌名**，不碰音频链路。
  真机验证：开 8 秒 → 落库 `sessions=1 / durationMs=8069`，5 项判定全过。

  即便 ① ② 已补，③ 这一条仍支撑**范围收敛维持为「crossfade 优先、均衡器搁置」** ——
  但性质变了：卡点已从「观测维度不对 / 无法观测」变成「**观测器就位，等数据**」。
  埋点零成本、零侵入，可长期挂着；累计时长跨过阈值后重跑 `summarizeUsage` 即得判据。

本轮交付的是**阶段 1 隔离骨架**：`src/renderer/core/audio-dsp/`（默认关闭、零行为改动、
可静态验收），以及 §七 的 D1–D5 拍板结果。它与阶段 0 探针的关系是：
**探针负责取证，本方案负责把取证结果转成准入条件，骨架负责把准入条件固化成可回滚的代码边界**。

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
| G5 | 决策点 D1–D5 已拍板 | 见 §七 | 不进入（避免边做边改方向） |

**Go 之后的阶段 1 依然不改播放行为**，只是把「默认关闭的骨架」放进去。
真正改变行为的是阶段 2（crossfade 试点）与阶段 3（均衡器试点），
这两阶段必须各自独立提交、独立真机回归，不与旁路功能同批。

### G1–G5 复核结论（2026-12-06，详见 `audio-dsp/README.md` §二）

| # | 结论 | 处理 |
| --- | --- | --- |
| G1 基线留存 | ✅ | `verify:stage0` 五项 check + 四项零触碰复核全过，`docs/stage0-baseline.json` 已入库；有音源复跑基线 `docs/stage0-baseline-with-source.json` 亦全过 |
| G2 关闭态零差异 | ✅（自动化部分） | `verify:desktop` 7/7、`verify:isolation` 13/13；人工全量回归待有音源真机补做 |
| G3 音源分布 | ✅ 识别能力补齐 + 真实分布已观测（置信度中） | 本地 `file:`（有音源基线，`observedRealPlayback=true`）+ 跨域 `https`（tmp 夹具注入，`crossOrigin=null`）均正确识别 → 判据满足。**2026-12-07 真实分布**：22 首采样 `file:` 10 / 同源转发 12 / **跨域 CDN 0**（`docs/stage0-baseline-g4-and-origin.json`）；用户真实统计 36 首全在线平台。样本 22 首 / 周期 1 天，「未下载且无请求头」的真跨域组合未采到 → 维持收敛：**只做 crossfade 方案 B，跳过均衡器**（D5 不变） |
| G4 可视化强度 | 🟡 **采样器已就位，待累积期数据** | 三态实测查明 `alive` AudioContext **恒为 1**（分析链路无条件建立），`audioContextCount` 不能区分开/关。**2026-12-07 已加埋点**（`core/visualization-usage/`）：主进程按窗口生命周期下发 command，主窗口只记会话数与时长 → IndexedDB；真机验证开 8 秒落库 `sessions=1 / durationMs=8069`。强度档位需累计时长跨过阈值（rare 30min / occasional 5h）才有判据 → **均衡器暂不放开，待累积数据后复评 D1/D5** |
| G5 决策拍板 | ✅ | 用户拍板 D3 = 允许改切歌调度，其余按最稳定；D1–D5 全部定稿 |

**判定：Go，但范围收敛维持为「默认关闭骨架 + crossfade 路线优先、均衡器搁置」。**
有音源基线已补齐本地 `file:` 样本与真实播放证据；2026-12-07 又补了 G3 真实分布与切歌时序。
但 G4 这一条**不是「再采一次就能补上」** —— 它要的是时间序列而非快照，
单次基线永远答不了「用户多常用可视化」。换言之，阶段 3 的准入卡点已从
「数据缺失」转为「观测维度不对」，需要先决定**是否值得为它加埋点**。

## 四、阶段 1 模块骨架（已落地）

```
src/renderer/core/audio-dsp/
├── pure.ts                 # canEnableDsp / classifySource / decideGainEnvelope（零依赖、可单测）
├── pure.test.ts
├── capability.ts           # 只读能力探测：同源判定、AudioContext 可用性、可视化窗口状态
├── ownership.ts            # 单一所有权登记：谁先接管谁持有（阶段 1 只提供骨架，不接线）
├── ownership.test.ts       # 后来者一律被拒的契约
├── config.ts               # 特性开关读取（AppConfig，默认 false，旧配置缺 key 兜底）
├── index.ts                # setupAudioDsp()：关闭时立即 return
├── assembly.test.ts        # registerHooks 加载真实 index.ts，断言关闭态零订阅 / 零节点 / 零写盘
└── README.md               # D1–D5 决策定稿、G1–G5 复核、与 AGENTS.md:120 的边界红线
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

**实际落地比伪代码更保守两处**（按「最稳定」）：

1. 开启态**不登记任何配置监听**（零订阅），只调用一次 `canEnableDsp()` 并返回决策；
2. 探测输入用 `CONSERVATIVE_PROBE_ENV` 占位（所有能力位按最坏情况），因此
   **开关打开也恒为 `passthrough`，绝不产生 DSP 行为**。

也就是「开关打开 ≠ 功能启用」；阶段 2 才把真实探测输入与切歌调度接进来。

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

## 七、决策点与拍板结果（D1–D5）

| # | 决策 | 选项 | 影响 |
| --- | --- | --- | --- |
| **D1** | 是否接受「均衡器与可视化互斥」 | 接受（阶段 3 前） / 先做方案 E | 决定阶段 3 能否开工；互斥是绕过 C1 的唯一低成本路径 |
| **D2** | 特性开关形态 | AppConfig 持久化 / 仅 dev 强制开关 / 灰度白名单 | 影响 prod 暴露面与回滚速度 |
| **D3** | crossfade 是否允许改 `track-player` 切歌调度 | 允许（方案 B 必需） / 不允许（则 crossfade 无法实现） | 这是「不碰音频链路」边界里最需要明确的一条：**改调度 ≠ 改音频链路**，但必须用户确认 |
| **D4** | 网页版 / iOS 是否纳入 | 仅桌面 / 全端 | 全端需方案 E + 三端回归，工作量数量级上升 |
| **D5** | 阶段 0 基线里跨域音源占比高时 | 只做 crossfade / 均衡器继续搁置 | 直接来自 G3 的观测结果 |

### 拍板结果（2026-12-06）

用户指令：`D3 先按允许改切歌调度来，D1–D5 你按最稳定`。
「最稳定」判据：**默认关闭 > 最小暴露面 > 可静态验收 > 可一键回滚 > 功能覆盖**。

| # | 定稿 | 生效阶段 |
| --- | --- | --- |
| D1 | **接受互斥**（阶段 3 前不做方案 E） | 阶段 3 |
| D2 | **AppConfig 持久化 + 默认 `false` + prod 无 UI 入口**（旧配置缺 key 兜底 false，无需 schema 迁移） | 阶段 1（已落地） |
| D3 | **允许改切歌调度**（用户指定），但严格限定为「切歌时序钩子」：不改 `<audio>` 属性、不改 F1 音量模型、不接管主元素；必须独立提交并单独回归四个旁路功能 | **阶段 2，本阶段未预支** |
| D4 | **仅桌面**（网页版 / iOS 不纳入），桌面 bootstrap 是唯一挂载点 | 阶段 1–3 |
| D5 | **只做 crossfade，均衡器继续搁置**（基线无法证明同源占比，按最坏情况处理） | 阶段 2/3 排期 |

完整理由、D3 四条红线与回滚口径见 `src/renderer/core/audio-dsp/README.md` §一 / §五。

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

## 九、阶段 1 边界声明（已做 / 仍不做）

**阶段 1 已做，且仅做这些**：

- 新增独立目录 `src/renderer/core/audio-dsp/`（纯逻辑、只读能力探测、所有权骨架、
  配置读取、装配层、三类单测、`README.md` 决策定稿）；
- `AppConfig` 增加 `audioDsp.enabled`（默认 `false`，**无设置页 UI、无 i18n key**）；
- 桌面 `bootstrap.ts` 末尾挂载 `setupAudioDsp()`（关闭态立即 return，幂等）。

**仍明确不做**（留给阶段 2/3，且每阶段独立提交）：

- 不建第二个 `<audio>` 元素、不创建 `AudioContext`、不接 `BiquadFilter`；
- 不改 `audio-controller.ts`；**不改 `track-player/index.ts` 切歌调度**
  （D3 授权已拍板但本阶段未预支，见 §七 红线）；
- 不改可视化采集链路（`captureStream` / `AnalyserNode`）；
- 不把阶段 0 探针改造成「主动接管探测器」——它保持只读；
- 不给设置页加开关 UI —— 功能未实现就不该让用户看见入口。

**下一轮（阶段 2）开工前置**：① G3 识别能力已补齐（本地 `file:` 基线 +
跨域 https 观测），G4 可视化使用强度与切歌时序（`mediaResourceTimeline`）仍缺；
② D3 切歌调度改动必须独立一次提交 + 单独回归「AB 循环 / 睡眠定时 / Last.fm / 播放统计」；
③ **用户确认 crossfade 灰度的音源白名单（尚未确认，硬前置）**。
三条齐备前，音频链路保持不动。
