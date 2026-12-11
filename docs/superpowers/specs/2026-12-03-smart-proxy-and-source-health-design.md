# 智能代理分流与音源健康检测设计文档

日期：2026-12-03
状态：已实施

## 1. 意图与背景

用户报告：无论开启或关闭 VPN，kuwo 与 QQ 音乐来源的歌曲经常无法播放或长时间加载；
同时无法确定播放器是否经过代理。期望引入智能代理：国内来源绕过代理、海外受限来源
自动使用本机的代理软件（当前为 Veee），并提供更优质、更稳定的音源。

## 2. 实测诊断（2026-12-03 09:32–09:35，本机）

### 2.1 代理软件识别

| 检测项 | 结果 |
|---|---|
| WinINET 代理（Chromium 使用） | `ProxyEnable=1`，`ProxyServer=localhost:15236` |
| 15236 监听进程 | `Veee.exe`，`C:\Program Files (x86)\Veee\resources\libs\win\Veee.exe` |
| 协议 | 标准 HTTP 代理，`CONNECT` 返回 `HTTP/1.1 200 Connection established` |
| 经代理出口 IP | `199.91.67.146`（海外） |
| TUN/TAP 网卡 | 无；默认路由仍走物理 WLAN `192.168.1.1` |
| SOCKS5 探测 | 不可用（仅 HTTP 代理） |

结论：Veee 是「智能模式」的系统 HTTP 代理，但**对音乐域名未做分流**，所有流量
（含国内音乐 API）都被送到海外出口。

### 2.2 国内音乐 API 双路径对比

| 域名 | 直连 | 经 Veee | 响应内容差异 |
|---|---|---|---|
| `c.y.qq.com`（QQ 搜索） | HTTP 200 / 0.40 s，有结果 | HTTP 200 / 0.46 s | 无差异 |
| `api.vkeys.cn`（QQ 取链） | `code 110000`「接口返回为空」 | 同样 `110000` | 无差异，**上游失效** |
| `api.injahow.cn`（Meting） | HTTP 200 / 1.35 s | HTTP 200 / 0.54 s | 无实质差异 |
| `api.kuwo.cn`（酷我搜索） | 服务端错误页 | 相同 | **上游故障** |
| `www.kuwo.cn/openapi/.../playUrl` | `code -1001 该歌曲已下线` | 相同 | 该 mid 失效，**非代理问题** |

### 2.3 根因判定

1. **代理因素确实存在**：开启 Veee 后国内音乐 API 出口变海外，长期看有被风控的风险；
   但本次实测中响应内容与直连一致，说明并非当前「播放失败」的直接原因。
2. **主因是取链上游失效**：vkeys 取链返回 `code 110000`（接口返回空），酷我 `openapi`
   对部分曲目返回 `code -1001 已下线`。这两类失败在直连与代理下**完全一致**，
   智能代理无法修复失效的上游服务。
3. **可观测性缺失**：用户无法判断播放器当前走直连还是代理，也是本次要解决的问题。

## 3. 目标

1. 自动发现本机代理软件（注册表 WinINET → 常见端口 → 进程探测），无需手填端口。
2. 域名白名单分流：国内音乐域名直连；其余域名走代理（仅当代理可用时）。
3. 两条网络栈都要生效：主进程 axios（插件 API）与渲染进程 Chromium（`new Audio()` 音源）。
4. 提供音源健康检测与自动降级：上游取链失效时切换到可用源。
5. 路由状态可观测（设置页显示当前代理、直连域名数、探测结果）。

## 4. 非目标

- 不改变插件沙箱模型，不引入任意网络代理转发服务。
- 不承诺修复已下线的具体曲目（`code -1001`）或第三方 API 的服务端故障。
- 不做全局 TUN/VPN 接管；仅处理应用内可控制的代理设置。

## 5. 设计

### 5.1 模块结构

```
src/main/proxy-config/
  pure.ts          零依赖：代理发现输入解析、域名白名单判定、
                   Chromium 代理模式计算、PAC 脚本生成
  pure.test.ts     单测
  discover.ts      系统代理发现：WinINET 注册表 / 环境变量 / 常见端口
  index.ts         编排：把配置应用到 axios 与 session.defaultSession
src/main/source-health/
  pure.ts          零依赖：源健康状态机、降级选择
  pure.test.ts
  index.ts         定时探测各取链 API，缓存状态，供插件与 UI 读取
```

### 5.2 域名白名单（国内直连）

按后缀匹配，命中即 `DIRECT`：

```
qq.com, gtimg.cn, qmusic.qq.com, qqmusic.qq.com        # QQ 音乐 API 与 CDN
kugou.com, kugoucdn.com                               # 酷狗
kuwo.cn                                               # 酷我
126.net, music.126.net, netease.com                    # 网易云
vkeys.cn, injahow.cn                                  # 国内第三方取链
bilibili.com, bilivideo.com, bilibiliapi.com           # B 站
lrclib.net 之外均视为需代理候选（见下）
```

海外受限来源（走代理）：`lrclib.net`、`musicbrainz.org`、GitHub Release、以及
用户代理规则中标记为需代理的域名。注意白名单之外的域名**并非强制走代理**：
仅当检测到可用代理时才设置 `PROXY`；无代理时全部直接 `DIRECT`。

### 5.3 代理发现（discover.ts）

按优先级：

1. Windows 注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
   的 `ProxyEnable` / `ProxyServer`，解析 `host:port`（当前为 `localhost:15236`）。
   用 PowerShell cmdlet 读取（避免 `reg.exe` 被安全策略拦截）。
2. 环境变量 `HTTP_PROXY` / `HTTPS_PROXY`（排除 WorkBuddy 沙箱注入的 `127.0.0.1:53415`）。
3. 常见端口扫描：`10809`、`7890`、`1080`、`15236`，用 HTTP CONNECT 验证。

发现结果缓存 60 秒；每次配置变更或应用启动重新发现。

### 5.4 Chromium 分流

`session.setProxy({ mode: 'pac_script', pacScript })`，PAC 脚本按 5.2 白名单生成：
命中 → `DIRECT`；未命中且代理可用 → `PROXY host:port`；否则 → `DIRECT`。
本机地址固定 `<local>;localhost;127.*;10.*;192.168.*` 直连。

选择 PAC 而非 `fixed_servers` 的原因：需要按请求域名动态分流，`fixed_servers`
只能整体指定代理。

### 5.5 axios 分流

在 `handleProxy` 中构造请求拦截器：

- 命中国内白名单 → `config.proxy = false`，`config.httpAgent/httpsAgent = undefined`
- 未命中且代理可用 → `config.proxy = { host, port }`
- 代理不可用 → `config.proxy = false`

拦截器注册一次，避免在每次配置更新时重复注册（用模块级标志）。

### 5.6 音源健康检测（source-health）

探测目标与判定：

| 源 | 探测 URL | 健康标准 |
|---|---|---|
| vkeys | `/music/tencent/song/link?mid=<已知有效 mid>&quality=4` | `code===0` 且有 url |
| 酷我 openapi | `/openapi/v1/www/music/playUrl?mid=<有效 mid>&type=music` | `code===0` 且有 url |
| Meting | `/?type=song&id=<有效 id>` | 返回数组且含 url |

每 5 分钟探测一次，启动时立即探测；结果存内存，不入库。
插件通过 `env.getSourceHealth()` 读取状态（在 `plugin.ts` 的 `env` 对象上注入），
优先选择健康源，全不健康时维持原顺序并标注降级。

### 5.7 UI 状态

设置页「网络」路由增加只读状态区：

- 代理软件：`Veee (127.0.0.1:15236)` 或 `未检测到`
- 路由模式：`智能分流` / `直连` / `全局代理`
- 国内直连域名数、上次探测时间
- 音源健康：各源状态点（正常 / 异常 / 未检测）

新增 i18n key（三语同步）：`settings.network.smart_proxy`、
`settings.network.proxy_detected`、`settings.network.source_health` 等。

## 6. 验证计划

1. `npm test`（纯模块单测）、`tsc --noEmit`、`npm run lint`、`npm run verify:conventions`。
2. 实测：开/关 Veee 各播放一首 QQ 与酷我歌曲，确认日志路由符合白名单预期。
3. 实测：断开 vkeys 上游时，日志显示健康检测异常并切换。
4. 插件两仓库（ElegantMusic `plugins/` 与 MusicFreeDesktop `deploy/plugins/`）字节一致。

## 7. 风险与限制

- PAC 脚本在 Electron 中每次 `setProxy` 会重建会话代理，短时间内正在进行的请求
  可能中断；只在配置变更时调用，避免频繁刷新。
- 注册表读取依赖 PowerShell；在精简系统或权限受限时降级到端口扫描。
- 音源健康探测使用真实曲目 ID；ID 本身失效会造成误判，需用多个 ID 取多数。
- 代理软件端口每次启动可能变化；缓存 60 秒后自动重新发现。

## 8. 复核与修正（2026-12-03 10:20，推翻第 2.2/2.3 节的部分判断）

第 2.2 节据 `mid=003MknNc2PYMcn` 得出「vkeys 上游失效」的结论**不成立**，
该 mid 本身已无可用音源（各档位均返回 `code 110000/110001`），不能代表上游健康度。

**复核证据**（2026-12-03 10:18–10:20，直连，mid=`004Z8Ihr0JIu5s` 七里香）：

| 接口 / 档位 | 结果 |
|---|---|
| vkeys `quality=2` | `code 110001`，无 url |
| vkeys `quality=3` | `code 110001`，无 url |
| vkeys `quality=4` | `code 0`，`http://ws.stream.qqmusic.qq.com/C6000012Ez0a1tFcOI.m4a?...` |
| vkeys `quality=6` | `code 0`，`M5000012Ez0a1tFcOI.mp3?...` |
| vkeys `quality=8` | `code 0`，`M8000012Ez0a1tFcOI.mp3?...` |
| vkeys q4 直链下载（直连） | HTTP 200，7,214,942 字节，3.10 s ✅ |
| vkeys q4 直链下载（经 Veee 15236） | HTTP 000，20 s 超时 ❌ |
| 夕颜 API `dgqq.php` | PHP Fatal error（服务端故障） |
| 夕颜 API `dg.php` | 需卡密 `key`，401 |
| Meting `type=song` | 返回歌曲元数据，url 为二级接口 |
| Meting `type=url`（二级） | HTTP 200 但响应体为空 ❌ |
| `api.meting.sapi.cool` | 不可达 |
| QQ 官方 `musicu.fcg` `vkey.GetVkeyServer` | `retcode=0`，但 `midurlinfo[0].purl` 为空（未授权），仅 `testfile*` 有值 |

**修正后的根因判定**：

1. **vkeys 未整体失效**，失败是按 `mid × 档位` 维度的。此前插件中
   「健康失效时只探首档」「遇 `110000/-1` 提前 break」的逻辑会造成误判并漏掉可用
   高音质档（q8/q7），已于 commit `ae724716` / `e4d9026` 撤回。
2. **真正影响播放的是音源 CDN 的代理路径**：`ws.stream.qqmusic.qq.com` 直连可下载
   7.2 MB（3.1 s），经 Veee 代理 20 s 超时。这使智能分流的价值从「锦上添花」
   变为**必要条件**——国内音源 CDN 必须直连。
3. **未找到可用的备用取链源**。当前 vkeys 是唯一实际可用的 QQ 取链通道；
   Meting 二级接口返回空，夕颜 API 需卡密/故障，官方接口对未授权曲目返回空 `purl`。
   因此「健康检测 + 自动切换」在当前只有监测价值，无真实可切换目标。

**结论边界**：本节结论基于 2026-12-03 10:18–10:20 本机实测样本（3 首曲目、
7 个接口），不等同于对所有曲目与所有时段的普遍结论；上游服务状态需持续复测。

## 9. 后续复核：音源健康探针自身的三处误判（2026-12-11）

用户反馈设置页显示「vkeys 正常 / kuwo-openapi 失效 / meting 正常」。复核发现
**上游都没问题，是探测代码写错了**；且健康快照只被设置页消费，
`getRankedSources` 无调用方、插件也不读它，红点不影响任何播放行为。

**实测**（2026-12-11 16:16–16:42，直连，均带 UA / referer）：

| 探测目标 | 结果 | 判定 |
|---|---|---|
| vkeys `mid=004Z8Ihr0JIu5s&quality=4` | `code 0` + 有效 m4a 直链，直链 HTTP 206 可下载 | 真健康 ✅ |
| 酷我 `mid=181394` | `code -1001 该歌曲已下线` | 曲目坏，非网关故障 |
| 酷我 `mid=1318744` | `code -1 该歌曲为付费内容` | 曲目坏，非网关故障 |
| 酷我 `mid=350122583` / `661044811` | `code 200 success` + mp3 直链，HTTP 206 可下载 | 网关健康 ✅ |
| Meting `type=song`（旧探针） | 元数据数组恒带 `url` 字段 | 假阳性：url 指向二级接口 |
| Meting `type=url&server=tencent/kugou` | HTTP 200、响应体为空 | 取链不可用 |
| Meting `type=url&server=netease&id=417859631` | HTTP 302 → `music.126.net/*.mp3`，跟随下载 481,115 B | 真健康 ✅ |

**三处根因**：

1. `isHealthyResponse` 把酷我成功码写死为 `code === 0`，而酷我 openapi
   成功码是 **200**（0 是 vkeys 的码）——即使返回有效直链也判失效。
   与第 8 节 vkeys 误判同源：12-03 只修了 vkeys 探针，酷我探针遗漏。
2. 酷我探针用两个固定 mid，随时间变成「已下线 / 转付费」，属于用失效曲目
   代表整个上游，重蹈第 8 节的覆辙。
3. Meting 探针只查 `type=song` 元数据数组里有没有 `url` 字段，而那个 url
   是二级取链接口；实测 tencent/kugou 返回空，netease 才有 302 直链。

**修复**（`src/main/source-health/`）：

- 判定逻辑抽到 `pure.ts` 的 `isHealthyResponse`：酷我不再判 code、只看 `data.url`
  （与 `kuwo-music.js` 的 `getMediaSource` 一致）；meting 要求真实直链字符串。
- 新增 `pickPlayableKuwoRids`：探测前从 openapi 搜索接口现取可播 rid
  （过滤 `isListenFee` / `cannotOnlinePlay`），静态 rid 仅作搜索故障时的兜底，
  避免固定曲目再次老化。
- Meting 改探 `type=url`，`maxRedirects: 0` + 允许 3xx，取 302 的 `Location`
  作载荷；既不下载音频，也能区分「有直链」与「空响应」。两个平台任一给出
  直链即判健康。
- `pure.test.ts` 补齐三个源的判定与候选筛选测试；全套单测 1281/0 fail、
  TS 0 错、约定校验通过、lint 0 error；临时夹具真实网络接口级验证 5/5。

**生效边界**：健康探针在主进程，改源码后必须重新 `electron-forge package`
并部署便携版才会反映到界面；本轮按用户选择**只改源码、不打包、不发版**，
随下次发版一并交付。另：meting 目前仅 netease 平台可用，tencent/kugou 仍返回空，
绿灯表示「至少有一条可取链路径」，不代表全平台可用。
