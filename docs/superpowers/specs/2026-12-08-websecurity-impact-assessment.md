# webSecurity 收紧影响面清单与降级方案

> 2026-12-08。阶段 2 前置调研（`docs/desktop-audit.md` §2.2 /
> `2026-12-05-context-isolation-assessment.md` §8 第 2 阶段）。
> **本轮只做清单与方案，不改产品代码、不发版。**

## 1. 结论摘要

1. `webSecurity: false` 共三处：主窗口、歌词窗口、迷你窗口；可视化窗口已是默认 `true`，
   无需改动。
2. 真正会因收紧而失败的是两类：**显式 `crossOrigin` 的图片请求**
   （CDN 无 `Access-Control-Allow-Origin` 时加载失败）与**带自定义请求头的 `fetch`**
   （触发 CORS 预检）。普通 `<img src>` / `<audio src>` 不受同源策略影响。
3. 显式 `crossOrigin="anonymous"` 全仓仅一处（主窗口底栏封面图），且**无 canvas 取色依赖**
   ——主题色来自 CSS 变量，去掉该属性不影响主题色功能。
4. 插件脚本在 Node 侧 `new Function` 沙箱执行，歌词走插件方法 IPC，二者**均不经渲染进程
   网络栈**，不受 `webSecurity` 影响。主进程 axios 亦不受影响。
5. 音源多数已由本地转发服务改写为 `http://127.0.0.1:52735` 同源地址，请求头编码进 URL，
   这是收紧的有利条件；但**从 `file://` 页面 fetch 该地址仍是跨源请求**，必须确认转发服务的
   CORS 响应头。

**建议顺序**：先做「封面去 `crossOrigin` + 转发服务补 CORS 头」前置改造并真机四类资源回归，
再按「歌词窗口 → 迷你窗口 → 主窗口」逐窗收紧，每窗独立提交与回归。

---

## 2. 逐窗口现状

| 窗口 | 配置位置 | 安全相关配置 | 本窗口涉及的跨域资源 |
| --- | --- | --- | --- |
| 主窗口 | `src/main/window-manager/index.ts:142-158` | `webSecurity:false`、`nodeIntegration:true`、`nodeIntegrationInWorker:true`、`sandbox:false`、`webviewTag:true` | 封面/头像/缩略图/主题预览图、音源 `audio.src`、hls.js、4 处 `fetch`、插件 Webview |
| 歌词窗口 | `src/main/window-manager/index.ts:325-334` | `webSecurity:false`、`nodeIntegration:true`、`sandbox:false` | 歌词文本（插件 IPC）、少量装饰图片；**无 artwork、无 audio** |
| 迷你窗口 | `src/main/window-manager/index.ts:476-486` | `webSecurity:false`、`nodeIntegration:true`、`nodeIntegrationInWorker:true`、`sandbox:false` | 封面图两处（`backgroundImage` + `<img>`），**无 `crossOrigin`** |
| 可视化窗口 | `src/main/window-manager/index.ts:593-606` | `webSecurity` 未写（默认 `true`）、`nodeIntegration:false`、`contextIsolation:true`、`sandbox:false` | 仅 canvas 与 CSS 变量，无网络资源；**已达标，不改** |

歌词窗口资源面最小，是低风险试点；主窗口同时有 `webviewTag:true` 与最多网络形态，
应放最后并单独回归。

---

## 3. 跨域资源清单（按失败机制分类）

### A. 显式 CORS 图片 —— 收紧后可能失败

| 位置 | 代码 | 风险 | 处置 |
| --- | --- | --- | --- |
| `src/renderer/components/MusicBar/widgets/MusicInfo/index.tsx:47-53` | `<img crossOrigin="anonymous" src={musicItem.artwork ?? albumImg}>` | 高：CDN 若无 CORS 头，封面加载失败 | 去掉 `crossOrigin`；`onError` 已有 `setFallbackAlbum` 兜底 |

**为何可以去掉**：全仓搜索 `getImageData` 无匹配，主题色由
`src/renderer/core/visualization/theme-colors.ts` 从 CSS 变量解析，
`src/renderer/document/styles/variables.scss` 定义。封面图从未被 canvas 读取，
`crossOrigin` 没有实际用途。

### B. 普通图片 —— 不受影响

`<img src>` 与 CSS `backgroundImage` 加载跨域资源**不需要 CORS 头**（仅 canvas 读像素才需要）。
清单：

- `src/renderer/components/ArtistItem/index.tsx:23`、`MusicDetail/index.tsx:108,131`
- `src/renderer/components/MusicSheetlikeItem/index.tsx:28`、`MusicSheetlikeView/components/Header/index.tsx:28`
- `src/renderer/components/Modal/templates/{MusicVideoSearch,MusicAlternatives,SmartLyric,SearchLyric}`
- `src/renderer/pages/main-page/views/{theme-view,artist-view,setting-view}` 中的缩略图/头像
- `src/renderer-minimode/pages/index.tsx:93,104` 的 artwork

**结论**：除 A 类那一张外，图片无需改动。

### C. 媒体元素 —— 不受影响（前提是遵守红线 4）

- `audio.src = url`（`src/renderer/core/track-player/controller/audio-controller.ts:556-559`）：
  媒体元素播放跨域资源不需要 CORS 头。
- **红线 4 必须继续遵守**：不给 `<audio>` 加 `crossOrigin`、不用
  `createMediaElementSource` 接管主元素、不改「全局音量 × 本地增益」模型。
  一旦加了 `crossOrigin`，跨域音源会因无 CORS 头而静音，这是 P0 回归。

### D. 带自定义请求头的 `fetch` —— 核心风险（预检失败）

| 位置 | 请求 | URL 来源 | 收紧后风险 |
| --- | --- | --- | --- |
| `controller/prewarm.ts:24` + `audio-controller.ts:476-480` | `GET` + `Range: bytes=0-1` | 多为本地转发地址（`resolveMediaUrl` 结果） | 中：`Range` 非 safelisted 头，会触发 preflight |
| `audio-controller.ts:542-554` | `GET` + 插件 `headers` | 有转发服务时头已编码进 URL、`headers=null`；无转发服务时真带头 | 高：真跨域 + 自定义头，必然 preflight |
| `core/source-fallback/probe.ts:66-77` | `GET` + `Range` + `headers` | 同上 | 高：音源健康探测会全失败，退化成 `uncertain` |
| `core/audio-recognition/index.ts:299-303` | `GET` + `Range: bytes=0-N` | 当前音源 URL | 中：音频识别抓片段失败 |
| `src/web/*`（网页版） | 同源服务端代理 | 同源 | 无（不在桌面版范围） |

**关键事实**：`src/renderer/utils/media-url.ts:66-80` 会把请求头编码进本地转发 URL
（`src/shared/service-manager/renderer.ts:13-27` → `http://127.0.0.1:52735/?url=&method=&headers=`），
使多数音源请求不带自定义头。但 `file://` 页面 fetch `http://127.0.0.1:52735` **仍是跨源**
（origin 为 `null`），仍需服务端回 CORS 头。

**转发服务现状（2026-12-08 实施时订正）**：此前依据 `src/server/pure.ts` 推断
「不主动加 CORS 头」是**误判** —— 那是 Web 版服务端代理。桌面版实际运行的是
独立的 `res/.service/request-forwarder.js`（由 `forge.config.ts:17` 的 `extraResource`
整体打包到 `resources/res/.service/`），它**原本就有** `Access-Control-Allow-Origin: *`
与 `Access-Control-Allow-Methods`，但存在两处缺口：

1. `req.method !== "GET"` 的校验在 CORS 头设置之前，带 `Range` 的 `fetch` 发出的
   `OPTIONS` 预检会被 405 拒绝，正式请求永不发生；
2. 成功响应用 `writeHead(targetRes.statusCode, targetRes.headers)` 直接透传上游头，
   上游 CDN 自带的 ACAO 可能是具体域名（不含 `file://` 的 null origin），
   会覆盖本机设置的 `*`，导致 Chromium 拒绝。

两处已在本轮修复：预检分支提前返回 204 并带完整 CORS 头；成功响应用 spread 合并后
让本机 CORS 头最后覆盖。同步副本 `release/portable/resources/res/.service/request-forwarder.js`。

### E. hls.js —— 需在真机单独验证

`audio-controller.ts:534-541` 对 `.m3u8` 走 `hls.loadSource(url)`。hls.js 内部用 XHR/fetch
加载 manifest 与分片；若 URL 是未改写的跨域 CDN 直链，收紧后会因缺少 CORS 头而失败。
带 headers 的源已走本地转发（同源地址），风险较低。**这是主窗口最后改的重要理由。**

### F. 插件与歌词 —— 不受影响

- 插件脚本在 Node 侧 `new Function` 沙箱执行（`src/server/stubs/electron.ts:236-259`），
  网络请求走 Node 的 http/https，不经 Chromium CORS。
- 插件甚至会通过 `Module._load('electron')` 拿真实 `ipcMain` 挂兜底换源拦截器，
  这条通道也在主进程，收紧无影响。
- 歌词走插件方法（renderer → preload IPC），无渲染进程直连 CDN。
- 注意：审计报告「只加载可信插件」的建议继续有效——`webSecurity` 不是插件沙箱的主要边界。

---

## 4. 降级与兜底方案

### 方案 A（推荐）：去 `crossOrigin` + 转发服务补 CORS 头

1. 删除 `MusicInfo/index.tsx:50` 的 `crossOrigin="anonymous"`（一行，零功能风险）。
2. 在本地转发服务的响应头里补：
   - `Access-Control-Allow-Origin: *`
   - `Access-Control-Allow-Headers: Range, Content-Type`
   - `Access-Control-Allow-Methods: GET, OPTIONS`
   - 处理 `OPTIONS` 预检直接返回 204。
3. **入库副本同步**：`res/.service/request-forwarder.js` 与
   `release/portable/resources/res/.service/request-forwarder.js` 两处需保持一致
   （对应 `PITFALLS.md` A5 的同步规则，`deploy:portable` 从 `out/` 复制，改完必须打包）。

- 优点：改动集中、不碰红线 4、不新增 IPC 面。
- 代价：转发服务是 HTTP 层，需要同步两份产物并真机回归；对**未走转发**的跨域 m3u8 无效。

### 方案 B（备选）：主进程 IPC 代理兜底

为 `fetch` 类请求增加 `ipcRenderer.invoke` → 主进程 `net.request` 通道，转发服务不可用时兜底。

- 优点：彻底绕开 CORS，且能统一处理代理/UA。
- 代价：新增 IPC 通道需走权限白名单（审计报告 P0 已建），扩大主进程攻击面；
  改动量远大于方案 A。**不建议与 `webSecurity` 同轮做。**

### 方案 C（灰度）：按窗口渐进 + 运行时开关

先只改歌词窗口（资源面最小），观察一个版本周期，再改迷你窗口，最后主窗口。
若要保留回退能力，可加一个仅用于放行的内部配置键（须补默认值与三语文案，
遵循 `PITFALLS.md` A10）。

- 优点：出问题影响面可控。
- 代价：改配置键要动 i18n 与默认值，周期拉长；且 `webSecurity` 本身是安全加固，
  长期保留开关等于保留风险面。

---

## 5. 真机验证清单（改动后必须执行）

> 前置：改的是主进程配置与转发服务，**必须重新 `electron-forge package` + `deploy:portable`**，
> 否则验收跑的仍是旧产物（评估文档 §9 明确坑）。验收前清 `ELECTRON_RUN_AS_NODE`
> 与代理环境变量（`PITFALLS.md` B6 / B11 / B18）。

| # | 验证项 | 断言 | 通过标准 |
| --- | --- | --- | --- |
| 1 | 四个窗口均能打开 | CDP `/json/list` 含主/歌词/迷你/可视化 target | 4/4 |
| 2 | 封面加载 | 用无 CORS 头的图片作 `artwork`，`img.complete && naturalWidth>0` | 三窗口均成功 |
| 3 | 音源播放（本地 `file:`） | `playingSamples>20`，`audio.currentTime` 增长 | 通过 |
| 4 | 音源播放（带 headers 的在线源） | 走转发服务后 URL 不含 `headers=` 参数，仍能播 | 通过 |
| 5 | 预热 / 探测 / 音频识别 | CDP 抓 network，`fetch` 无 CORS 错误；探测 verdict 非 `uncertain` | 通过 |
| 6 | hls 源 | `.m3u8` 能起播且分片持续加载 | 通过（或明确降级并记录） |
| 7 | 歌词 / 插件取源 | 歌词正常显示；插件能返回音源 URL | 通过 |
| 8 | crossfade 三套回归 | `verify:crossfade` 12/12、`verify:crossfade-audio`、`verify:visualization-two-state` 21/21 | 无回归 |
| 9 | 发布链验收 | `verify:release-chain` 12/12 | 无回归 |

静态检查沿用标准流程：`npx tsc --noEmit`、`npm test`、`npm run verify:conventions`、
`npx eslint ./src --no-fix`。

---

## 6. 未决项与边界

1. **在线音源真机样本缺失**——#4/#5/#6/#7 需真实在线音源与第三方插件，本机无可用样本；
   本地 `file:` 与转发服务的 CORS 头已验证，未走转发的跨域 m3u8 直链仍需在联网环境复核。
2. **关闭态普通切歌空档 120ms** 与录音层音量台阶（§8.6）均与此项无关，不在此轮处理。
3. `nodeIntegrationInWorker:true`、`sandbox:false` 属路线第 3/4 阶段，不与 `webSecurity`
   同轮改动；`sandbox:true` 被 `@vercel/webpack-asset-relocator-loader` 注入 `__dirname`
   阻塞，代价大。

---

## 7. 同日实施记录（用户选「① 落地 webSecurity 收紧」）

**改动（4 处）**：

1. `src/renderer/components/MusicBar/widgets/MusicInfo/index.tsx`：删除封面 `<img>` 的
   `crossOrigin="anonymous"`（`onError` 兜底保留）。
2. `src/main/window-manager/index.ts`：主窗口（原 :150）、歌词窗口（:332）、迷你窗口（:484）
   三处 `webSecurity: false → true`，保留显式声明。
3. `res/.service/request-forwarder.js`：CORS 头在 server 入口统一 `setHeader`（覆盖所有
   4xx/5xx 响应）；`OPTIONS` 预检提前返回 204；成功响应用 spread 合并让本机 CORS 头
   最后覆盖上游 CDN 的具体域名 ACAO。
4. `release/portable/resources/res/.service/request-forwarder.js`：同步副本（两份已 diff 一致）。

**静态验证**：tsc 0 错、单测 1211（1204 pass / 0 fail / 7 cancelled）、
`verify:conventions` 通过、eslint 0 error（247 条历史 warning，与本次改动无关）。

**真机回归（全部通过）**：

| 验收 | 结果 |
| --- | --- |
| `verify:desktop` | 7/7 |
| `verify:isolation` | 13/13 |
| `verify:crossfade` | 12/12（含 local 音源播放） |
| `verify:visualization-two-state` | 21/21（含 C1 互斥、媒体键、音量零差异） |
| `verify:release-chain` | 12/12（含检查更新、SHA256 闸门） |

**定向 CORS 验证（`tmp/verify-cors-*.cjs`，2 套）**：

- `OPTIONS` 预检：204 + `ACAO:*` + `ACALH:Range, Content-Type, Authorization, User-Agent, Referer` ✓
- 错误响应（400）带完整 CORS 头 ✓
- 上游返回 `ACAO:https://evil.example` 时被本机 `*` 覆盖、body 不变 ✓

**第 5 节清单的覆盖说明**：#1/#3/#8/#9 由上述套件覆盖；#2（无 CORS 头图片）与
#4/#5/#6/#7（在线音源/hls/歌词/插件）依赖真实音源与第三方插件，本机无可用样本，
本轮未做真机验证——但 #4/#5 的请求形态已由定向 CORS 验证覆盖（转发服务返回的头正确），
风险主要在「未走转发的跨域 m3u8 直链」，已列入未决项。
4. 红线 4 全程有效：不为 `<audio>` 加 `crossOrigin`，不改动音量模型与音频路径。
