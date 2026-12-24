# 网页版部署指南（公网 / iPhone PWA）

把 MusicFree 网页版部署到公网，在 iPhone 上用 Safari「添加到主屏幕」当本地 App 一样听歌。

设计文档见 `docs/superpowers/specs/2026-11-30-web-ios-pwa-design.md`，
实施记录见 `docs/superpowers/plans/2026-11-30-web-ios-pwa.md`。

## 架构

```
┌─ iPhone Safari（添加到主屏的 PWA）──────────────────────────┐
│  前端 web-dist：UI / 路由 / 弹窗（复用桌面版组件树）          │
│  歌单 + 封面 + 歌词 + 时长  → IndexedDB（Dexie）              │
│  Service Worker：静态资源缓存，断网也能开壳                    │
│  MediaSession：锁屏 / 控制中心里的播放控制                     │
└──────────────────────┬───────────────────────────────────────┘
                       │ 同源 /api/*
┌─ Node 服务端（Docker 镜像）──────────────────────────────────┐
│  插件运行时（new Function + 假 require）                      │
│  音源代理 /api/proxy（伪造 Referer / UA，绕开防盗链）          │
│  主题包静态资源                                               │
│  /data：歌单库 library.json、插件、配置（挂卷才跨重启保留）      │
└──────────────────────────────────────────────────────────────┘
```

**服务端可以做成无状态的**：歌单最终存在浏览器本地，服务端只负责插件运行时、
音源代理、主题包。所以部署到免费 PaaS 不需要数据库。

> 但**换设备时**（比如从电脑换到 iPhone）新设备的 IndexedDB 是空的，
> 需要从服务端拉一次 —— 这时服务端那份歌单库就有用了。详见「歌单怎么过去」。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口。Render / Fly 会自己注入 |
| `HOST` | `0.0.0.0` | **必须**监听所有网卡，否则容器外面访问不到 |
| `MUSICFREE_WEB_ROOT` | `<repo>/web-dist` | 前端产物目录 |
| `MUSICFREE_RES_PATH` | `<repo>/res` | 语言包目录 |
| `MUSICFREE_DATA_DIR` | `~/.musicfree-web` | 数据目录（歌单库 / 插件 / 配置） |
| `MUSICFREE_BUILTIN_PLUGINS` | 无 | **自带插件目录**：里面的 `*.js` 会在首次启动时拷进数据目录 |
| `MUSICFREE_PROXY_ALLOWLIST` | 无（放行全部） | **音源代理白名单，公网部署必填** |
| `MUSICFREE_APP_VERSION` | `0.0.8` | 对外暴露的版本号 |
| `MUSICFREE_DESKTOP_USERDATA` | 无 | 桌面版 userData 路径（本地开发时用来搬插件） |

### 代理白名单

`/api/proxy` 是一个对外开放的转发口（用来伪造 Referer / UA 绕开各平台的防盗链）。
**不配白名单就等于替别人做代理 = SSRF**。服务端启动时也会打一条醒目日志提醒。

匹配方式（`src/server/proxy.ts`）：逗号分隔的域名后缀，
`host === 后缀 || host.endsWith("." + 后缀)`。

各平台音源地址所在的域名：

| 平台 | 域名 |
| --- | --- |
| 网易云 | `music.126.net` |
| QQ 音乐 | `music.qq.com`、`qqmusic.qq.com`、`y.gtimg.cn`、`gtimg.cn`、`c.y.qq.com` |
| 酷狗 | `kugou.com` |
| 酷我 | `kuwo.cn` |
| B 站 | `bilibili.com`、`bilivideo.com`、`hdslb.com` |
| 公共第三方 | `api.vkeys.cn`（取流直链）、`lrclib.net`（歌词）、`api.injahow.cn`（歌单详情） |

> `c.y.qq.com` 是 QQ 音乐插件的**搜索 / 歌词 / 排行榜**实际所在域名
> （`soso/fcgi-bin/client_search_cp` 等），2026-12-24 补入。
> `y.gtimg.cn` 由 `gtimg.cn` 后缀覆盖，无需单列。
> 三个公共第三方接口都是**无密钥的公开服务**，插件在网页版模式下
> 会通过服务端代理兜底访问它们，故一并列入白名单。

一份可直接用的值：

```
music.126.net,music.qq.com,qqmusic.qq.com,gtimg.cn,kugou.com,kuwo.cn,bilibili.com,bilivideo.com,hdslb.com,c.y.qq.com,api.vkeys.cn,lrclib.net,api.injahow.cn
```

> 插件自己调 API（搜索、取歌词）走的是服务端的 `fetch`，**不经过代理**，
> 所以不受这个白名单限制。白名单只管**音频/视频流**。

## 插件怎么带过去

仓库里的 `plugins/` 目录被 `.gitignore` 忽略了（插件是社区里的第三方代码，不入库）。
所以部署时分两种情况：

**情况 A：镜像里带插件**（推荐，一次搞定）

把插件的 `*.js` 放进 `plugins/` 目录再构建镜像：

```bash
# 从桌面版或本地服务端的数据目录拷插件出来
cp "$USERPROFILE/.musicfree-web/musicfree-plugins/"*.js plugins/
# 或者从桌面版
cp "$APPDATA/MusicFree/musicfree-plugins/"*.js plugins/

docker build -t musicfree-web .
```

服务端首次启动时会把 `MUSICFREE_BUILTIN_PLUGINS` 目录里的 `*.js`
拷进数据目录（数据目录里已经有插件就不动）。

**情况 B：部署完再装**

网页版的「插件管理」页面在浏览器里能用（`/api/plugin/install-remote`），
部署完打开网址，进插件管理页装一次就行。插件装在服务端，所有设备共用。

### 已经不用手动做了：插件入库

上面两种做法现在都省了 —— 插件副本已经放在仓库的 **`deploy/plugins/`** 里，
Dockerfile 会 `COPY deploy/plugins ./plugins`，服务端启动时自动拷进数据目录。

仓库里这 10 个（第三方社区插件）：

```
bilibili-music.js  bilibili-mv.js  free-music.js  full-track.js  hot-sheets.js
JlrC9ftRUeRZrd3TfiRkq.js  kugou-music.js  lyric-source.js  music-chart.js  qq-music.js
```

> `JlrC9ftRUeRZrd3TfiRkq.js` 的文件名是安装时生成的哈希（原始文件名丢了），
> 插件本身是「把你的歌单带走」。

要更新插件：把新的 `*.js` 覆盖进 `deploy/plugins/` 再提交即可。
`.gitignore` 里 `plugins` 那条不带斜杠，git 会在任意层级匹配目录名，
所以有 `!deploy/plugins/**` 把它重新包含进来 —— 别删那条。

## 歌单怎么过去

网页版的歌单最终存在**浏览器的 IndexedDB** 里。服务端那份 `library.json`
只是「换设备时的种子」。

**从桌面版推给服务端**（桌面版 → 部署好的服务器）：

1. 桌面版「设置 → 常规 → 网页版服务端地址」填上公网地址
   （也可以直接改 `config.json` 里的 `webServer.url`），点「推送到服务端」即可。
2. 桌面版启动时也会自动推一次（`mode=merge`：服务端已有的歌单保留）。
   设置页的按钮用的是 `mode=overwrite`（以本地为准，全量替换）。

**从服务端拉进浏览器**（iPhone 首次打开时自动做）：

网页版启动时会 `GET /api/library/export` 拉一次，
写进浏览器的 IndexedDB（同名歌单合并，不新建）。
之后侧边栏「我的歌单」里还有「从服务器导入歌单」可以手动再拉一次。

**服务端被清空了怎么办（自动恢复）**：

Render 免费层**没有持久磁盘**，重新部署后 `/data` 会被清空，
服务端那份歌单库就没了 —— 但**真正的数据在桌面版和浏览器的 IndexedDB 里，
两边都不会因为部署而丢**。服务端那份只是「换设备时的种子」，
空了就自动补回来：

| 谁在线 | 谁来补 | 用什么模式 |
| --- | --- | --- |
| 桌面版开着 | 桌面版（它每 2 秒轮询一次服务端，发现库空了就把本地歌单推上去） | `overwrite`（以桌面版为准，它是主副本） |
| 只有手机在用 | 网页版（打开页面时发现服务端是空的，就把浏览器里的歌单推回去） | `merge` |

两条路不会互相挡：`merge` 只补服务端没有的歌单，
而桌面版后续的 `overwrite` 会以它那份为准。

> 想让服务端**自己**就存得住，得挂持久盘：
> Render 的付费实例（Starter $7/月 + 持久盘 $0.25/GB/月）在 `render.yaml` 里
> 取消 `disk:` 那几行的注释即可，**代码一行都不用改**；
> 或者用 Fly.io 挂卷（卷按量计费）。

## 部署：Render（免费）

Render 后台 → **Blueprints** → New Blueprint Instance → 选本仓库：

1. 填 `MUSICFREE_PROXY_ALLOWLIST`（**必填**），用这一份：

   ```
   music.126.net,music.qq.com,qqmusic.qq.com,gtimg.cn,kugou.com,kuwo.cn,bilibili.com,bilivideo.com,hdslb.com,c.y.qq.com,api.vkeys.cn,lrclib.net,api.injahow.cn
   ```

2. 其余的 `render.yaml` 里都声明好了（Dockerfile 构建、`/api/health` 健康检查、
   所有路径环境变量、`region: singapore`），Apply 就行。

也可以直接开这个链接进到预填好的蓝图页：

```
https://dashboard.render.com/blueprint/new?repo=https%3A%2F%2Fgithub.com%2Facientemple%2FElegantMusicFreeDesktop
```

### 免费层真实限制（2026 年 11 月核实）

| 限制 | 数值 | 对这个项目的影响 |
| --- | --- | --- |
| 实例规格 | 512 MB / 0.1 CPU | 装得下 10 个插件，但冷启动会偏慢（首次唤醒可能 1 分钟以上） |
| 休眠 | 15 分钟无入站流量就休眠 | 手机上点开要等冷启动，别指望秒开 |
| 文件系统 | **临时**，重启/重新部署即清空 | 服务端那份歌单库会空（**会自动补回来**，见上面「服务端被清空了怎么办」）；浏览器里的 IndexedDB 不受影响 |
| 出站带宽 | **每月 5 GB** | **所有音频都走服务端代理**，一首歌 3~5 MB → 约 1000 首/月，自己听够用，别整天挂后台播放 |
| 数据库 | 免费 Postgres 30 天过期 | 本项目不用数据库，无影响 |

需要持久磁盘 / 常驻 / 更大流量时，Render 的 Starter 实例是 $7/月。

### 拿到公网地址之后

1. 桌面版「设置 → 常规 → 网页版服务端地址」填上
   `https://<服务名>.onrender.com`，点「推送到服务端」。
   （桌面版启动时也会自动推一次，但**要等插件加载完**，冷启动可能要一两分钟。）
2. iPhone 用 **Safari** 打开这个地址 → 底部「分享」→「添加到主屏幕」。
3. 第一次打开时网页版会自动从服务端把歌单拉下来（拉不到就手动点侧边栏的
   「从服务器导入歌单」）。

> ✅ **重新部署不用手动推歌单了** —— Render 免费层的 `/data` 是临时文件系统，
> 重启即清空，但服务端会在**几秒内自动恢复**：
> 桌面版开着就由桌面版补推（overwrite），只有手机在用就由网页版补推（merge）。
> 桌面版和手机都离线时服务端那份是空的，等任意一端上线即补回。

### 免费层的两个限制

- **15 分钟没人访问就休眠**，下次访问要等冷启动（几十秒）。
- **没有持久磁盘**：服务重启后 `/data` 会被清空，服务端那份歌单库会空，
  但**会自动补回来**（桌面版或网页版补推），网页版浏览器里的数据更是不受影响。

## 上线前自检

本机没有 Docker 也能验部署形态：

```bash
npm run build:web
npm run build:web-server
npm run verify:web-deploy
```

它按 Dockerfile 的目录结构在临时目录搭一份、用 Dockerfile 里那套环境变量
把服务端跑起来，逐个接口验一遍（health / 首页 / manifest / sw.js / 图标 /
语言包 / 主题 / 插件 / 内置插件播种 / 内置主题播种）。

### 三层验证，各管一段

| 验证 | 命令 | 验的是什么 |
| --- | --- | --- |
| 构建阶段（本机等价） | `npm run verify:web-deploy:build` | `npm ci --ignore-scripts` + 两个构建脚本能不能跑通，产物齐不齐 |
| 运行阶段（生产依赖） | `npm run verify:web-deploy:prod` | 只装生产依赖时服务端能不能起、外部依赖齐不齐、会不会碰原生模块 |
| 镜像本体（真 Docker） | 推 master 触发 `.github/workflows/docker-verify.yml` | 真 `docker build` + 真容器启动 + 10 项接口断言 |
| 部署后（公网体检） | `npm run verify:web-deploy:public -- https://<域名>` | 线上是不是跑的那份构建、插件主题有没有播种、代理白名单在公网下是否生效、歌单能不能导出 |

第三层跑在 GitHub Actions（ubuntu runner，自带 Docker，环境和 Render 一致），
本机不用装 Docker Desktop：

```bash
gh workflow run docker-verify.yml --repo baidudock/ElegantMusicDesktop
gh run watch   --repo baidudock/ElegantMusicDesktop
```

> 真正上线还是建议在有 Docker 的机器上 `docker build` 跑一遍 ——
> 前两层验的是**逻辑**，第三层才验镜像本身。

### 用**生产依赖**再验一遍（推荐）

```bash
npm run verify:web-deploy -- --prod-deps
```

镜像的运行阶段只装生产依赖（`npm ci --omit=dev`），而仓库里的 `node_modules`
是全的（含 devDependencies）。不切到生产依赖验，就可能把
「某个包其实是 devDependency」这类问题留到线上才炸。

`--prod-deps` 会按 `package-lock.json` 把非 dev 的包搬进模拟目录
（等价于 `npm ci --omit=dev`，但不需要联网），然后多验两条：

- **运行期外部依赖可解析**：服务端 bundle 里每个外部 require 都得在生产安装里找得到；
- **不依赖需编译的原生模块**：镜像里 `--ignore-scripts` 不编译
  better-sqlite3 / sharp，服务端一旦 require 它们就会在启动时炸。

> 真正上线还是建议在有 Docker 的机器上 `docker build` 跑一遍 ——
> 这个脚本验的是**目录布局与环境变量**，验不了镜像本身。

## 部署：Fly.io

```bash
fly launch --no-deploy          # 用仓库里的 fly.toml
fly volumes create musicfree_data
fly secrets set MUSICFREE_PROXY_ALLOWLIST="music.126.net,music.qq.com,..."
fly deploy
```

拿到 `https://<app>.fly.dev` 之后的步骤跟 Render 一样。

挂卷之后 `/data` 跨重启保留，歌单库不用重新推。

## 本地跑 Docker

```bash
docker build -t musicfree-web .
docker run -d -p 8787:8787 \
  -e MUSICFREE_PROXY_ALLOWLIST="music.126.net,music.qq.com,..." \
  -v musicfree-data:/data \
  --name musicfree-web \
  musicfree-web
```

打开 http://127.0.0.1:8787 。

### 镜像里的目录长什么样

```
/app
├── out/web-server/index.js   ← 服务端 bundle
├── web-dist/                 ← 前端产物
├── res/                      ← 语言包
├── themepacks/               ← 内置主题包（服务端按 __dirname/../../themepacks 找）
├── plugins/                  ← 内置插件目录（把 *.js 放这儿）
├── node_modules/             ← 运行期依赖，不能省（见下）
└── /data                     ← 数据目录（歌单库 / 插件 / 配置），挂卷才跨重启保留
```

> **`node_modules` 不能省**：服务端 bundle 把第三方包一律留在外部引用
> （插件运行时要用一张假的 require 表在运行时 require 它们，打包进去反而会坏），
> 所以 `npm ci --omit=dev` 的产物必须在 `/app/node_modules`，
> bundle 在 `/app/out/web-server/`，Node 往上找一层正好找到。

## 不用 Docker 也能跑

```bash
node scripts/build-web.js
node scripts/build-web-server.js
MUSICFREE_PROXY_ALLOWLIST="music.126.net,music.qq.com,..." node out/web-server/index.js
```

## iPhone 上装成 App

1. Safari 打开网址（**必须是 Safari**，Chrome 不支持「添加到主屏幕」成 PWA）
2. 底部「分享」→「添加到主屏幕」
3. 主屏出现图标 → 点开是**全屏无地址栏**的 App
4. 锁屏 / 控制中心能看到曲目信息并控制播放

> 一定要「添加到主屏幕」：只有 PWA 形态才是全屏，
> 而且 Safari 标签页 7 天不访问会清掉 ITP 存储（IndexedDB 可能一起没），
> PWA 有存储豁免。

## 网页版与桌面版的行为差异

网页版复用桌面版的组件树，但浏览器环境和 Electron 差在几个地方，
下面这几条是踩过坑之后专门处理过的：

### 长列表的撑高方式（Safari 大歌单显示错乱）

虚拟列表以前用**一个空的 `<tfoot>`** 来撑出滚动区域的高度。
Blink 会把表格的额外高度算到 tfoot 上，**WebKit 不会** ——
多出来的几千像素会被分摊到当前可见的那几十行上，
行与行之间被撑开，歌单一长就整片错位。
表现是「小歌单（几十首）正常，大歌单（几百首）界面显示有问题」。

现在改成用一个普通的块级元素（`.music-list--virtual-spacer`）占位，
表格本身不再设高度，各浏览器行为一致。

### 滚动容器找不到时不再截断

`useVirtualList` 之前在找不到滚动容器时只渲染 50 条，
于是在某些环境下 800 首歌的列表只剩前 50 首能看到、后面一片空白。
现在找不到滚动容器就**整列表都渲染出来**，并同时监听 window 的滚动兜底。

### 右键菜单

网页版本来就能弹应用自己的右键菜单，但有两个缺口：

- 浏览器自带的菜单会一起冒出来 → 网页版在 `contextmenu` 里 `preventDefault()`；
- 触屏没有右键键，iOS 长按弹的是系统菜单 → 用 `useLongPress`
  （按住 0.5 秒不动）自己实现一套，歌曲列表 / 播放队列 / 侧边栏歌单
  **以及歌曲详情页的歌词区**都支持。

歌词区长按弹出的就是桌面版那套菜单：设置字号、显示/隐藏翻译、
下载歌词（.lrc / .txt）、**搜索歌词**、智能匹配歌词、声音识别歌词、取消关联歌词。

> ⚠️ 长按之后浏览器会**补一个 click**（落在刚弹出的菜单上），
> 不吃掉它菜单会「闪一下就没了」。`useLongPress` 在捕获阶段把它吞掉了，
> 细节见 `src/hooks/useLongPress.ts` 里的注释 ——
> 那两条都是用 CDP 真实触摸事件实测出来的，不是猜的。

### 插件调用的超时额度

桌面版是本地直连插件，每个插件 8 秒。
网页版要绕一圈自己的服务端（浏览器 → 服务端 → 音乐平台），
而 Render 免费层 15 分钟不访问就休眠，冷启动要几十秒 ——
8 秒的额度会让**所有**插件都判超时，「搜索歌曲」永远搜不到。
所以网页版放宽到 30 秒（`getPluginSearchTimeout()`），
弹窗里还会显示「正在搜索：XX、YY」，搜不到时给一个「重试」。

## 已知限制

- **iOS 上没有 `captureStream()`** → 页内可视化走的是分析器策略 B
  （`createMediaElementSource`，只对同源音源安全）。网页版的音源是同源代理，
  正好满足条件。
- **锁屏无限时长播放做不到** —— 那是 iOS 的系统级限制。
- **PWA 图标只有 192×192**（`sharp` 的原生二进制装不上，没法生成 512×512 maskable）。
  iPhone 主屏图标是 180×180，够用。
- **系统级快捷键没有**（浏览器里不存在 `globalShortcut`），手机上无所谓。
- **本地音乐 / 下载管理在网页版里没有**（浏览器碰不到磁盘）。

## 排查

| 现象 | 多半是 |
| --- | --- |
| 打开是白屏 | 服务端没起 / `MUSICFREE_WEB_ROOT` 指错了 / 没跑 `node scripts/build-web.js` |
| 搜索不到歌 | 插件没装上 —— 看服务端日志「插件加载完成：N 个」，N 是 0 就是没插件 |
| 播放 403 | 音源域名不在 `MUSICFREE_PROXY_ALLOWLIST` 里 |
| 播放没声音 | iOS 上要看是不是被自动播放策略拦了 —— 点一下播放按钮再试 |
| **代理一律返回 502** | 上游没接住（连接被拒 / DNS 失败 / TLS 失败）。若响应头有 `X-MusicFree-Proxy-Error: bad-gateway`，说明是**上游音源**的问题，换条源即可；若日志里是 `Error forwarding request` 且 Host/SNI 用错（用本站域名会让 Node 拿它比对上游证书 altnames，直接 `ERR_TLS_CERT_ALTNAME_INVALID`），见 `src/server/proxy/index.ts` 的 `buildForwardOptions` |
| **代理返回 504** | 上游接住了但没在时间内给数据（半开连接）。响应头 `X-MusicFree-Proxy-Error: gateway-timeout`，日志是 `[proxy] gateway-timeout: upstream first byte timeout`。这是**上游 CDN 慢或卡住**，重试通常能好 |
| **整个站点 502（连首页都打不开）** | 不是应用返回的 —— 应用自己的错误只会是 500/502/503/504。检查响应头：没有 `x-render-origin-server` 就是 Cloudflare 层；有则是 Render 网关层，通常是**免费层冷启动**（实例未就绪）或实例被 OOM 重启。见下节「502 排查」 |
| **服务刚启动时接口返回 503 `service starting`** | 端口已经监听，但插件加载 / 歌单库读取还没完成。**这是预期行为**（旧版本这段时间是直接连接被拒 → 502）。等几秒重试即可；`/api/health` 与 `/api/ready` 在就绪前都返回 503 |
| **需要 Referer 的音源放不出** | 插件给的 `referer` 被当成浏览器的 referer 一起过滤掉了。浏览器的头和插件的头要分层处理：浏览器那层过滤，插件那层原样保留 |
| 歌单莫名消失 | Render 免费层 `/data` 是临时的，重新部署后会被清空 —— **会自动补回来**（桌面版或网页版补推）；若桌面版与手机都离线，等任意一端上线即可 |
| **Safari 上大歌单行距错乱 / 只剩前几十首** | 虚拟列表撑高方式与 WebKit 不兼容（空 `<tfoot>` 不会被算进表格高度）。已改成块级占位元素；若仍复现，确认线上包是最新的（看 `web-dist/index.html` 里的 `index.<hash>.js`） |
| **「搜索歌曲」一直转圈最后说没搜到** | 网页版的插件调用要绕服务端，冷启动时超过 8 秒额度就会被判超时。已放宽到 30 秒并显示检索进度；若仍超时，多半是服务端刚被唤醒，再点一次「重试」 |
| 手机上右键菜单弹不出来 | 触屏要用**长按**（0.5 秒），不是右键；同时 iOS 的系统长按菜单已被 `-webkit-touch-callout: none` 关掉。歌词区也要长按（桌面版的右键菜单在手机上等价于长按） |
| iPhone 上没有「添加到主屏幕」 | 用的是 Chrome 不是 Safari |
| 界面文案显示成 `web.mobile_tab.search` | Service Worker 缓存了旧语言包 —— 见 `src/web/public/sw.js` |

## 502 排查（2026-12-04）

### 先分清「谁返回的 502」

```bash
curl -s -D - -o /dev/null https://musicfree-web.onrender.com/api/health
```

| 响应头特征 | 含义 | 根因方向 |
| --- | --- | --- |
| 有 `x-render-origin-server: Render` + `CF-RAY` | 应用**有响应**，502 是网关在上游失败时生成的 | 上游音源或实例负载 |
| 只有 `Server: cloudflare`，无 `x-render-origin-server` | 源站完全不可达 | 实例挂了 / 被 OOM 重启 / 冷启动 |
| `Content-Type: application/json` 且体是 `{"error":"Bad Gateway"}` | **本服务返回的** 502 | 上游音源不可达 |
| `X-MusicFree-Proxy-Error: bad-gateway` | 同上，且是代理转发失败 | 上游没接住（连接被拒 / DNS / TLS） |
| `X-MusicFree-Proxy-Error: gateway-timeout` | 代理转发超时 | 上游半开或极慢，重试可好 |

### 冷启动是免费层 502 的头号原因

实测：首次请求 **13.7s**，唤醒后 **1.4s**。

Render 免费层 15 分钟无流量即休眠，**无法通过 Blueprint 关闭**。三个解法：

1. **换付费实例**（推荐）：`render.yaml` 里 `plan: starter`。付费实例默认不休眠，
   顺便把 `disk` 打开 —— `/data` 跨部署保留，服务端歌单库不用再靠补推。
2. **改用 Fly.io**：`fly.toml` 已设 `min_machines_running = 1`，机器常驻，冷启动问题消失。
3. **外部保活**（当前采用）：仓库里的 `.github/workflows/keep-alive.yml`，
   每 10 分钟打一次 `/api/health`。仓库公开 → GitHub Actions 免费；
   配置全在仓库里，可复现、可审阅；探测失败自动开 issue 告警。

### 保活是怎么配的

保活由**单个工作流**（`keep-alive.yml`）自调度完成：

```
keep-alive.yml ──探测 /api/health──> 失败则开 issue 告警
      │
      └─ 等待 10 分钟 ──workflow_dispatch(GITHUB_TOKEN)──> 回到自己
```

`keep-alive.yml` 的触发器：

| 触发器 | 状态 | 说明 |
| --- | --- | --- |
| `workflow_dispatch` | **当前实际生效的链路** | 由工作流自调度触发（见下方「自调度机制」），也支持手动触发 |
| `repository_dispatch` | 已验证可用 | 由外部调度器用 HTTP 请求触发，可作可选的第二重保险 |

> **`schedule` 触发器已于 2026-12-04 移除。** 它配了 3.5 小时仍未触发过一次
> （该仓库历史 schedule 事件数为 0），而自调度链路已验证可靠，
> 留着只会在它某天突然生效时造成两条链路并行、多耗 Actions 分钟数。

### 自调度机制

工作流干完活后：

1. 等待 10 分钟（Render 休眠阈值 15 分钟，留 5 分钟余量）
2. 用 `GITHUB_TOKEN` 触发自己的 `workflow_dispatch`
3. 结束 —— 下一轮跑完又重复这个过程

**为什么 GITHUB_TOKEN 能触发**：GitHub 官方文档明确，
`workflow_dispatch` 与 `repository_dispatch` 是 GITHUB_TOKEN 触发工作流的**例外**
（"With the exception of `workflow_dispatch` and `repository_dispatch`,
other `GITHUB_TOKEN`-triggered events do not create workflow runs at all"）。

**为什么不用 `workflow_run` 链**：最初的设计是
「保活 → `workflow_run` → chain → dispatch → 保活」，
但实测发现**这条链只能走一层** —— chain 用 GITHUB_TOKEN 触发保活后，
保活的完成事件**不再触发下游 `workflow_run`**（GitHub 的防递归保护），
结果是链路只跑了一轮就断。工作流自己调自己就没有这个问题。

**三个必须记住的坑**：

- `GITHUB_TOKEN` **不会自动成为环境变量**，必须在 `env` 里显式注入
  `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`。少了这行，shell 的 `set -u`
  会报 `GITHUB_TOKEN: unbound variable` —— 而且是**等完 10 分钟后才炸**，白等一轮。
- `workflow_dispatch` 成功的定义是 **HTTP 204**，不是 200。要单独取状态码判断，
  触发失败时 `exit 1` 让运行标红，不能静默通过。
- job 的 `timeout-minutes` 必须 **≥ 等待周期**。之前设成 5 分钟，
  会在 10 分钟的 `sleep` 途中被 GitHub 杀掉 —— 链路静默断掉且不报错。现为 20。

等待分钟数可用仓库变量 `KEEP_ALIVE_CHAIN_WAIT_MINUTES` 调整（默认 10）。
代码会强制小于 15 —— 等于或超过 Render 阈值，实例还是会被停掉。

配置项：

| 项 | 取值 | 为什么 |
| --- | --- | --- |
| 探测间隔 | 10 分钟（`KEEP_ALIVE_CHAIN_WAIT_MINUTES`） | Render 阈值 15 分钟，取 10 分钟留余量 |
| 探测路径 | `/api/health` | 线上现在就有；`/api/ready` 要等新版本部署上去才能用 |
| 超时 | `--max-time 90 --retry 2` | 冷启动最长可能 1 分钟左右，别设太短 |
| 并发 | `group: keep-alive-render`，`cancel-in-progress: false` | 保活必须串行，上一轮没跑完不要叠加 |
| 告警 | 失败时开 GitHub issue（同名 issue 只追加评论，不刷屏） | 仓库公开，`issues: write` 权限即可，不需要额外密钥 |

### schedule 不触发的实测（2026-12-04，已据此移除该触发器）

工作流推送后 **3.5 小时仍未触发过一次 schedule 事件**：

- 该仓库历史上 schedule 事件数始终为 **0**（首次使用该机制）
- 手动触发（`workflow_dispatch`）**每次都成功**，工作流本身没问题
- 推空提交（不改变文件）也没用
- 远端文件内容经 API 核对**完全正确**（cron 语法合法，逗号列表是 GitHub 官方支持的值列表分隔符）
- Actions 已启用（`enabled: true`）、工作流 `state: active`、默认分支是 master

结论：**GitHub 的 schedule 调度器对首次添加的定时工作流有很长的索引延迟**，
期间既不触发也不报错。所以保活不能只押在这条链路上。

**兜底已经落地**：`keep-alive.yml` 的自调度链路（见上方「自调度机制」）
已实测跑通闭环，**不依赖 schedule 调度器**。

如果还想再加一重保险，可以配一个 `repository_dispatch` 触发的外部调度器。
外部调度器（如 cron-job.org）每 10 分钟调一次：

```bash
curl -X POST \
  -H "Accept: application/vnd.github+json" \
  -H "Authorization: token <PAT，需 repo 权限>" \
  https://api.github.com/repos/baidudock/ElegantMusicDesktop/dispatches \
  -d '{"event_type":"keep-alive"}'
```

这条链路不经过 GitHub 的 schedule 调度器，行为可预测（已实测触发并运行成功）。


**为什么不用其他方案**：

| 方案 | 为什么不用 |
| --- | --- |
| Render Cron Job | **没有免费实例类型**，每个 cron 服务最低 $1/月，按秒计费反而更贵 |
| UptimeRobot / cron-job.org 直接打 `/api/health` | 要注册第三方账号，密钥不在仓库里，配置不可复现、不可 code review。**但用它调 `repository_dispatch` 反而合适** —— 那只需要一个 PAT |
| 应用内部 `setInterval` | **完全无效** —— 机器被停掉时进程一起没了，定时器跟着死，醒不过来 |

### 保活的已知限制

- **Render 每 workspace 每月 750 个免费实例小时**。一个服务 24/7 常驻约需
  720~744 小时（31 天 × 24 小时 = 744），刚好卡在额度内。
  **只能保一个服务** —— 再加一个常驻实例就会超额，超额后当月所有免费服务全停。
- **自调度链路每轮要跑 10 分钟的 `sleep`，会消耗 Actions 分钟数**。
  公开仓库免费，但配额仍会占用。觉得过快就把
  `KEEP_ALIVE_CHAIN_WAIT_MINUTES` 调大（上限 14，再大实例会被停掉）。
- **GitHub Actions 服务端故障时保活也会断**。这是唯一的残余风险，
  真要 100% 可用还是得换付费实例。
- **仓库长时间无活动时，GitHub 可能节流甚至暂停自调度器**。
  公共仓库 60 天无活动会自动禁用定时工作流；这个仓库有日常提交，一般不会触发，
  但如果长期不动，记得去 Settings → Actions 里确认工作流还是启用状态。


### 应用侧已经做的加固（2026-12-04）

- **端口先监听、初始化后置位**：以前是「初始化完成才 listen」，
  插件加载期间端口没开，进来的请求直接连接被拒 → 网关 502。
  现在未就绪时返回 `503 service starting`，不再是 502。
- **代理转发双段超时**（`src/server/proxy/pure.ts`）：
  建连 15s + 首字节 10s。上游挂死时按时返回 **504**，不再无限悬挂占住连接。
- **Node 服务器超时**：`requestTimeout` 60s、`headersTimeout` 65s、
  `keepAliveTimeout` 10s、`maxConnections` 512 —— 防止慢请求把连接耗尽。
