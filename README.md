# MusicFree 桌面版 · 本地定制版

> 本仓库是上游 [maotoumao/MusicFreeDesktop](https://github.com/maotoumao/MusicFreeDesktop) 的**本地定制版**，
> 遵循同样的 AGPL 3.0 协议。仓库地址：https://github.com/baidudock/ElegantMusicFreeDesktop

## 项目使用约定：
本项目基于 AGPL 3.0 协议开源，使用此项目时请遵守开源协议。  
除此外，希望你在使用代码时已经了解以下额外说明：

1. 打包、二次分发 **请保留代码出处**：https://github.com/maotoumao/MusicFree
2. 请不要用于商业用途，合法合规使用代码；
3. 如果开源协议变更，将在此 Github 仓库更新，不另行通知
<p align="center">
  <img src="./src/assets/imgs/wechat_channel1.png" height="144px" title="微信公众号" style="display:inherit;"/>
</p>
---

## 这是什么

一个插件化、定制化、无广告的免费音乐播放器（Windows / macOS / Linux）。
软件本身**不集成任何平台的任何音源** —— 搜索、播放、歌单导入等功能全部由插件提供，
只要有对应插件，你就能用上这个软件。

上游给的是一套「干净的播放器内核」，本仓库在它之上做了**大量本地定制**：
让可视化能当屏保用、把播放链路上那些坑自动填平、给无边框窗口补上缩放手感，
再加上一套能在 iPhone 上直接用的网页版。

维护者：GitHub@[古楼亭(BaiduDock)](https://github.com/baidudock) ·
仓库：https://github.com/baidudock/ElegantMusicFreeDesktop

---

## 相对上游做了哪些改进

### 🎧 音乐可视化：从「一个小窗口」到「能当屏保用」

上游的桌面版没有可视化。本仓库有一套**独立的置顶可视化窗口**，真实跟随正在播放的音频起伏
（频域 256 个对数频段 + 时域 256 个采样点 + 节拍 + BPM），并且：

- **32 种效果**：上游 WMP 的「条形与波浪 / 魔幻 / 其他」三组，外加变形线框、立体场景，
  以及本仓库新增的脉冲冲击、穿梭隧道、万花筒、光带、极光、光芒四射、涟漪、霓虹隧道、
  丝绸、星爆、频谱瀑布、玫瑰图案、频谱城市、节拍网格、液面、轨道环、谐波环、音高轨迹、频谱球；
- **自由缩放**：拖窗口边缘即可改大小（最小 320×200），尺寸会被记住，下次打开还是这个大小；
- **一键全屏**：全屏时画面**完全不透明** —— 铺的是主题背景色，不会透出桌面壁纸；
- **原生右键菜单**：换效果、切三档尺寸（360×240 / 480×300 / 720×450）、全屏、关闭；
- **沉浸细节**：全屏时鼠标静止 2 秒自动隐藏光标，缩放感应条一并隐藏；
- 配色跟随当前主题，可锁定单个效果，也可以每首歌随机轮换。

### 🎤 唱卡拉OK

- **逐字歌词扫光**：插件拿不到词级时间戳时按行内字数均分生成伪逐字，扫光效果照样有；
- **跟唱打分**：节奏、完整度、音高连贯性三项；
- **人声与伴奏双轨混音**：伴奏候选逐个向插件询问、合并去重后由你挑选；
- 双轨会各自漂移，混音器每 500ms 比一次进度，偏差超过 0.4 秒自动重新对齐。

### 🎬 MV 播放与搜索

搜索并播放歌曲对应的 MV，支持自定义检索词、MV 窗口内播放控制与视频下载（配套 `哔哩哔哩MV` 插件）。

### 🔁 播放体验：把播放链路的坑自动填平

- **完整版自动替换**：各平台给的常常是 30~60 秒的试听片段，播放前先看时长，
  是片段就自动找同一首歌的完整版本替换掉；
- **歌曲时长校正**：插件给的时长并不可靠（有用毫秒当秒的、有干脆不返回的）。
  以实际播出来的音频长度为准做校正，偏差超过 2 秒即记录，**重启后依然有效**；
- **歌曲信息编辑**：手动改标题 / 作者 / 专辑，只保存被改过的字段，原数据仍在插件那边；
- **播放队列定位到歌单**：在播放队列或播放条上点歌，自动跳到它在所属歌单中的位置；
- **音源失败回退**：确定坏了的源（403 / 404）记负缓存，下次播不再重复试探；
  5xx、超时这类不确定的**不记**，避免 CDN 抖一下就误伤一堆好源。

### 🪟 窗口：无边框窗口该有的手感

- **自由缩放**：无边框窗口在 Windows 上没有系统缩放边框，本仓库自绘 8 条感应条，四边四角均可拖拽；
- **窗口置顶**；
- **桌面歌词**与**迷你模式**：两个独立的扩展窗口。

### 📚 歌单与数据

- **歌单导出 / 导入 JSON**：侧边栏可导出单张或全部歌单，也能从该文件导入（导入恒为追加，不会覆盖已有歌单）；
- **备份与恢复**：支持本地文件与 **WebDAV** 备份；
- **最近播放**。

### ⌨️ 快捷键

**22 条命令**，方向键就能控制播放（`空格` 播放/暂停、`↑`/`↓` 切歌、`←`/`→` 快退快进 5 秒、
`Ctrl+←`/`Ctrl+→` 30 秒、`Ctrl+↑`/`Ctrl+↓` 音量、`M` 静音、`R` 循环模式、`L` 喜欢，
以及搜完整版 / 搜 MV / 搜歌词等）。键位可自定义，本地与全局两套独立开关。

### 🌐 网页版：浏览器里直接听，iPhone 当 App 用

同一套渲染进程代码，另有一个**可在浏览器里跑的网页版**：

- 可部署到公网（Render / Docker 均有现成配置），iPhone 用 Safari「添加到主屏幕」就能当本地 App 用；
- 桌面版与网页版可互推歌单（桌面版本地 Dexie 存储，离线可用；启动时推一份到服务端）；
- 网页版浮层自带**可视化**：三档尺寸 + 全屏；
- 服务端内置插件中继与代理，避免海外 IP 触发平台风控。

### 🧩 其它

- **听歌识曲**（audd.io）、**歌词关联**（两首歌关联、共享/翻译歌词，LRU 缓存）；
- **本地音乐库**、**下载器**、**智能歌词**；
- **应用内更新** + **在线安装器**（约 2.3MB 的 stub 下载 payload 后解压安装）；
- **3 套自建主题包**：`wmp-metal`（WMP 深色金属 + 琥珀橙）、`itunes-aqua`（iTunes 浅色银白 + 蓝）、
  `midnight-vinyl`（近黑 + 暖金）。

### 🛠 工程

- **1256 个单元测试**（`node:test`），纯逻辑一律抽成零依赖模块，保证能被直接加载测试；
- **仓库约定自动校验**：三语 i18n key 必须一致、代码里引用的 key 必须存在、
  每个 `pure.ts` 必须零依赖且配有同名 `pure.test.ts`；
- 桌面端与网页端各自有部署前体检脚本。

---

## 插件仓库

### 👉 [baidudock/ElegantMusic](https://github.com/baidudock/ElegantMusic)

本仓库配套的插件仓库，收录了日常在用的音源与增强插件：

| 插件 | 说明 |
| --- | --- |
| 哔哩哔哩音乐 | B 站音乐搜索与播放 |
| 哔哩哔哩MV | B 站 MV 检索与下载 |
| 免费音乐聚合 | 多来源聚合的免费音乐源 |
| 热门歌单 | 网易热门歌单 |
| 把你的歌单带走 | 歌单迁移（作者 LengxiQwQ） |
| 酷狗音乐 | 酷狗搜索与播放 |
| 酷我音乐 | 酷我搜索与播放 |
| QQ音乐 | QQ 音乐榜单与热门歌单 |
| 音乐排行榜 | 各平台榜单分类浏览 |
| 歌词聚合 | 多来源歌词聚合 |

插件协议与安卓版完全相同，详见[插件开发文档](https://musicfree.catcat.work/plugin/introduction.html)，
也可参考[上游示例插件仓库](https://github.com/maotoumao/MusicFreePlugins)。

## 下载地址

- **本定制版**：见 [Releases](https://github.com/baidudock/ElegantMusicFreeDesktop/releases)，
  资产名为 `MusicFree-<版本>-win32-x64-portable.zip`（便携版，解压即用）；

  也可以走[在线安装器](https://github.com/baidudock/ElegantMusicFreeDesktop/releases)，安装时自动下载并解压。
- **上游版本**（不含本地定制）：[飞书云文档](https://r0rvr854dd1.feishu.cn/drive/folder/IrVEfD67KlWZGkdqwjecLHFNnBb?from=from_copylink)

## 主题包

主题包是界面视觉层（**不是插件**）：一个文件夹，里面放 `index.css` + `config.json`，
`index.css` 用 CSS 变量覆盖配色，`config.json` 里可以用 `iframes` 把任意网页作为动态背景。

```bash
themepacks/
└── wmp-metal/            # WMP 风格深色金属主题
    ├── config.json       # 必须：元信息 + iframe 映射
    ├── index.css         # 必须：CSS 变量覆盖 + 组件级覆盖
    ├── iframes/
    └── imgs/
```

变量清单、踩坑提醒与打包方法见 [`themepacks/README.md`](./themepacks/README.md)。

## 启动项目

```bash
git clone https://github.com/baidudock/ElegantMusicFreeDesktop.git
cd ElegantMusicFreeDesktop
npm install
npm start
```

构建 Windows 发行包（产物在 `out/MusicFree-win32-x64`）：

```bash
npm run package
```

### 发布新版本

本仓库用 GitHub Actions 自动发版，推 tag 即可：

1. 改 `package.json` 里的 `version`，提交并推送；
2. 打同名 tag 并推送；版本号直接取自 `package.json`，避免写死的示例过期：
   `TAG="mf-v$(node -p "require('./package.json').version")" && git tag "$TAG" && git push origin "$TAG"`。

> tag 带 `mf-` 前缀是为了不和上游的 `v1.0.0-beta.N` 撞车。

工作流会校验 tag 与 `package.json` 版本一致、构建 Windows 便携版、创建 GitHub Release
（资产名 `MusicFree-<版本>-win32-x64-portable.zip`），并自动更新 `release/version.json` ——
应用内「检查更新」读的就是这个文件。

开发相关的约定、架构说明与构建发布流程见仓库里的 [`CLAUDE.md`](./CLAUDE.md)。

