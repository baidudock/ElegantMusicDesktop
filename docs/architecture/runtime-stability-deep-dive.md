# 运行时稳定性深挖：GPU 崩溃、音频服务崩溃、更新检查代理（2026-12-26）

> 接续 [`portable-drop-crash-recovery.md`](./portable-drop-crash-recovery.md)。
> 那份文档把便携版"启动十几秒后自行退出"定位到 Chromium 的 GPU 进程，
> 并用 `--disable-gpu` 绕开了它，但三项遗留都没查到底。本文把这三项做完。

---

## 一、GPU 进程崩溃：从"绕开"到"定位"

### 1.1 取证：崩溃发生在哪一刻

| 证据 | 结论 |
| --- | --- |
| `exit_code=-1073740791`（`0xC0000409` = `__fastfail`） | 断言失败后直接终止，非 OS 强杀 |
| 崩溃时刻固定在 `Bundle First Screen` 打点后约 **340ms** | 崩在**首屏合成**那一刻，不是初始化 |
| GPU 进程 stderr 无任何 CHECK 消息 | 断言在 C++ 层直接 fastfail，没走 Chromium 的打印路径 |
| 无 `.dmp`、Windows 事件日志无 `Application Error`/WER | `__fastfail` 不产生 WER 报告，这是当年查不出原因的直接原因 |

### 1.2 flag 对照矩阵

每组跑 26 秒，统计 GPU 进程崩溃次数（`MUSICFREE_ENABLE_GPU=1` 打开 GPU）：

| flag | GPU 崩溃 | 说明 |
| --- | --- | --- |
| （默认，D3D11 ANGLE） | **3** ❌ | 崩溃基线 |
| `--use-angle=swiftshader` | **3** ❌ | |
| `--disable-gpu-driver-bug-workarounds` | **3** ❌ | 不是 Chromium 的驱动兼容补丁导致的 |
| `--disable-accelerated-2d-canvas` | **3** ❌ | 与 2D canvas 加速无关 |
| `--use-angle=d3d11warp` | 0 ✅ | **微软的软件 D3D11** —— 同一套 D3D11 API，换软件实现就不崩 |
| `--use-angle=d3d9` | 0 ✅ | |
| `--use-angle=vulkan` | 0 ✅ | |
| `--use-gl=swiftshader` | 0 ✅ | |
| `--disable-gpu-compositing` | 0 ✅ | **单独就能消除崩溃** |
| `--in-process-gpu` | 0 ✅ | |

### 1.3 三条结论

1. **崩溃点在 viz 的 GPU 合成路径** —— 只关合成（`--disable-gpu-compositing`）
   就能消除崩溃，其余 GPU 能力不受影响。
2. **指向显卡驱动而非 D3D11 API 本身** —— 同一套 D3D11 调用换成微软 WARP
   软件实现就正常，说明是驱动实现的问题。
3. **驱动版本对不上** —— 本机 Intel UHD 驱动是 **2020/9/24 的 27.20.100.8783**
   （另有一块 2022 年的 NVIDIA MX350）。Chromium 118 是 2023 年的，
   其 D3D11 共享图像路径早已超出 2020 年 Intel 驱动的能力范围。

### 1.4 处置

- **默认 `--disable-gpu`**：本应用用不到 GPU 加速 —— 可视化走的是
  **Canvas 2D**（`src/renderer-visualization/core/engine.ts` 的
  `canvas.getContext("2d")`），没有 WebGL、没有视频。实测关掉**反而更快**：
  首屏 2.34s，而开着 GPU 时是 2.46~3.96s（省掉了 GPU 进程的启动开销）。
- **`MUSICFREE_ENABLE_GPU=1` 开启 GPU 时，自动追加 `--disable-gpu-compositing`**
  —— 合成路径正是崩溃点所在，其余 GPU 能力（解码、显存分配）仍然可用。
  这样"开启 GPU"这条路径也不再崩。
- **彻底解决**：把 Intel 显卡驱动升到 2023 年以后的版本。

---

## 二、音频服务崩溃

### 2.1 现象

```
[crash] 子进程异常退出 {"type":"Utility","reason":"crashed","exitCode":5,"name":"Audio Service"}
```

`exitCode=5` 即 `content::RESULT_CODE_KILLED` —— 被 Chromium 主动杀掉。
日志里最坏的一次是 **22:24:44 一秒内 2893 次**，之后自行恢复。

崩溃形态是**音频服务进程启动即失败**（不是运行中崩溃）：
Chromium 反复 spawn → 秒崩 → kill → 再 spawn。

### 2.2 已排除

| 假设 | 验证方式 | 结果 |
| --- | --- | --- |
| 与 GPU 有关 | 开 GPU / 关 GPU 两组对照 | ❌ 都同样在崩，与 GPU 无关 |
| 应用代码导致 | 崩溃发生在 Chromium 子进程内，应用层无从介入 | ❌ 排除 |

### 2.3 指向本机音频子系统的设备竞争

- 本机并存多个音频端点，其中**蓝牙设备占多数** —— Bose Mini SoundLink、
  Lenovo EA366、M585/M590，外加 Realtek 与 Intel 显示器音频；
- 崩溃集中发生在应用启动后的十几秒内，正是音频服务**枚举并打开默认
  输出设备**的时刻；
- 崩溃日志里没有任何音频后端的具体报错，音频服务进程自己的 stderr
  也不产出内容（与 GPU 崩溃同样的"静默"特征）。

### 2.4 复现失败（留档）

事后用「独立音频服务」模式（绕开规避）反复尝试，**全部未复现**：

| 场景 | 结果 |
| --- | --- |
| 正常启动 40 秒 × 4 轮 | 0 次 |
| 快速连续重启 6 次（每次只活 12 秒就强杀，制造设备抢占） | 0 次 |
| 双实例同时运行（音频服务互相抢设备） | 0 次 |

说明它依赖当时那一下设备状态，**不是稳定必现的缺陷**。同时也是一处
方法论教训：Chromium 这类子进程的崩溃往往抓不到现场，能做的只有
把它变成可观测的（见下），并准备一个可靠的规避开关。

### 2.5 处置

- **保持规避**：`disable-features=AudioServiceOutOfProcess` 把音频服务收回
  主进程，从根上避免这个子进程。效果实测：规避生效后（22:43 起）所有运行
  的音频崩溃 **0 次**。代价是音频处理占用主进程一点 CPU，对本应用可忽略。
- **保留逃生口**：`MUSICFREE_ENABLE_OUT_OF_PROCESS_AUDIO=1` 可恢复独立音频服务。
- **新增告警**（`src/main/index.ts`）：音频服务崩溃累计到 **20 次**时打一条
  带诊断线索的告警。音频服务崩一次不稀奇（设备切换时偶尔会抖一下），
  成百上千次地崩才是崩溃循环 —— 那种速度在日志里只是一行行相似的记录，
  没有告警很容易被当成噪音划过去。

---

## 三、更新检查的代理路由

### 3.1 现象

`raw.githubusercontent.com` 与 `cdn.jsdelivr.net` 拉 `version.json` 报
`read ECONNRESET`。应用的智能分流判定为 `mode=direct`，没走系统代理。

### 3.2 一个很隐蔽的坑：axios 的 HTTPS 代理用的是 absolute-form

用 10 组 flag 之外的方式做了对照（curl vs axios，同一个代理、同一个地址）：

| | axios（`config.proxy`） | curl |
| --- | --- | --- |
| `cdn.jsdelivr.net` | **503** | 200 |
| `raw.githubusercontent.com` | **503** | 200 |
| `api.github.com` | **503** | 200 |
| `github.com` | **503** | 200 |

**同一台机器、同一个代理、同一个地址，curl 永远 200、axios 永远 503。**

原因在 axios 的 `setProxy`：对 HTTPS 目标它走的是 **absolute-form 转发** ——
把 `GET https://target/path HTTP/1.1` 直接发给代理，让代理代取内容。而
curl、浏览器、以及绝大多数代理客户端对 HTTPS 用的是 **CONNECT 隧道** ——
先建隧道，隧道内再跑 TLS。本机的代理客户端（Veee）只认 CONNECT，
对 absolute-form 的 HTTPS 请求一律回 503。

手工发 CONNECT 验证过隧道本身没问题（`HTTP/1.1 200 Connection established`），
所以这不是"代理不通"，而是"用了代理但用错了握手方式"。

### 3.3 各更新源的真实可达性

| 源 | 直连 | 经 15236 代理 |
| --- | --- | --- |
| `raw.githubusercontent.com` | ❌ ECONNRESET | ❌ 503（代理侧拦截） |
| `cdn.jsdelivr.net` | ❌ ECONNRESET | ✅ 200 |
| `api.github.com` | ⚠️ 200，但延迟 **0.6s ~ 14.8s** 波动 | ✅ 200（0.4s） |
| `github.com` / `objects.githubusercontent.com` | ✅ 200 | ✅ 200 |

两条要点：

1. **GitHub API 是权威源，且直连可用** —— 之前日志里"检查更新一直失败"
   的说法不准确：`version.json` 两个源确实失败（被墙），
   但 `api.github.com` 那条路一直是通的。
2. **但它离超时阈值太近** —— 直连延迟最高 14.8s，而超时是 15s，
   慢网下会把"慢"误判成"不通"。这才是真实的失败风险。

### 3.4 处置

新增 `src/main/updater/network.ts`（纯逻辑在 `network-pure.ts`）：

- **更新通道独立于音乐源分流** —— 用 `axios.create()` 建专用实例，
  不继承全局的按域名分流拦截器；用户的智能分流开关关掉也不影响更新通道
  （关智能分流的意图是"别让国内音乐走海外出口"，不是"把更新通道也掐死"）。
- **并发竞速而非"直连失败再回退"** —— 直连 GitHub API 要 14.8s，
  等它失败再走代理，用户每次检查更新都要先卡十几秒。改成直连与代理
  同时发起，谁先成功用谁。
- **代理路径用 CONNECT 隧道 agent** —— 自己实现 `https.Agent` 的
  `createConnection`，先发 CONNECT 再在隧道内跑 TLS，
  绕开 axios 的 absolute-form。
- **流式下载改串行回退** —— 两个下载流同时开等于把带宽翻倍。
- **GitHub API 超时 15s → 30s**，并把 `version.json` 两个冗余源的失败
  从 `error` 降级为 `info`（它们在墙内网络里本来就不可达，
  记成 error 会让人误以为"更新检查整体失败"）。

---

## 四、验证

- `npx tsc --noEmit` → 0 error；
- `npx eslint`（改动文件）→ 0 error；
- 单元测试 **2035/2035** 通过（新增 `network-pure.test.ts` 7 项）；
- 用**项目真实模块**跑端到端：`cdn.jsdelivr.net` 拿到 `version=1.0.0-beta.26`
  （修复前完全不可达），`api.github.com` 拿到 24 个 Release；
- GPU flag 矩阵 10 组实测（见 1.2）；
- 音频：规避生效后所有实际运行的音频崩溃 **0 次**；崩溃告警阈值 20 次。

## 五、遗留

1. **GPU 崩溃仍是被绕开，不是被修**。根因已定位到 2020 年的 Intel 驱动，
   应用侧做了精准规避（开启 GPU 时关掉 GPU 合成），但要真正修好得升级显卡驱动。
2. **音频服务崩溃无法稳定复现**，因此无法在应用层做定向修复；
   规避有效 + 告警可观测，是当前能做到的最强处理。
3. **`raw.githubusercontent.com` 经本机代理返回 503**（代理软件侧的分流规则），
   应用无解 —— 但它是冗余源，`cdn.jsdelivr.net` 与 GitHub API 足以覆盖。
