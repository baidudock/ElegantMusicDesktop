# 均衡器 / crossfade 隔离方案（只出方案，不实现）

> 日期：2026-12-06（阶段 0 状态更新：同日）
> 约束来源：`AGENTS.md:120`「绝不动播放器音频路径」
> 状态：**均衡器 / crossfade 本体仍不实现、不插音频链路**；
> 阶段 0 只读探针已落地，详见 `2026-12-06-stage0-readonly-probe-design.md`；
> 阶段 1「默认关闭骨架」已落地（零行为改动），D1–D5 定稿见
> `src/renderer/core/audio-dsp/README.md`；阶段 1 方案见
> `2026-12-06-eq-crossfade-stage1-plan.md`

## 一、结论先行

**均衡器与 crossfade 无法在「完全不碰音频链路」的前提下实现——这在物理上矛盾。**

- 播放统计、AB 循环、Last.fm scrobble、睡眠定时能「不碰音频链路」，是因为它们只
  **读播放事件 / 调播放器公开命令**（`on/off`、`seekTo`、`pause`）。
- 均衡器必须**插入音频信号处理节点**（`BiquadFilter`），crossfade 必须**同时输出两路音频**，
  两者都要介入「声音怎么从 `<audio>` 到扬声器」这条路径本身。

所以「隔离方案」的正确含义不是「如何绕开约束」，而是：

> 把**必须碰**的那部分圈进一个**独立、默认关闭、能力探测、可降级、可回滚、
> 关闭时与现状逐字一致**的边界；并把与可视化的冲突仲裁、跨域音源降级规则先写死，
> 再分阶段小步验证。

**本轮不实现**，因为一旦动音频链路，回归面覆盖「所有音源 × 可视化开/关 × 多窗口 × 锁屏媒体键」，
不适合与两个旁路功能同批交付。

## 二、现状事实（全部带出处）

| # | 事实 | 出处 |
| --- | --- | --- |
| F1 | `<audio>.volume = userVolume × localGain`（全局音量 × 本地增益） | `audio-controller.ts:88, 520-546` |
| F2 | `<audio>` 元素对调用方**只读**：不得改 `src / crossOrigin / volume` | `audio-controller.ts:102, 194` |
| F3 | 桌面可视化采集走 `audio.captureStream()` | `AGENTS.md:120`、`visualization/analyzer.ts:29` |
| F4 | iOS Safari 不支持 `captureStream()`，回退策略 B 才用 `createMediaElementSource()` **接管元素音频** | `visualization/analysis/media-origin.ts:5, 15` |
| F5 | `seekTo` 只做 `pendingSeek` → `audio.currentTime`，不建节点 | `audio-controller.ts:353-356` |
| F6 | 不给 `<audio>` 加 `crossOrigin`；跨域音源宁可降级也不能播不出来 | `AGENTS.md:120-121` |
| F7 | karaoke / 音频识别各自用**独立** `AudioContext + silentGain`，与播放链路无关 | `karaoke/mixer.ts:217`、`karaoke/recorder.ts:163-187`、`audio-recognition/index.ts:222-235` |
| F8 | 主窗口 `webSecurity: false`，renderer 可用外部网络 | `window-manager/index.ts` |

**F7 是重要的正面先例**：项目里已经存在「旁路 AudioContext」的成熟做法——它们从不接管播放用的
`<audio>`，而是自己造一路。这正是隔离思路的模板。

## 三、冲突矩阵

| 冲突点 | 为什么冲突 | 后果（若硬上） |
| --- | --- | --- |
| C1 **captureStream vs Web Audio 接管** | 一个 `<audio>` 只能被一个 `AudioContext.createMediaElementSource()` 接管一次；接管后元素输出被重路由到图，`captureStream()` 拿到的是静音 / 空流 | 桌面可视化频谱全灭（F3、F4） |
| C2 **CORS / 跨域音源** | 跨域流媒体经 Web Audio 图会因 CORS 被静音，除非加 `crossOrigin="anonymous"` 且服务端允许 | 违反 F6；插件音源、直链**直接播不出来** |
| C3 **音量模型** | F1 是 audio-controller 私有模型；DSP 若写 `audio.volume` 会与之打架 | 音量跳动、静音、锁屏媒体键不同步 |
| C4 **单一所有权** | F7 的多个 AudioContext 若同时接管同一元素，行为未定义 | 偶发静音，难复现 |
| C5 **切歌 / seek / AB** | DSP 图在 `setTrack` 换 src 时节点需重建；AB 循环的 `seekTo` 会让滤波器状态与进度错位 | 爆音、衔接断层 |
| C6 **多窗口 / 跨端** | 可视化是独立渲染进程；网页版 iOS 只有策略 B | 桌面能用、网页不能用，行为分叉 |

## 四、方案对比

| 方案 | 做法 | 优点 | 缺点 / 风险 | 适用 |
| --- | --- | --- | --- | --- |
| **A. Web Audio 图接管**（`createMediaElementSource` → BiquadFilter 链 → destination） | 主元素接进 AudioContext | 均衡器效果最完整、可做频谱分析 | 触发 C1/C2/C3/C4 全部冲突；要改可视化采集链路（碰 AGENTS.md:120 第一条） | 只适合「同源/本地音源 + 可视化关闭」的受控场景 |
| **B. 独立第二 `<audio>` 元素做 crossfade** | 新建第二个元素预加载下一首，交叉点两元素 volume 线性交错，结束后交回主元素 | **不接管主元素**、不动 F1 主模型（公式复制一份）、不动 captureStream | 要改 `track-player` 切歌调度；衔接时序要精心；第二元素同样**绝不能加 crossOrigin**（F6） | crossfade 首选 |
| **C. 原生层 / 预处理** | native addon 或 ffmpeg 预处理音源 | 绕开浏览器 Web Audio 限制 | 成本极高、跨平台打包复杂、与 Electron 升级耦合、破坏便携版 | 不推荐 |
| **D. 能力探测 + 音源白名单 + 互斥降级** | 独立模块，默认关闭；仅本地/同源音源且可视化未启用时才启用 DSP，其余直通 | **默认关闭时零回归**；风险被圈在白名单内 | 覆盖音源有限；需长期维护探测规则 | **推荐的隔离骨架** |
| **E. 统一改造可视化到 Web Audio AnalyserNode** | 可视化不再用 captureStream，改从 DSP 图末端 analyser 取 | 解除 C1 互斥，均衡器与可视化共存 | 独立大变更，触碰 F3/F4，需全端真机回归 | 阶段 4 才考虑 |

**推荐组合**：以 **D 为骨架**，crossfade 走 **B**，均衡器走 **A 但受 D 的探测约束并互斥可视化**，
阶段 4 再评估 **E**。

## 五、推荐隔离边界（7 条硬规则）

1. **独立目录** `src/renderer/core/audio-dsp/`，不 import、不修改 `audio-controller.ts` 的任何私有字段；
   只允许通过 `trackPlayer` 的公开 API 读状态。
2. **特性开关默认 `false`**（`AppConfig`）：关闭时 `setupAudioDsp()` 立即 return，
   **不订阅事件、不创建 AudioContext、不建第二个元素**——代码路径与现状逐字一致。
3. **能力探测 `canEnableDsp(source)`**：同源 / 本地文件 + 无可视化窗口 + `AudioContext` 可用 +
   主元素未被其他模块接管，四条全真才允许。
4. **接管登记（单一所有权）**：模块内维护一个全局登记，谁先 `createMediaElementSource` 谁持有；
   后来者一律降级直通，杜绝 C4。
5. **跨域音源一律直通**：绝不设置 `crossOrigin`；探测失败静默降级、不弹错、不中断播放（F6）。
6. **音量只复算不改写**：第二元素用复制的 `userVolume × localGain` 公式；
   主元素 `volume` 仍由 audio-controller 独占，DSP 不写它（F1/F2）。
7. **可视化仲裁**：均衡器启用期间禁用 `captureStream` 可视化（互斥），并在 UI 明示；
   若将来走 E 统一 AnalyserNode，必须作为**独立变更**单独排期与回归。

## 六、分阶段路线

| 阶段 | 交付 | 是否改行为 | 验收重点 | 状态 |
| --- | --- | --- | --- | --- |
| **0 只读探针** | 只读诊断桥 + 真机脚本：音源 origin、可视化开关、captureStream 能力、AudioContext 数量、媒体资源时序；顺带坐实「播放统计真能读」 | **否**（只观测） | 拿到真机基线；五项 check + 四项零触碰复核 | **本轮已落地**（`verify:stage0`，见 stage0 设计文档） |
| **1 开关与探测骨架** | `audio-dsp` 模块 + 特性开关 + `canEnableDsp` + 接管登记，默认关闭 | 否 | 关闭态与现状零差异：`verify:desktop` 7/7、`verify:isolation` 13/13、人工全量回归 | **已落地**（默认关闭、无 UI 入口；开启态也只算决策）。D1–D5 定稿见 `audio-dsp/README.md` |
| **2 crossfade 试点（方案 B）** | 独立第二元素 + 复制音量模型；仅本地/同源音源、可视化关闭时可启用 | 是（受限） | 衔接无断层/无爆音、跨域音源自动直通、AB 循环与睡眠定时共存、音量拖动同步 | 未开始 |
| **3 均衡器试点（方案 A + D）** | BiquadFilter 链、可视化互斥、默认关闭 | 是（受限） | 频谱（可视化关闭态除外）、音量模型不漂移、跨域降级、seek 后无爆音 | 未开始 |
| **4 可视化共存（方案 E，可选）** | 采集统一到 Web Audio AnalyserNode，解除互斥 | 是（大） | 桌面 / 网页 / iOS 三端频谱、多窗口、性能 | 未开始 |

**每阶段都必须独立提交、独立真机回归，不与旁路功能同批交付。**

> 阶段 0 的边界澄清：探针**只读观测现状**，不调用 `createMediaElementSource`、
> 不建 `AudioContext`、不读主 `<audio>` 是否被接管。因此它能确认「现状长什么样」，
> **不能**确认「接管后会不会静音」；C1/C2 的真正表现仍需阶段 2/3 的受控试点真机验证。
> 别把基线过度解读成「接管可行性结论」。

## 七、真机验收清单（每阶段通用）

自动化：`npm test`、`tsc`、`eslint ./src`、`verify:conventions`、
`verify:desktop`（7/7）、`verify:isolation`（13/13）、
`verify:stage0`（阶段 0 探针：五项 check + 四项零触碰复核）。

人工（CDP 冒烟不覆盖音频听感，必须真机）：

- [ ] 本地 mp3 / 插件跨域直链 / 网络歌单，三类音源各播一遍，**都不能播不出来**
- [ ] 可视化窗口开 / 关两种状态下切歌、拖动音量、锁屏媒体键
- [ ] 均衡器各频段拉到极值，无削波爆音；恢复直通后音量与之前一致
- [ ] crossfade 衔接处无断层 / 无重复起播；拖进度条、AB 循环、睡眠定时同时启用
- [ ] 桌面歌词 / 迷你模式 / 可视化三个独立窗口不出现静音或崩溃
- [ ] 特性开关关闭后，逐项复跑上述用例，确认与现状无差异
- [ ] CPU / 内存：AudioContext 不泄漏（反复开关 20 次后节点数回落）

## 八、回滚与监控

- **回滚**：开关置 `false` 或删除 `setupAudioDsp()` 调用即可；模块不持有主 `<audio>` 引用，
  卸载后自然回到现状，无需改 `audio-controller.ts`。
- **监控**：dev 记录每次探测结果 / 降级原因 / 节点数；prod 只记降级计数，不记音源 URL。
- **失败安全**：任何异常（`AudioContext` 创建失败、节点连接抛错、CORS）→
  立即拆图 + 恢复直通 + 关闭本模块本次会话，绝不 throw 到播放链路。

## 九、风险表

| 风险 | 等级 | 缓解 |
| --- | --- | --- |
| 跨域音源被 Web Audio 静音 | **高** | 白名单直通（规则 5）、阶段 0 实测 |
| 可视化频谱失效（C1） | **高** | 互斥（规则 7）/ 阶段 4 统一 AnalyserNode |
| 音量模型漂移（C3） | 中 | 只复算不改写（规则 6）、真机比对 |
| 切歌 / seek 爆音（C5） | 中 | 节点在 `MusicChanged` 时重建、淡入淡出包络 |
| 多窗口 / 网页端行为分叉（C6） | 中 | 网页端默认关闭；桌面/网页分别验收 |
| Electron 升级改变 captureStream 语义 | 低-中 | 阶段 0 探针纳入升级检查，`verify:isolation` 扩项 |

## 十、dev / prod 差异

| 项 | dev | prod |
| --- | --- | --- |
| 特性开关 | 可强制开启、可 force 白名单探全部音源 | 默认 `false`，仅本地/同源白名单，灰度放量 |
| 日志 | 记录音源 origin、探测结果、节点数、降级原因 | 只记降级计数，不记音源 URL / 凭据 |
| 失败 | 抛到控制台便于定位 | 静默降级直通，绝不中断播放 |
| 回归 | 每阶段全量真机清单 | 发布前跑一次完整清单 + 关闭态对比 |

---

## 十一、阶段 1 完成后的下一轮建议（2026-12-06 二次更新）

阶段 0 只读探针、阶段 1 默认关闭骨架均已落地；D1–D5 已拍板
（**D3 = 允许改切歌调度**，其余按最稳定：接受可视化互斥 / AppConfig 默认关闭且无 UI /
仅桌面 / 均衡器搁置），完整理由与 D3 红线见 `src/renderer/core/audio-dsp/README.md`。

G1/G2/G5 满足，**G3/G4 仍是有音源真机才能补齐的观测缺口**
（基线 `sourceOrigin: ""`、`mediaResourceTimeline: []`），因此范围已收敛为
「crossfade 方案 B 优先、均衡器搁置」。

**下一轮仍不要直接改音频链路**，按顺序：

1. 用有音源的真机复跑 `npm run verify:stage0 -- --out <新基线>`，补齐
   `sourceOrigin` / 可视化使用强度，据此回答 `eq-crossfade-stage1-plan.md` §三 的 G3 / G4。
2. 阶段 2 若开工，D3 授权的切歌调度改动**必须独立一次提交**，并单独回归
   「AB 循环 / 睡眠定时 / Last.fm / 播放统计」四个旁路功能；改动范围严格限定为
   切歌时序钩子，不碰 `<audio>` 属性、F1 音量模型与可视化采集。
3. 阶段 2（crossfade 方案 B）与阶段 3（均衡器方案 A+D）各自独立真机回归，
   不与旁路功能同批；阶段 4 方案 E 继续作为可选大变更单独排期。

在此之前，均衡器 / crossfade **本体**保持「**不实现、不插音频链路**」，
避免把音频链路回归混进旁路功能批次。
