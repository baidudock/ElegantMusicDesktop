# AGENTS.md

MusicFree Desktop —— Electron + React 18 + TypeScript 的插件化音乐播放器。
本文件是给所有 AI 编码代理（Codex / Cursor / OpenCode / Claude Code 等）的**自包含速查版**；
**深度架构文档以 [`CLAUDE.md`](./CLAUDE.md) 为唯一权威版本**，动架构前请通读对应章节。

仓库是上游 `maotoumao/MusicFreeDesktop` v0.0.8 的本地定制 fork（`origin` → `baidudock/ElegantMusicDesktop`），
在上游基础上加了 MV 播放/搜索、唱卡拉OK、歌曲信息编辑与时长校正、播放队列定位到歌单、窗口置顶与自由缩放、
音乐可视化、歌单导入导出等定制功能。

> 源码在 `src/`，但**运行时不在仓库里**：用户实际使用便携版
> `release/portable`（含 `portable/userData` 用户数据）。
> 改完代码必须走「部署到便携版」才能生效。

## Setup commands

- Install deps: `npm install`
- Start dev:    `npm start`（`npm run dev` 额外带 `--inspect-electron`）
- Build:        `npm run package` → `out/MusicFree-win32-x64`（约 5 分钟，exe 160MB+）
- Test:         `npm test`（`node:test`，无需构建）
- Lint:         `npm run lint`（`eslint ./src --fix`，**会自动改代码**）
- Typecheck:    `npx tsc --noEmit`（package.json 里没有 typecheck 脚本）
- Conventions:  `npm run verify:conventions`（三语 key 一致性 + pure 模块零依赖检查）
- Desktop smoke:`npm run verify:desktop`（CDP 连桌面版跑真实鼠标交互，需先 package+deploy）

## 部署到便携版

> **本项目的核心工作流：所有功能改动原则上先改「用户正在使用的便携版」**（`release/portable`），
> 这样才能真机验证。只改源码不部署 = 用户跑的还是旧代码，改动效果是「未验证的未知数」。
> 固定顺序：**源码 → `npm run package` → `deploy:portable` → 真机验收**。
>
> - 覆盖前先结束正在运行的 `MusicFree.exe`，否则 exe 被占用会导致失败
> - **先打包再关进程**，让用户多听一会儿歌；打包约 6 分钟，**用后台任务跑**，别阻塞对话
> - 打包环境注意清掉 `ELECTRON_RUN_AS_NODE` / `NODE_OPTIONS`：
>   `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_OPTIONS="--max-old-space-size=6144" npm run package`

覆盖前先结束正在运行的 `MusicFree.exe`，否则 exe 被占用会导致失败；
**从 `out/` 启动的实例必须先关掉** —— 打包要 `rmdir out\MusicFree-win32-x64`，被占用直接报 `EBUSY`：

```bash
npx tsc --noEmit
npm run package
npm run deploy:portable            # 部署到 release/portable，可传目标目录作参数
```

`npm run deploy:portable`（`scripts/deploy-portable.js`）= robocopy 覆盖 + 清掉多余语言包。

**robocopy 绝不能加 `/MIR`** —— 会删掉 `portable/` 里的用户数据（插件、设置、歌单数据库）。
另外 electron 发行版自带 55 个语言包，入库的便携版只留 `en-GB / en-US / zh-CN / zh-TW` 四个。

## Project layout

- `src/main/` — Electron 主进程：窗口管理、托盘、深链、应用内更新器、插件管理
- `src/renderer/` — 主窗口 React 界面（四个渲染进程中最大的一个）
- `src/renderer-lrc/` `src/renderer-minimode/` `src/renderer-visualization/` — 桌面歌词 / 迷你模式 / 可视化窗口
- `src/preload/` — 各渲染进程的 contextBridge 桥接层
- `src/shared/` — 主进程与渲染进程共用模块（app-config / plugin-manager / message-bus / short-cut / themepack …）
- `src/webworkers/` — downloader / local_file_watcher worker（`db` worker 是孤儿 entry，零引用）
- `src/common/` `src/types/` `src/hooks/` — 公共工具、类型声明、React hooks
- `config/` — webpack 配置（main / renderer / plugins / rules）
- `scripts/` — 构建与上传脚本（`verify-visualization-capture.js`、`deploy-portable.js`、`feishu-upload.js`）
- `res/lang/` — i18n 资源：`zh-CN.json` / `en-US.json` / `zh-TW.json`
- `plugins/` `themepacks/` — 插件与主题包的**仓库副本**，运行时用便携版 `portable/userData/` 下的，改动要两边同步
- `release/` — **入库的发布产物**（版本信息、精简便携版、在线安装器），不是构建缓存
- `docs/superpowers/specs/` `docs/superpowers/plans/` — 本地定制功能的设计与实施文档（按日期命名）

## Code style

- ESLint 9 flat config：`eslint.config.mjs`，TypeScript + `@stylistic` 插件
- 硬性格式：4 空格缩进、双引号、分号、多行末尾逗号、1tbs 大括号风格
- `import/no-duplicates`、`import/no-self-import` 是 error；`no-console` 是 warn（`src/main/` 与 `scripts/` 例外）
- TypeScript：`noImplicitAny: true`、`noEmit: true`；路径别名 `@/*` `@main/*` `@shared/*` `@native/*` `@renderer*/`
- 浮层层级数值集中在 `src/common/constant.ts` 的 `zIndexLevels`，改组件时两边同步
- 新增文案必须同时补 `res/lang/zh-CN.json`、`en-US.json`、`zh-TW.json` 三个文件
- 配置项键名**扁平**（如 `normal.alwaysOnTop` 直接写在 `config.json` 顶层）

## Testing instructions

- 单测用 node:test，测试文件与源码同目录 `*.test.ts`；`npm test` 跑全部，单跑一个：
  `node --test src/renderer/core/track-player/seek.test.ts`
- 测试由 Node 直接剥离类型运行，**不经过 webpack / ts-node**，因此：
  - import 必须写扩展名（`from "./seek.ts"`），不能依赖目录解析
  - 被测模块不能引用 `@/...`、`@shared/...` 别名，也不能依赖 Electron / 浏览器全局
  - 需要单测的逻辑要抽成零依赖纯模块（`sheet-backup.ts` 就是为此刻意不 import 任何运行时依赖）
  - 本机 Node 25 可直接跑；低于 22.18 的 Node 需要加 `--experimental-strip-types`
- 覆盖范围仅限纯逻辑（歌单备份解析、播放器 seek、可视化频谱/节拍/主题色）；
  **UI / IPC / 播放链路无测试**，只能 `npm start` 手动验证
- 提交前跑 `npx tsc --noEmit`：webpack 用 `fork-ts-checker`，类型错误不一定会让打包失败
- **加新功能时的防回归三层防线**（详见 `docs/architecture/feature-guardrails.md`）：
  1. 判定逻辑下沉到零依赖纯模块 `xxx.pure.ts` + 同名 `xxx.pure.test.ts`
  2. `npm run verify:conventions` —— 机械检查三语 key 一致、pure 模块零依赖
  3. `npm run verify:desktop` —— CDP 连桌面版跑真实鼠标交互
  单元测试管不到 UI / IPC / 播放链路，改共享组件（`MusicList`/`Header`/`Panel`）后务必跑第 3 条
- **搜索词清洗**（详见 `docs/architecture/search-query-cleaning.md`，
  盲区另见 `docs/architecture/search-query-cleaning-gaps.md`）：
  改搜索 / 歌词搜索 / MV 匹配前先读——「歌手名不能剥」「裸露词不剥」等
  反直觉结论是实测得出的，别顺手改坏
- **在自动化环境里跑桌面版前，先清掉 `ELECTRON_RUN_AS_NODE`**：某些宿主（如自动化工具链）
  会往进程环境里注入 `ELECTRON_RUN_AS_NODE=1` 与 `NODE_OPTIONS`，让 `electron.exe`
  退化成纯 Node 运行时 —— `require("electron")` 返回 `undefined`，主进程连
  `app.whenReady()` 都到不了，表现为「启动即退、退出码 0、一行日志都没有」，
  极易被误判成代码回归。启动前清掉即可：
  `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run verify:desktop`

### ⭐ 完工判据（2026-12-28 用户约定，最高优先级）

> **本项目每次功能更新，一定核验所有功能正常后才算完工。**

「所有功能正常」不是「我改的那块能跑」，而是**全量核验通过**。判定如下：

| 层 | 命令 | 通过标准 |
| --- | --- | --- |
| 静态 | `npx tsc --noEmit` · `npm test` · `npm run verify:conventions` · `npx eslint ./src --no-fix` | 0 错 / fail 0 且 cancelled 0 / 通过 / 0 error |
| 产物 | `npm run package` → `npm run deploy:portable` | 产物与便携版逐字节一致；userData 完好 |
| 真机 | `npm run verify:<x>`（`package.json` 现有 **44 个**验收脚本） | 全绿 |

执行规则：

1. **改动触及哪一层，就至少跑完那一层的全部脚本**，并回归受影响模块的既有脚本；
2. 验收脚本报错时**先判「本次改动是否触及该链路」**再分回归 vs 环境
   （本机智能分流代理会让 `verify:plugin-supply-chain` 的 https 源超时 —— 见 PITFALLS B72）；
3. **不允许「跑一个就算过」** —— 只跑改动相关的脚本而跳过的，等于没验收；
4. 验收脚本跑完**必须收尾**：`conn.ws.close()` + `H.killTree(child)`，
   否则残留实例会让下次验收启动即挂起（PITFALLS B71）；
5. 真机脚本**串行跑**，不要并行（共用调试端口，且批量并发会产生假阴性）；
6. **没跑完核验就不算完工**，也就不能提交、发版或宣告「已完成」。

> 这条约定是针对「判定逻辑散在 UI 层导致误伤」「改了 A 坏了 B」这类反复出现的事故定的：
> 本项目已多次因只验证改动点而漏掉连带回归（见 `docs/architecture/feature-guardrails.md`）。

## Commit & PR conventions

- 分支从 `master` 切出，不直接推 master
- 提交信息用 Conventional Commits 前缀（`feat:` / `fix:` / `docs:` / `refactor:` / `chore:`），一件事一个 commit
- 提交走 husky `pre-commit` → `npm run lint-staged`（对暂存文件跑 lint，**会自动改代码**，改完要一并 `git add`）
- 发版：改 `package.json` 的 version → 提交 → 打 `mf-v<版本号>` 前缀的 tag 推送
  （`git tag mf-v1.0.0-beta.6 && git push origin mf-v1.0.0-beta.6`），
  `.github/workflows/release.yml` 自动构建发布
  - **tag 必须带 `mf-` 前缀**：上游也在发 `v1.0.0-beta.N`，同名 tag 会让
    `git fetch --all --tags` 撞车报错
  - 拉远端用 `git fetch --all`，**不要加 `--tags`**。
    根因不是「有某一个 tag 撞名」，而是：隐私净化重写过上游历史 → 上游 commit
    的 SHA 全变了 → **12 个 tag 名（`test0.0.4`、`v0.0.2`~`v0.0.8`、
    `v1.0.0-beta.1`~`.4`）在本地与上游指向不同 commit**，`--tags` 必然报
    `would clobber existing tag`。这 12 个里只有 `v1.0.0-beta.4` 同时挂着我们的
    Release，不能删；其余 11 个（`test0.0.4`、`v0.0.2`~`v0.0.8`、
    `v1.0.0-beta.1`~`.3`）是纯上游镜像，本仓无对应 Release。
  - 已知现象：本地 `v0.0.8` 会在「我们的 99debe98」与「上游的 12b9acc6」之间
    翻动 —— `git fetch --all` 会把上游那个 tag 自动跟随过来（该 commit 在上游
    master 上可达，`remote.maotoumao.tagOpt=--no-tags` 拦不住），而我们两个
    远端上的 `v0.0.8` 指向 99debe98。这是命名空间冲突，不是仓库损坏；
    要用我们自己的值，执行 `git tag -f v0.0.8 99debe98`。
- 远端名：`origin` = 我们的 fork（发版目标）、`gitee` = 国内镜像、
  `maotoumao` = 上游。**不叫 `upstream`** —— 叫这个名字会让 `gh` 默认打到上游仓库去
- 用 `gh` 时显式写 `-R baidudock/ElegantMusicDesktop`
- **推送/发版不主动发起**（用户 12-16 约定）：改完就部署便携版 + 写日志，
  **不要主动问**「要不要提交/发版」。累计到一定量（≥5 个 commit 或跨多个功能模块）
  或用户主动说「提交」时才动作。日常推送只推 `origin`，Gitee 不手动推

## Security

- 绝不提交密钥/凭证；`.env` 在 `.gitignore` 里
- AGPL 3.0 协议：二次分发需保留代码出处（https://github.com/maotoumao/MusicFree）；商用本身不禁止，但须履行源码提供义务，提供网络服务时须向使用者提供对应源代码
- 在线安装器的 AppId `{D1286FEF-7F3B-40BA-8881-36005EE2895E}` 永不改——安装版升级识别靠它

## 关键约束（改代码前务必确认）

1. **单测模块零依赖** —— 被测文件不得 import 别名、不得依赖 Electron
2. **主题包变量体系是 camelCase**（`--primaryColor` 等 20 个，见 `src/renderer/document/styles/variables.scss`），
   不是社区主题那套 kebab-case，照抄社区主题会一条都不生效
3. **浮层先看层叠上下文再调 z-index** —— 主题包会给 `.body-container` 设 `z-index` 形成独立层叠上下文，
   侧滑面板因此统一用 React portal 挂到 `document.body`，改渲染位置时务必保留这个 portal
4. **绝不动播放器音频路径** —— 可视化用 `audio.captureStream()`，不给 `<audio>` 加 `crossOrigin`，
   也不动「全局音量 × 本地增益」模型，跨域音源宁可降级也不能让它播不出来
5. **`release/portable/` 是有意入库的** —— 在线安装器 payload 从它组装，别当构建产物清理，也别 `git rm -r`
6. **侧边栏导入歌单一律追加**，不覆盖；只有设置页的「备份恢复」才按 `backup.resumeBehavior` 决定
7. **改本地定制功能前先读 `docs/superpowers/specs/` 下对应设计文档** —— 别推翻已确认过的取舍

---

更多细节（渲染进程自研 store、插件方法三层协议、主题包打包坑、多窗口 message-bus、
发版与在线安装器完整流程、各类「容易踩的点」）见 [`CLAUDE.md`](./CLAUDE.md)。
