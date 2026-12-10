# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 这个仓库是什么

MusicFree Desktop 的**源码仓库**（Electron + React 18 + TypeScript）。
fork 自上游 `maotoumao/MusicFreeDesktop` v0.0.8，`origin` 指向 `baidudock/ElegantMusicDesktop`，
`maotoumao` 指向上游原始仓库（远端名不叫 `upstream`，见「版本控制约定」）。
在上游基础上加了 MV 播放/搜索、唱卡拉OK、歌曲信息编辑与时长校正、
播放队列定位到歌单、窗口置顶、窗口自由缩放、音乐可视化、歌单导入导出等本地定制功能。

- **改代码在这个仓库**，但**运行时不在**：用户实际在用的便携版是
  `release/portable`（含 `portable/userData` 用户数据）。
  两者之间靠 `npm run package` + `npm run deploy:portable` 同步，见下面「发布」。
- 代码在 `src/`。`release/` 是**入库的发布产物**（版本信息、精简便携版、在线安装器），
  不是构建缓存，见「发布」。
- 每个本地定制功能在 `docs/superpowers/specs/`（设计）与 `docs/superpowers/plans/`（实施）下
  有按日期命名的文档。改这些功能前先读对应 spec，别推翻已经确认过的取舍。
- `AGENTS.md` 是给其他 AI 编码代理（Codex / Cursor / OpenCode 等）的**自包含速查版**，
  覆盖常用命令、目录布局、代码风格、测试约定与关键约束摘要；深度架构文档仍以本文件为唯一权威版本。

## 常用命令

```bash
npm start                # electron-forge 开发模式
npm run dev              # 同上，带 --inspect-electron
npx tsc --noEmit         # 类型检查（package.json 里没有 typecheck 脚本）
npm run lint             # eslint ./src --fix
npm test                 # node:test，跑 src/**/*.test.ts
npm run verify:capture   # 起 Electron 实测三条音源路径的 captureStream 行为
npm run package          # 打包到 out/MusicFree-win32-x64（整包约 5 分钟，exe 160MB+）
```

测试约定：

- 测试文件与源码同目录，命名 `*.test.ts`；单跑一个文件：
  `node --test src/renderer/core/track-player/seek.test.ts`。
- 测试由 Node 直接剥离类型运行，**不经过 webpack / ts-node**，所以：
  - import 必须写扩展名（`from "./seek.ts"`），不能依赖目录解析；
  - 被测模块不能引用 `@/...`、`@shared/...` 别名，也不能依赖 Electron / 浏览器全局。
    需要单测的逻辑要抽成零依赖纯模块——`sheet-backup.ts` 就是为了能被 `node:test` 直接加载，
    刻意不 import 任何运行时依赖（只留 type-only import，编译后会被抹掉）。
  - 本机 Node 25 可直接跑；低于 22.18 的 Node 需要加 `--experimental-strip-types`。
- 没有测试覆盖 UI / IPC / 播放链路，这些只能 `npm start` 手动验证。

- 提交走 husky `pre-commit` → `npm run lint-staged`（对暂存文件跑 `npm run lint`，**会自动改代码**，
  改完要一并 `git add`）。提交信息用英文 Conventional Commits（前缀 `feat:` / `fix:` / `docs:` /
  `refactor:` / `chore:`），一件事一个 commit。
- `npm run package` 之前先 `npx tsc --noEmit`；webpack 用 `fork-ts-checker`，类型错误不一定会让打包失败。

### 发布到便携版

覆盖前先结束正在运行的 `MusicFree.exe`，否则 exe 被占用；
**从 `out/` 启动的实例更要先关掉** —— electron-forge 打包时要 `rmdir out\MusicFree-win32-x64`，
被占用会直接报 `EBUSY` 打包失败：

```bash
npx tsc --noEmit
npm run package
npm run deploy:portable            # 部署到 release/portable
```

`npm run deploy:portable`（`scripts/deploy-portable.js`）会 robocopy 覆盖 + 清掉多余语言包，
也可以传目标目录：`node scripts/deploy-portable.js "D:\path\to\MusicFree"`。

两个不能省的约束：

- **robocopy 绝不能加 `/MIR`** —— 会删掉 `portable/` 里的用户数据（插件、设置、歌单数据库）。
- **要清掉多余语言包**：electron 发行版自带 55 个 `.pak`，入库的便携版只留
  `en-GB / en-US / zh-CN / zh-TW` 四个，否则 git status 会一直挂着几十个未跟踪文件。
  部署脚本已经代劳。

### 发版（GitHub Actions 自动）

改 `package.json` 的 version → 提交 → 打**带 `mf-` 前缀**的 tag 推送：

```bash
git tag mf-v1.0.0-beta.6
git push origin mf-v1.0.0-beta.6
```

`.github/workflows/release.yml` 会依次：校验 tag 与 `package.json` 版本一致 → 构建 Windows 便携版 →
创建 GitHub Release → 更新 `release/version.json` 并回写 master。

**为什么 tag 带 `mf-` 前缀**：上游 `maotoumao/MusicFreeDesktop` 也在发 `v1.0.0-beta.N`，
同名 tag 会在 `git fetch --all --tags` 时撞车（`would clobber existing tag`）。
加 fork 专属前缀后两边永远不会撞。历史遗留的 `v1.0.0-beta.1` … `v1.0.0-beta.5`
仍是 `v` 前缀（已发布，下载链接不能改），所以**拉远端时不要加 `--tags`**：

```bash
git fetch --all          # ✅
git fetch --all --tags   # ❌ 会因为上游的 v1.0.0-beta.4 报错退出
```

### 版本控制约定

| 远端 | 指向 | 说明 |
| --- | --- | --- |
| `origin` | `baidudock/ElegantMusicDesktop` | 我们的 fork，发版目标 |
| `gitee` | `gastation/elegant-music-free-desktop` | 国内镜像 |
| `maotoumao` | `maotoumao/MusicFreeDesktop` | 上游，**只用来对照 v0.0.8 那个 tag** |

- **远端名不叫 `upstream`**：`gh` 会优先解析名为 `upstream` 的远端，
  叫这个名字会让 `gh release` 之类的命令默认打到上游仓库去。改成 `maotoumao` 之后就默认是 `origin` 了。
- `maotoumao` 设了 `tagOpt=--no-tags`：上游的 tag 不再自动进我们的仓库。
- 用 `gh` 时仍然建议显式写 `-R baidudock/ElegantMusicDesktop`，别依赖默认解析。

改这个 workflow 时有三个约束别破坏：

- **资产名必须匹配 `-win32-x64-portable.zip`**：`src/main/updater/parse.ts` 的 `assetKindPriority`
  按文件名里的 `-<平台token>-<类型>` 匹配资产，名字对不上，应用内就找不到可安装包。
- **`release/version.json` 必须跟着发版更新**：应用内「检查更新」读的是 master 分支上的 raw 文件
  （见 `appUpdateSources`），不同步的话更新检查永远停在旧版本。workflow 已自动处理。
- **只发便携版，不发 setup.exe**：安装版要 Inno Setup 的 AppId（上游的 secret，fork 里没有），
  而且 `canAutoInstall()` 本来就只对「打包 + Windows + 便携版」放行。

`.github/workflows/` 里另有三个**手动触发**的工作流，不在发版主链路：

- `build.yml`：构建 Windows 安装版（`release/build-windows.iss`），需要 secret `MYAPPID`，fork 里没有。
- `artifact-upload.yml` / `artifact-upload-gitcode.yml`：把指定 run 的产物转发到飞书 / GitCode，
  上传逻辑在 `scripts/feishu-upload.js`。

### 在线安装器（`release/installer/`）

`MusicFreeSetup-Online-<版本>.exe`（约 2.3MB）是在线安装器 stub：安装时从 GitHub Release 下载
`MusicFree-payload.7z`（约 66MB，未压缩约 296MB）再解压。完整构建步骤、裁剪规则、体积数据都在
`release/installer/README.md`，改之前先读。

- **AppId `{D1286FEF-7F3B-40BA-8881-36005EE2895E}` 永不改**：安装版升级识别靠它。
- payload 目录**必须排除 `portable/`**，否则安装版会触发便携重定向，Program Files 下无写权限。
- payload 从 `release/portable/` 组装；这是**故意入库**的精简便携版（`.gitignore` 对
  `release/portable/**` 开了例外），整理仓库时不要顺手删掉。

### 调试

```bash
MUSICFREE_DEBUG_PORT=9225 ./MusicFree.exe    # 开 CDP 远程调试端口（Windows 下直接设环境变量）
# http://127.0.0.1:9225/json/list 拿 target，再用 ws 连过去 Runtime.evaluate
```

开关在 `src/main/index.ts`（读 `process.env.MUSICFREE_DEBUG_PORT` → `remote-debugging-port`）。

## 架构总览

### 四类渲染进程 + 三个 webworker

`forge.config.ts` 定义了多个 entry point，各自是独立的 webpack bundle 和 preload：

| entry | 源码目录 | preload |
| --- | --- | --- |
| `main_window` | `src/renderer/` | `src/preload/index.ts` |
| `lrc_window` | `src/renderer-lrc/` | `src/preload/extension.ts` |
| `minimode_window` | `src/renderer-minimode/` | `src/preload/extension.ts` |
| `visualization_window` | `src/renderer-visualization/` | `src/preload/visualization.ts` |

webworker：`downloader`、`local_file_watcher`、`db`（`db` 是**孤儿 entry**，源码里零引用）。

preload 分两层：`src/preload/common-preload.ts`（i18n / global-context / themepack / app-config / utils /
window-drag / window-resize，lrc 和 minimode 窗口也用）＋ 主窗口独有的 service-manager / plugin-manager /
message-bus / short-cut。可视化窗口的 preload 单独写（`src/preload/visualization.ts`），是**唯一显式声明
并关闭 Node 集成**的窗口（`nodeIntegration: false` + `contextIsolation: true`）；主 / 歌词 / 迷你三窗口
的 `contextIsolation` 同样是 `true`（Electron 12+ 默认值，2026-12-05 起也已显式写出），差别在
`nodeIntegration: true` 与 `webSecurity: false`。所有窗口的 `sandbox` 仍是 `false` ——
preload bundle 里被 `@vercel/webpack-asset-relocator-loader` 注入了 `__dirname`，沙箱化的 preload
取不到 `__dirname` 会加载失败（窗口白屏），详见 `window-manager/index.ts` 创建可视化窗口处的注释
与 `docs/superpowers/specs/2026-12-05-context-isolation-assessment.md`。

### 主进程侧

`src/main/index.ts` 只做装配：global-context / i18n / AppConfig → `updater` / `PluginManager` /
`TrayManager` / `WindowDrag` / `WindowResize` / `shortCut` → message-bus → 显示主窗口。其余在子目录：

- `window-manager/` — 主窗口、桌面歌词、迷你模式、可视化窗口的创建、位置记忆与播放状态同步。
- `tray-manager/` — 托盘菜单 / macOS 应用菜单；Windows 任务栏缩略图走 `src/common/thumb-bar-util.ts` +
  `src/main/native_modules/TaskbarThumbnailManager/*.node`（`@native/` 别名，唯一真正手写的原生模块）。
- `deep-link/` — 处理 `musicfree://install?plugin=<url,...>`（批量安装插件）；命令行参数和 macOS
  `open-url` 都走这里（`handleBareUrl` 是本地文件入口，目前定义了但没接上）。
- `updater/` — 应用内更新：选择 Release 资产（`parse.ts`）、下载与解压（`extract.ts`）、生成安装脚本
  （`install-script.ts`），更新前备份 `config.json` / databases / plugins / themepacks 等。

### shared 模块的 IPC 模式

`src/shared/<module>/` 下每个模块固定三个文件，**没有中央注册表，全靠约定**：

- `main.ts` — 单例 class，导出 `setup()`，在里面注册 `ipcMain.handle/on`。在 `src/main/index.ts` 里统一装配。
- `preload.ts` — `contextBridge.exposeInMainWorld("@shared/<module>", mod)`。
- `renderer.ts` — 从 `window["@shared/<module>"]` 取出来，包成带本地缓存 + 订阅回调的友好 API。

现有模块：`app-config`、`database`(死代码)、`global-context`、`i18n`、`logger`、`message-bus`、
`plugin-manager`、`service-manager`、`short-cut`、`themepack`、`utils`、`window-drag`、`window-resize`。

### 渲染进程状态

**不是 zustand 也不是 redux**，是自研的 `src/common/store.ts`：`Store<T>` 提供
`getValue` / `setValue`（可传值或 updater）/ `onValueChange`，配套的 `StateMapper` 驱动
`useValue()` hook（内部 useState + 订阅者集合）。用 `useStore(store)` 拿到 `[value, setValue]`。

store 按领域就近存放：

- `src/renderer/core/track-player/store.ts` — 队列、当前歌曲、歌词、循环模式、进度、播放状态、音量、倍速、音质。
- `src/renderer/core/music-sheet/frontend/index.ts` — 歌单、收藏歌单（`backend/index.ts` 只负责 Dexie 读写）。
- `src/renderer/core/music-mv/index.ts` — MV 绑定；`src/renderer/core/local-music/store.ts` — 本地音乐。

`src/renderer/core/track-player/index.ts` 是基于 EventEmitter 的**命令式**播放器控制器
（事件名在 `enum.ts` 的 `PlayerEvents`），组件既读 store 也调它。

`src/renderer/core/` 下的其余模块：`music-meta`（歌曲信息覆盖）、`music-duration`（实测时长校正）、
`music-locate`（播放队列/播放条定位到歌单，见 `use-locate-music-in-sheet.ts`）、`recently-playlist`（最近播放）、
`downloader`、`smart-lyric`（歌词搜索与滚动）、`link-lyric`（把两首歌关联起来、共享/翻译歌词，LRU 缓存）、
`audio-recognition`（听歌识曲，走 audd.io）、`backup-resume`（歌单备份与恢复）、
`visualization`（主窗口侧音频分析，有单测）、`karaoke`（本地新增）。

启动顺序在 `src/renderer/document/bootstrap.ts`：
`AppConfig.setup()` + `PluginManager.setup()`（并行）→ 歌单 / 播放器 / meta / MV / 时长（并行）→
i18n → 快捷键 → 拖放处理 → 设备变化 → 本地音乐 → 下载器 → 最近播放 → `ServiceManager.setup()`。
同一文件里还注册了 message-bus 命令（`SkipToNext` / `TogglePlayerState` / `SeekForward` …）与
播放器状态 → message-bus 的单向同步。

### 快捷键

本地快捷键与全局快捷键并存，共用一张命令表：

- 本地：渲染进程 `hotkeys-js`（`src/shared/short-cut/renderer.ts`），受 `shortCut.enableLocal` 总开关控制。
  `hotkeys.filter` 默认跳过 INPUT / TEXTAREA / SELECT，只有 `data-capture="true"` 的输入框例外。
- 全局：主进程 `globalShortcut`（`src/shared/short-cut/main.ts`），受 `shortCut.enableGlobal` 控制。

新增一个快捷键要动五处：`src/types/app-config.d.ts`（`shortCut.shortcuts` 联合类型）、
`src/common/constant.ts`（`shortCutKeys` + `shortCutKeysCommands`）、`src/shared/message-bus/type.d.ts`
（`ICommand`）、`src/renderer/document/bootstrap.ts`（`onCommand` 处理）、
`src/shared/app-config/default-app-config.ts`（默认键位，可不加）。
另外 `res/lang/{zh-CN,en-US,zh-TW}.json` 的 `settings.short_cut.<key>` 也要补 —— 设置页按
`shortCutKeys.map(...)` + `t(\`settings.short_cut.${it}\`)` 自动渲染，命令表加了新项就会去找对应文案。

共 22 条命令。默认键位（`default-app-config.ts`）：`Space` 播放/暂停、`Left`/`Right` 快退/快进 5 秒、
`Ctrl+Left`/`Ctrl+Right` 快退/快进 30 秒、`Up`/`Down` 上一首/下一首、`Ctrl+Up`/`Ctrl+Down` 音量、
`M` 静音、`R` 循环模式、`L` 喜欢、`Ctrl+D` 歌曲详情、`Ctrl+F` 搜完整版、`Ctrl+M` 搜 MV、`Ctrl+L` 搜歌词。
播放队列 / 迷你模式 / 智能歌词 / 听歌识曲**不预置默认键**，全局快捷键一律不预置。

**默认键位对老用户也生效**：`loadConfig` 是浅合并，`shortCut.shortcuts` 整个对象被用户配置覆盖，
所以 `ShortCut.setup()` 会对「用户配置里没出现过的键」回退到默认配置（出现过的键以用户配置为准，
显式清空的 `null` 保持清空）。补上的默认键位会一次性写回用户配置，设置页才能显示出来。

### 插件系统

插件 **不是** vm 沙箱也不是 worker，而是 `new Function(...)` 包装执行
（`src/shared/plugin-manager/main/plugin.ts`）。传给插件的 `require` 是个假的 packages 表：
cheerio、crypto-js、axios、dayjs、big-integer、qs、he、webdav，外加 `musicfree/storage` polyfill；
另有 `env`（`getUserVariables` / os / appVersion / lang）、`module`、`exports`、`console`、`process`。
插件唯一标识 = 源码的 sha256。

关键文件：

- `src/types/plugin.d.ts` — `IPluginDefine`（方法全可选）、`IPluginInstanceMethods`、`IPluginDelegate`。
- `src/shared/plugin-manager/main/plugin-methods.ts` — `PluginMethods` 类，实现每个插件方法，
  包含兜底、重试、`resetMediaItem()` 归一化。
- `src/shared/plugin-manager/main/index.ts` — 从 `userData/musicfree-plugins/*.js` 加载，
  支持从远程 URL / 本地 `.js` / `.json` 订阅列表安装，chokidar 监听热重载（**仅开发模式**，300ms 防抖）。

**加插件方法要同时改三处**：`src/types/plugin.d.ts`、`plugin-methods.ts`、插件自身。
主进程包装层 `plugin-methods.ts` 的参数是**按位置透传**的，加参数时注意对应关系。

### 主题包（themepack）

界面的视觉层由**主题包**负责，不是插件（插件只取音乐数据）。主题包 = 一层 CSS 覆盖 + 可选 iframe 动态背景。

仓库里现成三套：`themepacks/wmp-metal`（WMP 深色金属 + 琥珀橙）、
`themepacks/itunes-aqua`（iTunes 浅色银白 + 蓝）、`themepacks/midnight-vinyl`（近黑 + 暖金）。
完整说明见 `themepacks/README.md`（变量清单、打包方法、三个必踩的坑）。

- 源码在 `themepacks/`，运行时在 `portable/userData/musicfree-themepacks/<名字>/`，**两边要手动同步**。
- **本版本的变量体系是 camelCase**（`--primaryColor` / `--backgroundColor` / `--listHoverColor` …，共 20 个，
  见 `src/renderer/document/styles/variables.scss`），**不是**社区新版主题市场那套 `--color-bg-base` kebab-case，
  照抄社区主题会一条都不生效。
- 主题 CSS 注入到 `<head>` 里的 `<style id="themepack-node">`（`src/shared/themepack/preload.ts`），
  而 webpack 样式是运行时注入的、**顺序更靠后** —— 所以变量层必须写 `html:root`（特异性 (0,1,1)）
  而不是 `:root`（(0,1,0)），否则会被应用自己的 `:root` 覆盖回去。
- 应用有一条全局 `iframe { position: absolute; top: 0; ... }`，iframe 定位时**必须显式写 `top: auto`**，
  否则 `top` 和 `bottom` 同时存在会让元素跑到容器顶部。
- 打包版**没有主题热重载**，改完 `index.css` / iframe 必须重启应用。
- `.mftheme` 就是 zip，根目录直接放 `config.json` + `index.css`（多一层目录会认不出来）。
- 主题包里的频谱是**假波形**（正弦叠加驱动，不接真实音频）；真实音频可视化是另一套方案，
  见 `docs/superpowers/specs/2026-11-15-visualization-design.md`。

### 可视化（Visualizations）

跟随音乐真实起伏的可视化效果，WMP 官方那三组：条形与波浪（bars / oscilloscope / spectrum）、
魔幻（particle / geometry / fluid）、其他（battery / fireworks）。

- **独立窗口承载**：新增 renderer entry `visualization_window`（`src/renderer-visualization/`），
  无边框、透明、置顶、固定 480×300，**纯被动**——只有一块 canvas，没有任何交互控件
  （无边框窗口的拖拽是全窗口生效的，常驻控件会和拖拽抢鼠标事件）。
- **音频采集在主窗口**：`audio.captureStream()` → `AudioContext` → `AnalyserNode`。
  采集策略 A→B：A 是 captureStream（不介入播放链路）；B 只在元素是同源 `blob:` 时才用
  `createMediaElementSource`，**跨域走 B 会让整个播放器静音**，所以非 blob 直接判定不可用。
  分析用的 `AudioContext` 不接 `destination`（只做分析，不影响出声）。
- **绝不碰主播放器的音频路径**：不给 `<audio>` 加 `crossOrigin` 属性、不动
  `applyEffectiveVolume` 的「全局音量 × 本地增益」模型。跨域直链只能明确降级
  （窗口显示「此音源无法可视化」），不能为了可视化让音源播不出来。
- **pull 模型传帧**：可视化窗口用自己的 rAF 每帧向主窗口要数据（message-bus 的 MessagePort
  直连）。主窗口最小化时它的 rAF 会被节流到约 1fps，但 IPC 回调不受影响——
  若由主窗口推帧，恰好会在用户最想看可视化的时候冻住。
- **配色跟随主题**：主窗口读 CSS 变量（`--primaryColor` 等）后经 appState 的 `themeColors`
  同步给可视化窗口；主题切换由 `MutationObserver` 观察 `#themepack-node` 感知。
- **8 个效果共用同一套引擎与同一份 `IAudioFrame`**（`src/renderer-visualization/core/`），
  新增第 9 个效果只能改一个效果文件 + `effects/index.ts` 一行。
- 主窗口侧的分析器在 `src/renderer/core/visualization/`（对数频段映射、节拍检测、主题色解析），
  是仓库里单测覆盖最完整的一块。
- 可视化窗口的渲染进程比主窗口更严格：`nodeIntegration: false` + 显式
  `contextIsolation: true`（三窗口默认也已隔离，差别在 Node 集成与 `webSecurity: false`），
  为此单独写了 `src/preload/visualization.ts`（不含需要 Node 文件系统的模块）。
  **`sandbox` 只能保持 `false`**：preload bundle 被 asset-relocator 注入了 `__dirname`，
  沙箱化 preload 没有 `__dirname` 会白屏；真正修它要动 webpack.rules 排除 `.js`，
  会波及 better-sqlite3 / sharp 等原生模块加载，代价更大（详见 `window-manager/index.ts`）。
- 配置项：`visualization.enabled`（开关）、`visualization.effect`（效果 id 或 `random`）。
  随机轮换在可视化窗口内闭环（它订阅 `musicItem` 自行换效果），不与主窗口共享注册表。
- 验证：`npm run verify:capture` 实测三条音源路径的 captureStream 行为；
  `npm test` 跑对数频谱映射、节拍检测、分析器策略、主题色解析的单测。

### 持久化：两处活的，一处是死的

| 层 | 位置 | 归属 | 内容 |
| --- | --- | --- | --- |
| IndexedDB（Dexie） | `src/renderer/core/db/music-sheet-db.ts`（库 `musicSheetDB`） | 渲染进程 | `sheets`、`musicStore`、`localMusicStore`、`musicMeta`、`musicMv`、`musicDuration`（版本 1.4） |
| IndexedDB（Dexie） | `src/renderer/utils/user-perference.ts`（库 `userPerferenceDB`） | 渲染进程 | 大对象走 `perference` 表；小值走 localStorage |
| JSON 配置 | `userData/config.json`（`src/shared/app-config/`） | 主进程 | 扁平键、插件元信息、窗口位置 |
| SQLite（better-sqlite3） | `src/shared/database/`、`src/webworkers/db-worker/` | — | **死代码**，全仓库零引用 `@shared/database` |

- 加 Dexie 表要在 `music-sheet-db.ts` 里**递增版本号**（现有 1.1 → 1.4，每版都重写全量 stores）。
- `socket.io` 是**未使用的依赖**（源码里零引用）。
- `better-sqlite3` / `sharp` 在 `forge.config.ts` 里设了 `rebuildConfig.onlyModules: []`，
  跳过原生模块重编译，直接用预编译的 `.node`。

### 多窗口通信

`src/shared/message-bus/`，基于 `MessageChannelMain` 的 MessagePort：主进程为每个扩展窗口建一对 port，
`port1` 通过 `postMessage("port", {type:"mount"})` 交给主窗口，`port2` 交给扩展窗口。
扩展窗口 → 主窗口的命令（`TogglePlayerState`、`SkipToNext`、`Navigate`…）定义在
`src/shared/message-bus/type.d.ts`；主进程状态镜像在 `message-bus/main.ts` 的 `appState`。

### 播放链路

`src/renderer/core/track-player/controller/audio-controller.ts` — 纯 `HTMLAudioElement`，
`.m4s`/HLS 走 `hls.js`。

媒体 URL 来自插件：`PluginManager.callPluginDelegateMethod({platform, hash}, "getMediaSource", item, quality)`
→ IPC → `PluginMethods.getMediaSource` → `plugin.instance.getMediaSource`。
带 header 的音源经 `ServiceManager.RequestForwarderService.forwardRequest`（fork 出的子进程）转发，
兜底是 `encodeUrlHeaders`（`src/common/normalize-util.ts`）。

### 歌单导出 / 导入

侧边栏「我的歌单」可以把单张或全部歌单导出成 `{ musicSheets: [...] }` 的 JSON，也能从该文件导入。
格式就是应用自己的备份格式，`backup-resume` 读得懂。

- `src/renderer/core/music-sheet/common/export-util.ts` — 导出清洗：剔除查不到详情的失效歌曲
  （序列化后是 `null`，回导时会让整张歌单的歌曲被静默丢弃）、去掉内部引用符号 `musicRefSymbol`、
  生成安全文件名。
- `src/renderer/core/music-sheet/common/sheet-backup.ts` — 解析：兼容 UTF-8 BOM，结构不对一律抛
  `InvalidSheetBackupError`，UI 据此提示「不是有效的歌单备份文件」而不是数据库错误。
  这个文件**刻意零运行时依赖**，方便 `node:test` 直接加载。
- 侧边栏导入**永远按追加模式**（`overwrite=false`），不受设置页 `backup.resumeBehavior` 影响；
  只有设置页的「备份恢复」才按用户选择覆盖或追加。

### 本地定制功能（上游没有的）

| 功能 | 主要文件 |
| --- | --- |
| MV 播放 / 搜索（bilibili-mv 插件） | `src/renderer/core/music-mv/index.ts`、`components/Modal/templates/MusicVideoSearch/`、`components/Modal/templates/MVPlayer/` |
| 唱卡拉OK（逐字歌词 + 打分 + 双轨混音） | `src/renderer/core/karaoke/{recorder,scorer,mixer,instrumental}.ts`、`src/renderer/utils/word-lyric.ts`、`components/Modal/templates/Karaoke/` |
| 歌曲信息编辑 / 时长校正 | `src/renderer/core/music-meta/index.ts`、`src/renderer/core/music-duration/`、`musicDuration` 表 |
| 播放队列 / 播放条定位到歌单 | `src/renderer/core/music-locate/`（`use-locate-music-in-sheet.ts`）、`components/Panel/templates/PlayList/index.tsx`、`components/MusicBar/widgets/Controller/index.tsx` |
| 歌单导出 / 导入 JSON | `src/renderer/core/music-sheet/common/{export-util,sheet-backup}.ts`、`SideBar/widgets/MySheets/index.tsx` |
| 方向键 / 自定义快捷键 | `src/shared/short-cut/`、`src/common/constant.ts`、`src/renderer/document/bootstrap.ts` |
| 窗口置顶 | `src/shared/app-config/` 的 `normal.alwaysOnTop` |
| 窗口自由缩放（自绘感应条） | `src/common/window-resize-util.ts`、`src/shared/window-resize/`、`components/WindowResize/` |
| 桌面歌词 / 迷你模式 | `src/renderer-lrc/`、`src/renderer-minimode/`；迷你模式入口在顶部标题栏与歌词面板右上角 |
| 音乐可视化 | `src/renderer-visualization/`、`src/renderer/core/visualization/`、`src/preload/visualization.ts` |
| 在线安装器 | `release/installer/`（stub + 构建说明） |

## 几个容易踩的点

- **无边框窗口缩放**：Windows 上 `frame:false` 没有系统缩放边框，所以自己画了 8 条感应条
  （`calculateResizeBounds()` 纯函数在 `src/common/window-resize-util.ts`，IPC 在 `src/shared/window-resize/main.ts`，
  最小尺寸 400×320 在 `src/common/constant.ts` 的 `mainWindowMinSize`）。
  坐标系是「渲染进程 CSS px == Electron DIP == Win32 逻辑 px」，用 `e.screenX` 做位移、
  `win.getBounds()` 拿边界，同一体系不换算。感应条必须 `position: fixed` + `z-index: 999999` +
  `-webkit-app-region: no-drag`，按下时 `setPointerCapture`，否则鼠标拖出窗口事件就断了。
  再加一条缩放方向要改 `IResizeDirection` + `calculateResizeBounds` + 组件里的 `directions` 数组 + SCSS。
- **混音不污染全局音量**：`audio-controller` 把音量拆成「全局音量 × 本地增益」两个因子。
  `onvolumechange` 只在音量被**外部**改掉时才上报，内部改的（混音推子）一律忽略，
  否则会把增益写进用户偏好。
- **伴奏轨有响度补偿**：`mixer.ts` 里给伴奏乘 `ACCOMPANIMENT_BOOST`，否则伴奏拉满也只有原唱那么响。
  伴奏轨电平依赖全局音量，全局音量变了要重算。
- **双轨会各自漂移**：`mixer.ts` 每 500ms 比一次进度，偏差 > 0.4s 重新对齐（MV 播放器同一思路）。
- **逐字歌词是「有则用真、无则伪造」**：插件拿不到词级时间戳就按行内字数均分生成伪逐字，扫光效果照样有。
  公开接口目前基本不给真逐字（网易云 klyric、QQ qrc 要登录，酷狗 KRC 是加密格式），所以伪逐字是常态。
- **伴奏候选靠挨个问插件**：伴奏本身是另一首歌，KTV 界面挨个问支持 `getMusicInstrumentals` 的插件，
  合并去重后让人挑；候选带 `isKaraoke`（伴唱轨）与 `hasMv`（带画面）两个标记，排序时优先。
- **浮层别只调 z-index，先看层叠上下文**：主题包会给 `.body-container` 设 `z-index`
  （自建的 `wmp-metal` / `itunes-aqua` / `midnight-vinyl` 都是 `z-index: 1`），
  这会让它形成**独立的层叠上下文**，里面的 `z-index` 只在内部比较——
  跟根层级的弹窗（`Modal`，挂在 `#root` 下）根本不在一个坐标系里，光调数值永远压不过弹窗。
  侧滑面板（`src/renderer/components/Panel`）因此统一用 React portal 挂到 `document.body`，
  再用 `position: fixed` + `top: var(--appHeaderHeight)` / `bottom: var(--appMusicBarHeight)`
  复刻原来相对 `.body-container` 的遮罩范围（标题栏与底部播放条保持可见可用）。
  改面板的渲染位置时务必保留这个 portal。
- **单测模块不能有别名依赖**：`npm test` 走的是 Node 原生类型剥离，`@/`、`@shared/`、`@renderer/`
  一律解析不了。要测逻辑就抽纯模块，测试里 import 带 `.ts` 扩展名。
- **`release/portable/` 入库是有意的**：`.gitignore` 专门为它开了例外，在线安装器的 payload 从它组装。
  不要把它当构建产物清理掉，也不要 `git rm -r`。
- **侧边栏导入不覆盖**：导入永远追加；只有设置页的备份恢复会按 `backup.resumeBehavior` 覆盖。

## 约定

- 浮层层级数值集中在 `src/common/constant.ts` 的 `zIndexLevels`，与各组件 SCSS 里的 `z-index` 要两边同步。
- 播放队列面板（`Panel/templates/PlayList`）的层级**高于所有操作弹窗**：点击播放列表时它优先显示，
  背景弹窗保留（不自动关闭）。
- 新增文案要同时补 `res/lang/zh-CN.json`、`en-US.json`、`zh-TW.json` 三个文件。
- 配置项键名**扁平**：`normal.alwaysOnTop` 这种写法直接写在 `config.json` 顶层，不要嵌套。
- 仓库里的 `plugins/` 只是副本，运行时用的是便携版的 `portable/userData/musicfree-plugins/`，
  **改插件时两边同步**。
- 仓库里的 `themepacks/` 同样只是副本，运行时是便携版的 `portable/userData/musicfree-themepacks/`，
  **改主题时两边同步**（改完还要重启应用）。
- 插件文件在运行时会热重载（仅开发模式），改完刷新页面即可生效。
- 便携版的 `portable/userData` 在 OneDrive 同步目录下，直接改里面的 JSON 偶发读不出来（占位文件状态），
  要改先 hydrate 到本地再编辑。
- 改本地定制功能前先看 `docs/superpowers/specs/` 下对应设计文档；新功能先写设计再动代码，
  现有功能都留了记录。
