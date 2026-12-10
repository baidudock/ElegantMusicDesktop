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
| **G3** | 音源分布已知 | ✅ **识别能力已补齐；真实占比已观测（置信度中）** | 两类 origin 均已实测正确识别：本地 `file:`（`docs/stage0-baseline-with-source.json`，`observedRealPlayback=true`）+ 跨域 `https://dl.espressif.com`（tmp 夹具注入，`crossOrigin=null` 证 F6）。**2026-12-07 补真实分布观测**（`docs/stage0-baseline-g4-and-origin.json`）：真实便携版逐行播放 22 首 → `file:` 10 首（下载缓存）+ `http://127.0.0.1:<port>` 12 首（本地转发服务，**同源**）+ **跨域 CDN 0 首**。用户真实播放统计 36 首全部来自 5 个在线平台。诚实边界：样本 22 首 / 统计周期 1 天，「未下载且无请求头」的真跨域组合未被采到 → 维持收敛：**只做 crossfade 方案 B，跳过均衡器**（D5 不变） |
| **G4** | 可视化使用强度已知 | ✅ **采集能力已具备（需累积期数据）** | 三态实测查明：`alive` AudioContext **恒为 1** —— `startVisualizationService()` 在主窗口 bootstrap 中**无条件启动**、元素 `playing` 即 attach，分析链路在「可视化关闭」时已存在，故 `audioContextCount` **不能**区分开/关。**2026-12-07 已加埋点**（`src/renderer/core/visualization-usage/`）：主进程按窗口生命周期下发 `VisualizationWindowOpened/Closed` command，主窗口只记「开了多久」→ IndexedDB `visualizationUsage`；真机验证开 8 秒 → 落库 `sessions=1 / durationMs=8069`，5 项判定全过。**采样器就位，但结论要等累积期数据**（当前累计 < 1 分钟 → 强度档位 `never`）。**均衡器暂不放开**，待积累到可判档再复评 D1/D5 |
| **G5** | 决策点已拍板 | ✅ 满足 | 本文件 §一，D1–D5 全部定稿（方案原文写 D1–D4，本轮把 D5 一并定掉） |

**Go 判定：可以进入阶段 1，但范围是「默认关闭骨架 + crossfade 路线优先，均衡器搁置」。**
G3/G4 已由有音源真机基线**部分补齐**，2026-12-07 又补了 G3 真实分布与切歌时序观测，
并为 G4 **加上了埋点**（`src/renderer/core/visualization-usage/`）——
采样器就位，强度结论待累积期数据；收敛结论 D5 维持不变。
切歌时序已补（元素级事件，本地 ~54ms / 同源转发 247–1091ms，
见 `docs/stage0-baseline-g4-and-origin.json`）。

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
      （本地 mp3 已由 `docs/stage0-baseline-with-source.json` 覆盖，
      且**关闭态本地 `file:` 可播已固化为一键复跑**：`npm run verify:crossfade` 的关闭态轮次；
      **在线源已由 2026-12-07 观测覆盖**：`file:` 与 `http://127.0.0.1:<port>` 两类均实测可播；
      真跨域 CDN 直链仍未采到 —— 22 首样本中为 0，仍待真实音源）
- [x] 用有音源的真机复跑 `verify:stage0 -- --out docs/stage0-baseline-with-source.json`：
      `sourceOrigin=file:`、`observedRealPlayback=true`（真实播放 2 曲目 / 154.07s），
      五项 + 四项复核全过；G3 识别能力**已补齐**（本地 `file:` + 跨域 https 两类 origin
      均正确识别、`crossOrigin=null` 证 F6；跨域为 tmp 夹具注入的测试样本，产物不入库）。
- [x] **G3 真实分布 + 切歌时序观测（2026-12-07）**：
      真实便携版 22 首采样 → `file:` 10 / 同源转发 12 / 跨域 CDN 0；
      元素级切歌时序：本地 ~54ms、同源转发 247–1091ms；
      用户真实播放统计：36 首 / 24 次 / 5093s，全部来自 5 个在线平台。
      产物 `docs/stage0-baseline-g4-and-origin.json`。
- [x] **G4 三态观测（2026-12-07）**：关 / 改配置 / 真开窗口三态实测 ——
      **`alive` AudioContext 恒为 1**（分析链路无条件建立），
      `audioContextCount` 不能区分可视化开/关；「使用强度」需长期埋点。
      另发现：**手改配置文件无法开启可视化**（主进程会回写 false），必须走 UI 触发建窗口。
- [x] **G4 埋点落地（2026-12-07）**：新增 `src/renderer/core/visualization-usage/`
      （pure 聚合 + runtime 编排 + 装配，48 项新单测）。
      主进程按窗口生命周期下发 `VisualizationWindowOpened/Closed` command，
      主窗口只记「开了多久」→ IndexedDB `visualizationUsage`（会话数 / 累计时长 / 自然日分桶）。
      真机验证：开 8 秒 → 落库 `sessions=1 / durationMs=8069`，5 项判定全过。
      **只记时间，不记窗口位置 / 尺寸 / 效果名 / 频谱 / 歌名**。
- [x] 可视化窗口开 / 关两种状态下切歌、拖动音量、锁屏媒体键，与加骨架前无差异
      —— **2026-12-07 补做，21/21 通过且两次独立复现一致**：
      `tmp/verify-visualization-two-state.js` 两轮重启对照（A 可视化关 / B 可视化开）。
      **拖动音量**：四档 0.2 / 0.5 / 0.9 / 0.35 两态 `audio.volume` 精确跟随设定值、
      `localStorage.volume` 偏好正确回写、两态逐点零差异（未被骨架二次改写）；
      **锁屏媒体键**：reload 前注入 `MediaSession.setActionHandler` hook 捕获
      play / pause / nexttrack 并直接调用模拟锁屏按键，两态 pause→暂停 / play→恢复
      行为一致；**C1 互斥**：A 态切歌出现第二元素（对照组），B 态 30 秒采样
      全程 `audioWithSrc=1`，且采样期间 277+ 个采样点音频持续在播放
      （排除「没播所以没交叉」的假阴性）。开态用
      `appWindow.setVisualizationWindow(true)` 真实建窗口，
      CDP 多出可视化 page target + `visualization.enabled=true` 双重确认。
- [x] **crossfade 客观验收（2026-12-07 补做）**：`tmp/verify-crossfade-objective.js`
      **11/11 通过**，且连续两次独立复现结果一致。
      覆盖：关闭态切歌全程无第二元素（零副作用）/ 启用态第二元素确实出现（交叉真发生）/
      **两路音量恒和精确 1.000（全程最大偏差 0.0000，不违反 F1 的 `userVolume × localGain`）**/
      两路单调交错（主元素 1 → 0.033、次元素 0 → 0.967）/ 交叉后第二元素被摘除 /
      主元素音量精确恢复到 1 / **从接续位置继续（4.357s、4.634s，均非 0，下一首未从头重播）**。
      两首测试音频**内容不同**（王更生《水调歌头》mp3 + 陈以鸿吟诵 wav），
      否则无法判断「重复起播」—— 原有两份 mp3 的 SHA256 完全相同，是夹具的缺陷。
- [ ] **crossfade 人耳听感（主观结论仍未覆盖）**：衔接处有无爆音/断层、音量有无台阶感、
      下一首开头有无被播两遍。**2026-12-07 起改用「录音取证」**：把系统实际送出的声音
      录成 WAV（`npm run verify:crossfade-audio`），听感问题变成可复算的波形问题，
      录音可随时回放供人耳 A/B 对照；用户此前选择「环境不便听，改用客观证据结案」，
      故**不宣称主观已通过**。客观判定现状：无爆音 ✓、无从头重播 ✓、
      无音量台阶 ✓（缺陷 1 已修，A 带包络跳变帧 **31 → 0**）、
      **有断层 ✗**（缺陷 2：交接 70–80ms 静音，本轮未修）。
      早期现场脚本：`node tmp/crossfade-live-listen.js`（`--no-cross` 为关闭态对照）。
- [ ] 特性开关关闭后，逐项复跑上述用例确认零差异
      （crossfade 部分的关闭态零副作用已由 2026-12-07 的客观验收覆盖，
      并固化为 `npm run verify:crossfade` 的关闭态轮次，可一键复跑；
      其余四项用例仍需人工逐项复跑）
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
- 不改可视化采集链路（`captureStream` / `AnalyserNode`）——
  **埋点只读窗口生命周期，不碰分析链路**（装配层有机器防线断言这一点）；
- 不给设置页加开关 UI、不加 i18n key —— 灰度期靠手工改配置；
- 不把阶段 0 探针改造成「主动接管探测器」，它保持只读。

**下一轮（阶段 3 均衡器）前置**（2026-12-07 更新）：

| # | 前置项 | 状态 |
| --- | --- | --- |
| ① | G3 跨域占比 | ✅ 已观测（置信度中）：本次采样跨域 CDN 为 0，但样本量不足 |
| ② | 切歌时序基线 | ✅ 已补（元素级事件）：本地 ~54ms / 同源转发 247–1091ms |
| ③ | G4 可视化使用强度 | 🟡 **采样器就位，待累积期数据** —— 埋点已落地并真机验证；<br>强度档位需累计时长跨过阈值（rare 30min / occasional 5h）才有判据 |
| ④ | 阶段 2 启用态人工听感 | ⚠️ 未做（需人工耳朵） |
| ⑤ | 真跨域 CDN 源样本 | ⚠️ 未采到（22 首中为 0） |

> ③ 的性质已从「无法观测」变成「**观测器已就位，等待数据**」——
> 这是本轮的根本进展：阶段 3 的准入卡点不再是方法论问题，
> 而是「等用户用一段时间再复评」的时间问题。
> 埋点本身零成本、零侵入（只读窗口生命周期，不碰音频链路），
> 可以长期挂着，等累计时长跨过阈值后重跑 `summarizeUsage` 即可得到判据。

---

## 八、可复现的真机回归脚本（2026-12-07 固化）

原先的 crossfade / 两态验收脚本散落在 `tmp/`（已 gitignore），换会话或换机器即丢，
且依赖本机绝对路径的音乐素材。现固化为两个 `verify:*` 脚本，**完全自包含**：

| 命令 | 覆盖 | 判据 |
| --- | --- | --- |
| `npm run verify:crossfade` | 阶段 2 crossfade 客观验收 | **15/15**（静默预交接/预加载上线后由 12 项扩充）：F1 音量恒和、单调交错、交叉后音量恢复到交叉前基准（非写死 1，见 B14）、接续位置非 0、关闭态预加载全程静音、主元素音量恒定 |
| `npm run verify:visualization-two-state` | 可视化开 / 关两态回归 + C1 互斥 | **21/21**：音量四档两态零差异、锁屏媒体键两态一致、关态出现第二元素（对照组）/ 开态全程无第二元素 |
| `npm run verify:crossfade-audio` | crossfade **录音取证**（系统实际输出的声音） | **7/8**：无音量台阶（修复后淡出窗口 A 带包络跳变帧 **0**，此前 31）、无爆音、无从头重播；**仅「无断层」不通过** —— 交接 70–80ms 静音是缺陷 2，本轮未修（见设计文档 §8.5）。缺陷 1「包络阶梯化」已修复 |
| `npm run verify:release-chain` | 发布链路真机「检查更新」 | **12/12**：旧版实例发现目标版本（版本 / 变更日志 / 下载地址 / 摘要 / 资产名 / `verifiable` / `installable`）、新版实例不反复提示、入库文件未被污染 |

**前置**：`npm run package && npm run deploy:portable`（`verify:release-chain` 还需
目标版本**已发布到 GitHub Release**，因为它访问真实线上数据）。脚本默认从
`release/portable/MusicFree.exe` 硬链接镜像出隔离实例（`tmp/verify-*/app`），
并自生成两首 14s / 440Hz + 660Hz 的 PCM WAV 作为测试音源
（内容不同、时长 > `CROSSFADE_MIN_DURATION=8`，不需要任何外部素材），
绝不改动入库产物与真实用户数据。

**常用参数**：

```
npm run verify:crossfade -- --out tmp/verify-crossfade-results.json
npm run verify:crossfade -- --app tmp/acceptance-app/MusicFree.exe --audio-dir tmp/acceptance-audio
```

`MUSICFREE_APP_PATH` 可改源应用路径，`MUSICFREE_DEBUG_PORT` 改调试端口（默认 9230）。
`--app` 指向一个已存在的隔离实例时跳过自动镜像；`--audio-dir` 用自备的两首音频。

**注意**：

- 两个脚本共用端口 9230，**不要并行**；跑完会自动把
  `audioDsp.enabled` / `visualization.enabled` 复位为 `false`。
- 绝不要把 `--app` 指向真实便携版 `release/portable/MusicFree.exe` ——
  脚本会改它的 `config.json` 与 IDB。
- 共享夹具在 `scripts/lib/acceptance-harness.js`（隔离实例、CDP、页面表达式、报告）。
- `verify:crossfade-audio` 需要 **Windows 立体声混音**（系统回环）已启用、
  `ffmpeg` 与 `python` 在 PATH；它把系统实际送出的声音录成 WAV 再判定，
  录音留在 `tmp/audio-lab/out/` 供人耳回放对照；
  `--no-cross` 为关闭态对照（用于区分「crossfade 引入的问题」与「换源路径的通病」）。
  「无台阶」判据看的是**淡出窗口内 A 带（440Hz）包络的跳变帧数**
  （相邻归一化帧差 > 0.02，阈值 3），不是整体 RMS 包络 ——
  后者会被交接静音后的「声音恢复」污染，曾让修复前后都误报 43–44%。
- `verify:release-chain` 会改隔离实例 `resources/app/package.json` 的版本号来模拟老用户，
  共享夹具会**先断开硬链接再写**（PITFALLS B12），并在结束时恢复 + 断言入库文件未污染；
  启动前会清掉代理环境变量（B11）**且**在隔离实例配置里关掉智能分流（B18），
  否则三个更新源全失败会被误判成「已最新」。
- 交叉采样必须基于「刚从本地音乐页双击播放」的干净队列：若先跑 `nexttrack` 媒体键，
  队列指针被推进，「下一首」可能缺失，交叉被白名单拒绝（PITFALLS B17）。
