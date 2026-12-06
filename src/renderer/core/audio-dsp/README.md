# audio-dsp —— 均衡器 / crossfade 隔离骨架（阶段 1）+ crossfade 实现（阶段 2）

> 定稿日期：2026-12-06
> 用户指令：`D3 先按允许改切歌调度来，D1–D5 你按最稳定`
> 上游文档：
> - `docs/superpowers/specs/2026-12-06-audio-dsp-isolation-plan.md`（冲突矩阵与 7 条硬规则）
> - `docs/superpowers/specs/2026-12-06-eq-crossfade-stage1-plan.md`（阶段 1 方案与 D1–D5）
> - `docs/superpowers/specs/2026-12-06-crossfade-stage2-design.md`（**阶段 2 设计与启用态验收**）
> - `docs/superpowers/specs/2026-12-06-stage0-readonly-probe-design.md`（阶段 0 真机基线）
> 硬约束：`AGENTS.md:120`「绝不动播放器音频路径」

## 零、状态声明（先读这一段）

**当前状态：阶段 1 骨架 + 阶段 2 crossfade 实现均已落地，均衡器仍搁置。**

- 特性开关 `audioDsp.enabled` 默认 `false`，**无设置页 UI 入口**；
- **关闭态**：`setupAudioDsp()` 立即 return，不订阅事件、不创建音频节点、不写盘、
  不调用任何播放器命令、不 import `audio-controller` / `track-player` / 可视化模块；
  crossfade 接线同样在关闭态零副作用（真机验证：关闭时 DOM 里不出现第二 `<audio>`）；
- **开启态**：crossfade 按白名单生效 —— 仅「本地 `file:` 双歌 + 可视化关闭 + 桌面主窗口」
  才交叉，其余一律直通。启用态真机验收结论见
  `docs/superpowers/specs/2026-12-06-crossfade-stage2-design.md` §八；
- **均衡器（方案 A/E）仍未实现**，按 D1/D5 搁置。

> 验收目标分两层：①「开关关着时，应用和没加这个模块时完全一样」（已验证）；
> ②「开关打开时，交叉淡化真的发生且数值正确」（2026-12-06 深夜补做，
> 过程中查出并修复两个致命 bug，详见设计文档 §八）。

---

## 一、D1–D5 拍板结果

用户已把 D3 定为「允许改切歌调度」，其余 D1/D2/D4/D5 授权按**最稳定**选择。
「最稳定」在本模块的判据是：**默认关闭 > 最小暴露面 > 可静态验收 > 可一键回滚 > 功能覆盖**。

| # | 决策 | 定稿 | 为什么这是最稳的一档 | 生效阶段 |
| --- | --- | --- | --- | --- |
| **D1** | 均衡器与可视化互斥 | **接受互斥**（阶段 3 前不做方案 E） | 互斥是绕过 C1（`captureStream` 与 Web Audio 接管抢同一元素）唯一低成本路径；方案 E 要改 F3/F4 可视化采集链路，属阶段 4 独立大变更，现在碰等于把三端回归提前引爆 | 阶段 3 |
| **D2** | 特性开关形态 | **AppConfig 持久化 + 默认 `false` + prod 无 UI 入口** | 比「灰度白名单」暴露面更小（用户无法从界面误开），比「仅 dev 强制开关」更平滑（阶段 2 可直接复用同一 key 做灰度）；`IAppConfig` 全 key 可选，旧配置缺 key 时读取兜底为 `false`，**无需 schema 迁移**；回滚只需改配置或删掉 `setupAudioDsp()` 调用 | 阶段 1（本阶段） |
| **D3** | crossfade 是否允许改 `track-player` 切歌调度 | **允许**（用户明确指定） | 方案 B 需要预加载下一首并在交叉点交接，不改切歌调度做不干净。**改调度 ≠ 改音频链路**：授权范围严格限定为「切歌时序钩子」，不包括改 `<audio>` 的 `src` / `volume` / `crossOrigin`、不包括 F1 音量模型、不包括接管主元素 | **阶段 2**（独立提交 + 单独回归四个旁路功能） |
| **D4** | 网页版 / iOS 是否纳入 | **仅桌面** | 网页版 iOS 只有策略 B（`createMediaElementSource` 接管）会直接触发 C1/C6 行为分叉；全端需方案 E + 三端回归，工作量数量级上升。桌面主窗口是唯一挂载点，与阶段 0 探针、播放统计一致 | 阶段 1–3 |
| **D5** | 基线跨域音源占比高时 | **只做 crossfade，均衡器继续搁置** | 真机基线 `sourceOrigin` 为空（见 §三 G3），**无法证明本地/同源占比**；按最坏情况处理即「假设跨域占多数」，均衡器走方案 A 会因 CORS 静音/播不出来（违反 F6），因此搁置；crossfade 方案 B 不接管主元素，不受 C2 影响 | 阶段 2/3 排期时 |

**D3 授权的红线**（写死，防止未来被过度解读）：

1. 允许改的只有 `track-player` 的**切歌调度时序**；
2. 不允许改 `audio-controller.ts` 任何字段、不允许写 `<audio>.volume`（F1/F2）、
   不允许加 `crossOrigin`（F6）、不允许 `createMediaElementSource` 接管主元素（阶段 3 另议）；
3. 必须**独立一次提交**，且单独回归「AB 循环 / 睡眠定时 / Last.fm / 播放统计」四个旁路功能；
4. 本阶段（阶段 1）**不预支这条授权**，`track-player` 保持零改动。

---

## 二、G1–G5 准入复核（基于 `docs/stage0-baseline.json`）

| # | 条件 | 结论 | 依据 / 处理 |
| --- | --- | --- | --- |
| **G1** | 阶段 0 真机基线已留存 | ✅ 满足 | `verify:stage0` 五项 check + 四项零触碰复核全过，基线文件已入库 |
| **G2** | 关闭态零差异 | ✅ 满足（自动化部分） | `verify:desktop` 7/7、`verify:isolation` 13/13；**人工全量回归待有音源真机补做**，已列入 §六 |
| **G3** | 音源分布已知 | ✅ **识别能力已补齐 → 范围收敛维持** | 两类 origin 均已实测正确识别：本地 `file:`（`docs/stage0-baseline-with-source.json`，`observedRealPlayback=true`，2 曲目 / 154.07s）+ 跨域 `https://dl.espressif.com`（tmp 观测夹具注入，五项 check 全过、`crossOrigin=null` 证 F6）。判据「能区分本地/跨域」**满足**；但跨域样本是**测试条件注入**、非用户真实分布，`mediaResourceTimeline: []` 与「跨域占比」仍未知 → 按最坏情况维持收敛：**只做 crossfade 方案 B，跳过均衡器**（D5 不变） |
| **G4** | 可视化使用强度已知 | ⚠️ **部分补齐 → 范围收敛维持** | 有音源基线下播放中 `visualizationEnabled: false`、`audioContextCount: 0` —— 首次证明「本地播放本身不建 AudioContext」；但「用户是否常用可视化」仍未知。**均衡器继续搁置**，不排期方案 E（D1/D5 不变） |
| **G5** | 决策点已拍板 | ✅ 满足 | 本文件 §一，D1–D5 全部定稿（方案原文写 D1–D4，本轮把 D5 一并定掉） |

**Go 判定：可以进入阶段 1，但范围是「默认关闭骨架 + crossfade 路线优先，均衡器搁置」。**
G3/G4 已由有音源真机基线**部分补齐**（本地 `file:` 音源、播放态 `AudioContext=0` 已实测），
但跨域音源覆盖与可视化使用强度仍缺，按方案规则属收敛范围、非硬阻塞；收敛结论 D5 维持不变。
**阶段 2 开工前置**仍包括：跨域 / 网络音源基线与切歌时序（`mediaResourceTimeline`）补齐、
D3 独立提交 + 四条旁路回归、用户确认 crossfade 灰度音源白名单。

> 再次强调：阶段 0 探针只读观测现状，**不能**确认「接管后会不会静音」。
> C1/C2 的真实表现仍需阶段 2/3 受控试点真机验证，别把基线解读成接管可行性结论。

---

## 三、目录结构与职责

```
src/renderer/core/audio-dsp/
├── pure.ts            # 零依赖纯逻辑：音源分类 / 准入决策 / 增益包络复算 / 决策文本
├── pure.test.ts       # 每个具名值导出一份显式契约（verify:conventions 硬检查）
├── capability.ts      # 只读能力探测：把注入的环境事实转成准入输入，不碰浏览器全局
├── ownership.ts       # 单一所有权登记（规则 4 / C4）；阶段 1 只提供骨架，不接线
├── config.ts          # 特性开关读取；旧配置缺 key 时兜底 false
├── index.ts           # setupAudioDsp()：关闭立即 return；开启也只算决策、不建节点
├── assembly.test.ts   # registerHooks 加载真实 index.ts，机器防线见 §四
└── README.md          # 本文件
```

挂载：`src/renderer/document/bootstrap.ts` 末尾调用 `setupAudioDsp()`（幂等、无返回值消费）。
网页版 `src/web/bootstrap.ts` **不挂载**（D4）。

### 七条硬规则（沿用隔离方案 §五）与静态验收位置

| # | 规则 | 在本阶段如何被机器验收 |
| --- | --- | --- |
| 1 | 独立目录，不 import / 不改 `audio-controller.ts` 私有字段 | `assembly.test.ts` 源码扫描：目录内不出现 `audio-controller` / `track-player` / `visualization` 的 import |
| 2 | 开关默认 `false`，关闭时立即 return | 单测断言关闭态 `appConfigReads` 只有开关 key，且 `forbiddenCalls` 为空 |
| 3 | `canEnableDsp` 四条全真才允许 | `pure.test.ts` 逐条否定用例 + 组合用例 |
| 4 | 接管登记（单一所有权） | `ownership.test.ts` 断言后来者一律被拒、只有持有者可释放 |
| 5 | 跨域一律直通、绝不设置 `crossOrigin` | `pure.test.ts` 断言跨域/未知源返回 `passthrough`；目录源码扫描无该属性赋值 |
| 6 | 音量只复算不改写 | `pure.test.ts` 断言 `decideGainEnvelope` 是纯函数、不修改入参、结果钳在 [0,1] |
| 7 | 均衡器启用期间禁用可视化（互斥） | `pure.test.ts` 断言 `visualizationActive: true` 时返回 `passthrough` |

> `ownership.ts` 的配套单测为 `ownership.test.ts`（非 pure 模块，不受 verify:conventions 约束，
> 但同样用 `node:test` 直接加载）。

---

## 四、零行为改动的机器防线

`assembly.test.ts` 用 Node 22 `module.registerHooks` 加载**真实 `index.ts`**，把 `AppConfig` 换成可观测 stub，断言：

1. 关闭态：`setupAudioDsp()` 返回 `passthrough / feature-disabled`，
   **零订阅、零播放器命令、零写盘、零音频节点**；
2. 开启态：仍返回 `passthrough`（阶段 1 用保守探测输入），`forbiddenCalls` 依旧为空 ——
   即**开关打开也不改变任何播放行为**；
3. 目录内所有**非测试** `.ts` 源码（去注释）不含 `createMediaElementSource` / `new AudioContext` /
   `createGain` / `BiquadFilter` / `createElement("audio")` / `captureStream` 赋值等动作关键词；
4. `index.ts` 不 import 音频链路模块（规则 1）。

真机侧复核：阶段 0 探针在关闭态复跑，`audioContextCount` 必须与基线一致（`0`），
且 `verify:desktop` / `verify:isolation` 不退化。

---

## 五、回滚与失败安全

- **回滚**：把 `audioDsp.enabled` 置 `false`（默认即是），或删掉 `bootstrap.ts` 里那一行调用。
  模块**不持有主 `<audio>` 引用**、不注册全局桥、不写 IndexedDB，卸载后自然回到现状，
  **无需改 `audio-controller.ts`**。
- **失败安全**：阶段 1 没有任何可能抛到播放链路的运行时路径（关闭态直接 return，
  开启态只做纯函数计算）。阶段 2/3 再按隔离方案 §八 补「异常即拆图 + 恢复直通 + 关闭本次会话」。
- **隐私**：探测输入只含 origin 分类与布尔能力位，不含完整音源 URL 与凭据。

---

## 六、阶段 1 验收清单

自动化（本轮已跑）：`npm test`、`tsc --noEmit`、`eslint ./src`、`verify:conventions`、
`verify:desktop`（7/7）、`verify:isolation`（13/13）、`verify:stage0`（五项 + 四项零触碰，
关闭态 `audioContextCount` 与基线一致）。

人工（**需有音源的真机，本轮未覆盖，不得据此宣称功能可用**）：

- [ ] 三类音源（本地 mp3 / 插件跨域直链 / 网络歌单）各播一遍，关闭态都不能播不出来
      （本地 mp3 已由 `docs/stage0-baseline-with-source.json` 覆盖；跨域 / 网络两类仍需人工）
- [x] 用有音源的真机复跑 `verify:stage0 -- --out docs/stage0-baseline-with-source.json`：
      `sourceOrigin=file:`、`observedRealPlayback=true`（真实播放 2 曲目 / 154.07s），
      五项 + 四项复核全过；G3 识别能力**已补齐**（本地 `file:` + 跨域 https 两类 origin
      均正确识别、`crossOrigin=null` 证 F6；跨域为 tmp 夹具注入的测试样本，产物不入库）。
      G4 可视化使用强度与「跨域占比」仍未覆盖。
- [ ] 可视化窗口开 / 关两种状态下切歌、拖动音量、锁屏媒体键，与加骨架前无差异
- [ ] 特性开关关闭后，逐项复跑上述用例确认零差异
- [x] **crossfade 启用态真机验收（2026-12-06 深夜）**：6 项全过 ——
      第二元素出现 / 主元素淡出 / 第二元素淡入 / 交叉后清理 / 从接续位置续播 /
      关闭态零副作用。量化证据见设计文档 §八。
      过程中查出并修复两个致命 bug（预取死锁、接续位置恒 0），详见设计文档 §八.2。

---

## 七、本阶段明确不做（防止误读）

**阶段 1（骨架）当时明确不做的** —— 其中「建第二个 `<audio>`」「改切歌调度」
已在阶段 2 按 D3 授权兑现：

- ~~不建第二个 `<audio>` 元素~~ → **阶段 2 已做**（仅本地 `file:` 双歌交叉）；
- ~~不改 `audio-controller.ts` / `track-player/index.ts` 的切歌调度~~ → **阶段 2 已做**
  （D3 授权范围内，用户追加授权交叉期临时写主元素 `volume` 并精确恢复）；
- 不创建 `AudioContext`、不接 `BiquadFilter`（**至今未做**，阶段 3 均衡器再说）；
- 不改可视化采集链路（`captureStream` / `AnalyserNode`）；
- 不给设置页加开关 UI、不加 i18n key —— 灰度期靠手工改配置；
- 不把阶段 0 探针改造成「主动接管探测器」，它保持只读。

**下一轮（阶段 3 均衡器）前置**：① G4 可视化使用强度观测补齐；
② 阶段 2 的启用态听感主观评价（人工耳朵确认无爆音/无音量台阶）；
③ 跨域占比与切歌时序基线（`mediaResourceTimeline`）。在此之前，均衡器继续搁置（D5）。
