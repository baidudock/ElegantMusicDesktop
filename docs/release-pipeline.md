# 发布链路与验收指南

维护者手册：从「代码改完」到「线上 Release 可用、应用内能检查到更新」的完整流程。

- 安装器构建细节：`release/installer/README.md`
- CI 权威定义：`.github/workflows/release.yml`
- 应用内更新器实现：`src/main/updater/`
- 发布链验收脚本：`scripts/verify-release-chain.js`
- **分阶段发版脚本：`scripts/release.js`（`npm run release -- <阶段>`）** —— 本文六阶段的自动化入口

> 最近一次按本流程完整发布：**1.0.0-beta.23**（CI `48954447739`，发布链 12/12）。
> 文中命令均在仓库根目录执行，路径均为仓库相对路径。

### 用脚本发版（推荐）

`scripts/release.js` 把下面六个阶段做成独立子命令，**每阶段跑完停下人工核对，再跑下一阶段**：

```bash
npm run release -- status                          # 只读总览：版本 / tag / 资产 / 线上 Release
npm run release -- check                           # 阶段 0：静态验收 + 运行实例检查
npm run release -- bump --version 1.0.0-beta.23    # 阶段 1：四处版本 bump
# （人工提交本次源码改动：git add <你改的文件>）
npm run release -- build                           # 阶段 2：打包 + 部署便携版 + 产物校验
npm run release -- assets                          # 阶段 3：payload + 双安装器 + stub 入库
npm run release -- commit                          # 阶段 4：提交暂存改动 + tag + push（逐项确认）
npm run release -- finalize                        # 阶段 5：补资产 + 中文正文 + version.json
npm run release -- verify                          # 阶段 6：发布链 12/12 验收
```

几点必须知道：

1. **先 `npm run release -- --help`（或 `node scripts/release.js --help`）看完整选项**。
2. `--dry-run` 可演练阶段 0–3（只打印不落盘）；阶段 4–6 依赖真实线上状态，dry-run 下只列命令预览。
3. 脚本**从不 `git add -A`**：`bump`/`assets` 只精确暂存它改过的文件；阶段 4 只提交你已 `git add` 的源码改动。工作区里的导出歌单、图片等你的文件不会被碰到。
4. 版本号校验格式 `1.0.0-beta.N` 且必须递增；阶段 4/5 的线上操作（push / tag / gh release）默认逐项要输入 `yes`，确认后再执行。
5. 阶段 5 若 `tmp/release-notes-<版本>.md` 不存在，会先生成骨架（含 `<PENDING>` 占位），**填好本期中文描述后重跑**即可自动回填四个 SHA256。
6. 下列手工步骤文档与脚本一致，脚本只是把命令串起来 —— 排障时仍按本文各阶段的校验点和「常见坑」一节处理。

下面仍是**手工逐条执行的权威说明**（脚本出问题时按此排查）。

---

## 1. 链路总览

```
本地（维护者）                              GitHub（CI / Release）              用户侧
────────────────────────────────────────────────────────────────────────────────────
① 静态验收 + 关运行实例
② 版本 bump（3 处 package.json + 2 个 .iss）
③ electron-forge package → deploy:portable
④ payload.7z + 在线 stub / 离线安装器
⑤ 提交 → 推 master → 推 mf-v<版本> tag ──────► ⑥ CI build job
                                                  npm install / package / 打 zip
                                              ► ⑦ CI publish job
                                                  gh release create（便携 zip）
                                                  回写 release/version.json
⑧ 补传 3 个本地资产 ────────────────────────► Release 共 4 资产
⑨ 编辑 Release 中文正文 + 回写 version.json
⑩ npm run verify:release-chain ───────────────► 读真实线上数据 ─────────► ⑪ 应用内「检查更新」
```

关键点：**CI 只产出便携 zip**，另外 3 个资产（payload、两个安装器）由本地编译后补传；
**`release/version.json` 由 CI 自动回写**，中文正文与 SHA256 需本地再回写一次。

更新器读三处线上数据（`src/common/constant.ts` 的 `appUpdateSources` +
`githubReleaseApiBase`）：

| 源 | 内容 |
| --- | --- |
| `raw.githubusercontent.com/.../master/release/version.json` | 版本号、changeLog、Release 页地址 |
| `cdn.jsdelivr.net/gh/.../master/release/version.json` | 同上，CDN 兜底 |
| `api.github.com/repos/.../releases` | 全部 Release，含资产名与 `digest`（SHA256） |

`version.json` 候选**不带资产名**，GitHub 候选才带 `digest`；`parse.ts` 会优先选
「同版本号且带资产」的候选，否则无法自动安装。

---

## 2. 不可改的契约

| 契约 | 取值 | 破坏后果 |
| --- | --- | --- |
| tag 前缀 | `mf-v<版本号>` | 上游也在发 `v1.0.0-beta.N`，同名 tag 会让 `git fetch --all --tags` 撞车 |
| 便携 zip 名 | `MusicFree-<版本>-win32-x64-portable.zip` | 更新器硬编码命名，改名即「找不到可安装包」 |
| 在线安装器 AppId | `{D1286FEF-7F3B-40BA-8881-36005EE2895E}` | 安装版升级识别靠它，永不可改 |
| payload 资产名 | `MusicFree-payload.7z` | 靠 tag 区分版本，名字写死在 stub 里 |
| 技术标识 | `MusicFree.exe`、`musicfree://`、`%APPDATA%\MusicFree`、`app.getName()` | 改 `productName` 会让用户歌单「消失」；品牌改名只改显示层 |
| `release/portable/` | 有意入库 | payload 与验收夹具从它组装，不可当构建产物清理，robocopy **绝不能加 `/MIR`** |

版本号必须**四处一致**：根 `package.json`、`release/portable/resources/app/package.json`、
`release/version.json`（CI 回写）、tag 去掉 `mf-v` 后的字符串。CI 第一步会校验
`TAG#mf-v == package.json 的 version`，不一致直接失败。

---

## 3. 发布链路（按阶段）

### 阶段 0：前置检查与清场

```bash
npx tsc --noEmit                 # 0 错
npm test                         # 看 # fail 与 # cancelled 均须为 0
npm run verify:conventions       # 三语 key 一致 + pure 模块零依赖
npx eslint ./src --no-fix        # 0 error（历史 warning 可忽略）
git diff --check
```

关闭**全部** `MusicFree.exe` 运行实例：打包需要删除重建 `out/MusicFree-win32-x64`
（被占用会 `EBUSY`），部署便携版时 exe 被占用会让 robocopy 失败。
`release/portable/portable/userData`（用户歌单、设置、插件）**不删、不动**，部署后确认仍在。

### 阶段 1：版本 bump

| 文件 | 字段 |
| --- | --- |
| `package.json` | `version` |
| `release/portable/resources/app/package.json` | `version`（`deploy:portable` 也会覆盖，保持同步） |
| `release/installer/build-online-installer.iss` | `MyAppVersion`、`PayloadTag` |
| `release/installer/build-offline-installer.iss` | `MyAppVersion` |

`DownloadPage.Add` 第三参数的 SHA256 留到阶段 3 拿到新 payload 后再改。

### 阶段 2：打包与部署便携版

```bash
NODE_OPTIONS="--max-old-space-size=6144" npx electron-forge package   # 约 4–8 分钟
npm run deploy:portable                                              # robocopy 退出码 3 = 正常
```

校验点：
- `out/MusicFree-win32-x64/resources/app/package.json` 版本 = 新版本；
- `res/logo.png` 与产物内 `resources/res/logo.png` md5 一致；
- 三语 `res/lang/*.json` 新增 key 已进产物与便携版副本；
- `deploy:portable` 会清掉多余语言包，只留 `en-GB / en-US / zh-CN / zh-TW`；
- userData 体积完好（约 300 MB）。

### 阶段 3：payload 与双安装器

**打 payload**（先删旧归档，7z 是「追加」不是「重建」）：

```bash
rm -f tmp/MusicFree-payload.7z
cd out/MusicFree-win32-x64
../../release/installer/7z/7zr.exe a -t7z -mx=9 '-xr!portable' '-xr!*.log' ../../tmp/MusicFree-payload.7z "./*"
```

- `-xr!portable`：不带会把便携模式目录装进安装版，程序静默切便携模式、用户数据被重定向。
- `-xr!*.log`：Electron 在打包目录顶层写 `.log`，不排除会让 payload 从 69 MiB 膨胀到 279 MB。
- 典型产出：69 MiB / 1587 文件。

把 `sha256sum tmp/MusicFree-payload.7z` 的结果写入
`build-online-installer.iss` 的 `DownloadPage.Add` 第三参数（Inno 下载后自动校验，不符即中止安装）。

**编译**（工作目录 `release/installer/`，Inno Setup 6.7+）：

```powershell
Push-Location release\installer
& "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe" build-online-installer.iss
& "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe" build-offline-installer.iss
Pop-Location
```

产出在 `out/installer/`：在线 stub 约 2.5 MB（1–2s）、离线安装器约 83 MB（约 100s）。
**在线 stub 复制回 `release/installer/` 入库并删掉上一版 stub**，离线安装器只作为 Release 资产、不入库。

### 阶段 4：提交、tag 与 CI

提交信息用 Conventional Commits；`lint-staged` pre-commit hook 约 2 分钟，
**`git commit` 要给足超时**（默认 120s 会被 SIGTERM，文件已 add 却没生成 commit）。

```bash
git tag mf-v1.0.0-beta.20
git push origin master
git push origin mf-v1.0.0-beta.20        # 推 tag 即触发 .github/workflows/release.yml
```

CI 两个 job：
1. **构建 Windows 便携版**：读版本并校验与 tag 一致 → `npm install` → `npm run package`
   → 补 `portable/` 空目录 → 打 `MusicFree-<版本>-win32-x64-portable.zip` 上传 artifact。
2. **创建 GitHub Release**：`git pull --rebase origin master` → 下载 artifact →
   `gh release create --generate-notes --verify-tag`（已存在则 `gh release upload --clobber`）
   → 用 jq 生成 `release/version.json` 并回写 master。

`version.json` 的 `changeLog` 取 Release 正文非空行前 50 行（与更新器 `parseChangeLog`
上限一致），`download` 指向该 tag 的 Release 页。此时正文是英文 `--generate-notes`，
所以才有阶段 5 的中文正文回写。

> `gh run watch` 可能被 GitHub API 502 中断，但构建本身可能已成功；
> 用 `gh run view <run-id>` 确认两 job 均 success，别误判回退。

### 阶段 5：补齐资产、中文正文、回写 version.json

```bash
gh release upload mf-v1.0.0-beta.20 -R baidudock/ElegantMusicDesktop \
  tmp/MusicFree-payload.7z \
  out/installer/MusicFreeSetup-1.0.0-beta.20.exe \
  release/installer/MusicFreeSetup-Online-1.0.0-beta.20.exe --clobber
```

**取四个资产 SHA256**（不要 `gh release download` 127 MB 的 zip 来本地算，大资产走 CDN 极慢；
Release API 直接给 `digest` 字段）：

```bash
gh api repos/baidudock/ElegantMusicDesktop/releases/tags/mf-v1.0.0-beta.20 \
  --jq '.assets[] | "\(.digest)  \(.name)"'
```

去掉 `sha256:` 前缀即可；与本地三个文件的 `sha256sum` 交叉校验，应逐字节一致。

写中文更新说明（放 `tmp/release-notes-beta.N.md`，不入库），包含：本期更新、
安装方式表、四个 SHA256。然后：

```bash
gh release edit mf-v1.0.0-beta.20 -R baidudock/ElegantMusicDesktop \
  --notes-file tmp/release-notes-beta.20.md
```

把同样的正文（非空行、前 50 行）回写 `release/version.json`，提交推送。
**首行必须是 `## 本期更新`** —— 发布链验收以此为约定判据。

### 阶段 6：发布链真机验收

```bash
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run verify:release-chain
```

要求 **12/12**，详见第 4 节。

### 阶段 7：同步 Release 到 Gitee

**约定**：日常代码只推 GitHub（Gitee 自动镜像），但**每次发版必须把 tag 与 4 个资产
同步到 Gitee Release**。

```bash
# 需要 Gitee 私人令牌（权限含 projects / repo），只放环境变量，绝不写盘
GITEE_TOKEN=<token> node scripts/release.js gitee
```

脚本行为（幂等，可重复跑）：
1. 令牌预检（`GET /user`）；
2. `git push gitee mf-v<版本>`；
3. 按 tag 查 Release，没有就用中文正文创建（beta 标记为 prerelease）；
4. 上传 4 个资产：payload / 离线安装器 / 在线 stub / 便携 zip
   （便携 zip 本地缺失时自动从 GitHub Release 拉取）；
5. 复核线上资产列表并打印 Gitee Release 链接。

同名资产已存在则跳过，不会重复上传。**Gitee 单附件有大小上限**，超限时脚本会
明确指出是哪个文件；可先在 Gitee 页面手动补传或用其他分发方式。

### 阶段 7.5：Gitee 附件配额（两个不同的限制，容易混淆）

> 完整实测数据与处置建议见 [`gitee-quota-verification.md`](./gitee-quota-verification.md)
> —— 含 CI 实测的限速结论、压测数据、历史版本补齐的穷举证算。

Gitee 社区版有**两条彼此独立**的附件限制：

| 限制 | 上限 | 性质 | 超限表现 |
| --- | --- | --- | --- |
| 单附件大小 | 100 MB | 平台硬限制，重试无用 | 跳过该附件，并在发行版说明里标注「请从 GitHub 下载」 |
| **单仓库附件总容量** | **1 GB** | 仓库级配额，被历史附件占用 | 历史附件占满后，**连新版本都传不上去** |

配额口径：各发行版 **release 附件**之和。Gitee 自动附加的源码包
（`<tag>.zip` / `<tag>.tar.gz`）**不计入**。

**实测数据（2026-12-30）**：`gastation/ElegantMusicDesktop` 的 beta.23~28
六个版本各带 3 个大附件（150–159 MB/版），已占用 **995.3 MB / 1024 MB（97%）**，
仅剩约 25 MB —— **下一个版本连 payload.7z（约 72 MB）都放不下**。

`tools/sync_gitee_release.py` 已内置**配额预检**：上传前先统计仓库已用附件量，
放不下时明确报「仓库附件配额不足，请先清理历史附件」并列出各项数值，
而不是让上传去撞那句笼统的「文件大小已超出仓库附件配额：1 GB」。
放不下的附件会在发行版说明里标注去向。

判定逻辑在纯模块 `tools/gitee_quota/pure.py`（零依赖），单测：

```bash
npm run verify:gitee-quota
```

**每日定时巡检**：`tools/gitee_quota/check.py` + `.github/workflows/gitee-quota-check.yml`，
每天体检一次，余量不足时开 issue 告警（标签 `gitee-quota-alert`）。
发行版同步前也会自动体检一次，把余量摆到日志里。

```bash
python tools/gitee_quota/check.py            # 人可读摘要
python tools/gitee_quota/check.py --json     # 机器可读
npm run verify:gitee-quota-check             # 巡检脚本单测（18 项）
```

退出码即健康度：0=ok / 1=tight（需处理）/ 2=full（必须处理）/ 3=巡检失败（不是配额问题）。

> ⚠️ `schedule` 与 `workflow_dispatch` 都只认**默认分支**上的工作流文件 ——
> 新工作流合并到 master 后才会每日自动跑。

**处置办法**（配额无法提升，社区版硬限制）：

1. 在 Gitee 页面删除不再需要的旧发行版附件，或直接删除整个旧发行版；
2. 重新跑同步；
3. 若要长期保留全部历史版本，只能升级 Gitee 套餐。

**注意**：即使清理历史附件，也**不可能把全部历史版本都补齐**——
19 个历史版本的最小组合（payload + 在线安装器）需 1342 MB > 1 GB。

---

## 4. 验收步骤

### 4.1 静态验收（发版前）

| 检查 | 命令 | 通过标准 |
| --- | --- | --- |
| 类型 | `npx tsc --noEmit` | 0 错 |
| 单测 | `npm test` | `# fail 0` 且 `# cancelled 0`（只看 pass 会漏掉被取消的测试） |
| 仓库约定 | `npm run verify:conventions` | 三语 key 一致、pure 模块零依赖 |
| lint | `npx eslint ./src --no-fix` | 0 error |
| 差异格式 | `git diff --check` | 无输出 |

按需补充的领域验收（改到对应模块时跑）：

| 场景 | 命令 |
| --- | --- |
| AB 片段导出真实音频端到端 | `npm run verify:ab-export` |
| crossfade 客观验收（DOM 层） | `npm run verify:crossfade` |
| crossfade 录音取证（波形层） | `npm run verify:crossfade-audio` |
| 可视化两态 + C1 互斥 | `npm run verify:visualization-two-state` |
| 歌单恢复事务性 | `npm run verify:resume-transaction` |
| 监听器 dispose 契约 | `npm run verify:dispose-contract` |
| 侧边栏双击加入队列 | `npm run verify:sheet-double-click` |
| 随机子集菜单（真机 CDP） | `npm run verify:random-subset` |
| 桌面冒烟（共享组件改动后） | `npm run verify:desktop` |

> 教训：DOM 层验收看不出包络阶梯化，听感类结论必须落到录音波形上。
> 批量并发跑验收脚本时机器负载高会出现假阴性，单独重跑即可。

### 4.2 真机验收的分层

| 层 | 手段 | 管什么 |
| --- | --- | --- |
| 纯逻辑 | `node:test` 单测（零依赖 pure 模块） | 判定逻辑，不依赖 Electron / 浏览器 |
| 机械约定 | `verify:conventions` | 三语 key、pure 模块零依赖 |
| UI / IPC / 播放链路 | CDP 连真实桌面版（`scripts/lib/acceptance-harness.js`） | 单测管不到的真实交互 |
| 发布链路 | `verify:release-chain` | 线上 Release 是否真的能被老用户检查到 |

### 4.3 `verify:release-chain` 的 12 项判据

脚本模拟「上一版老用户」，走**真实 IPC** `app.checkUpdate()`，访问**真实线上数据**，
两轮对照（脚本默认 target 取 `release/version.json` 的 `version`，`--from` 取前一个 beta）：

**第一轮（实例版本 = 旧版，须发现更新）**

| # | 判据 | 断言 |
| --- | --- | --- |
| 1 | 旧实例能发现新版本 | `update` 非空（空且版本等于当前版本，多为三个更新源全不可达） |
| 2 | 报出的目标版本正确 | `update.version === target` |
| 3 | 变更日志有内容 | `changeLog` 为数组且非空（更新弹窗正文非空） |
| 4 | 变更日志首行符合约定 | `changeLog[0] === "## 本期更新"` |
| 5 | 下载地址指向目标 Release | `download[0]` 含该 tag |
| 6 | 资产带 SHA256 裸哈希摘要 | `assetDigest` 匹配 `/^[0-9a-f]{64}$/` |
| 7 | 资产名是更新器硬契约命名 | `assetName === MusicFree-<target>-win32-x64-portable.zip` |
| 8 | 校验闸门为 enforce | `verifiable === true`（有摘要才允许自动安装） |
| 9 | 便携版形态可自动安装 | `installable === true` |

**第二轮（实例版本 = 新版本）**

| # | 判据 | 断言 |
| --- | --- | --- |
| 10 | 新实例不再提示更新 | `update` 为空（不反复弹） |
| 11 | 当前版本识别正确 | `version === target` |
| 12 | 入库便携版 package.json 未被污染 | `release/portable/resources/app/package.json` 版本仍为 target |

结果写入 `tmp/verify-release-chain-results.json`。可传 `--target` / `--from` / `--tag`
/ `--heading` / `--out` 覆盖默认值。

### 4.4 验收环境前置（最容易出假阴性的地方）

| 事项 | 说明 |
| --- | --- |
| 宿主注入变量 | 自动化宿主会注入 `ELECTRON_RUN_AS_NODE=1` 与 `NODE_OPTIONS`，让 exe 退化成纯 Node、启动即退且零日志。启动前用 `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS` 清掉（必须删变量，置空字符串无效） |
| 智能分流 | 应用通过 WinINET 自动发现系统代理，**不受环境变量控制**，会让主进程 axios 对 HTTPS 目标全 503 → 三个更新源全挂 → 假「无更新」。脚本在隔离实例 config 写 `network.proxy.enabled=false` + `network.proxy.smartEnabled=false`，结束时 `delete` 复位。判断依据：curl 直连 `api.github.com` 200，应用日志却报三个源失败 |
| 硬链接污染 | 隔离实例由 `release/portable` 建硬链接，直接写会改坏入库文件。必须先 `fs.rmSync(target)` 断开再 `copyFileSync`；脚本的 `setInstanceVersion` 已处理，且结束时断言入库文件未被污染 |
| 旧 exe | `prepareEnvironment` 在目标目录已存在时不重新复制，会复用到一周前的旧构建。改完产品代码跑真机验收前先 `rm -rf tmp/<suite>/app` 强制重建，或比对 bundle md5 |
| 便携版 userData | 便携版 exe 检测到 `portable/` 会强制把 userData 切到 `release/portable/portable/userData`，**忽略 `--user-data-dir`**。验证 out 产物才用隔离 userData；验证便携版必须改真实 config 且不带 `--user-data-dir` |
| 端口 | 发布链与其它验收共用 9230，不要并行 |
| 配置格式 | 全新隔离实例首跑要确认 config 带 `$schema-version`，否则扁平键被旧格式迁移丢弃，出现「开关没打开」假阴性 |

---

## 5. 四个 Release 资产

| 资产 | 来源 | 用途 |
| --- | --- | --- |
| `MusicFree-<版本>-win32-x64-portable.zip` | **CI** 构建 | 应用内自动更新、便携版用户解压升级；更新器硬契约命名 |
| `MusicFree-payload.7z` | 本地 `7zr.exe` | 在线安装器安装时下载解压；SHA256 写死在 stub 里 |
| `MusicFreeSetup-<版本>.exe` | 本地 ISCC 离线编译 | 离线安装；也是安装版应用内自动更新的载体 |
| `MusicFreeSetup-Online-<版本>.exe` | 本地 ISCC stub 编译 | 常规安装，体积小需联网；**入库** `release/installer/` |

从上一版升级：在线安装器覆盖安装、应用内「检查更新」、或解压便携版替换程序文件；
歌单与设置在 `%APPDATA%\MusicFree`，不受影响。

---

## 6. 常见坑与排查

| 现象 | 根因 / 处置 |
| --- | --- |
| `git push` 直连 `github.com:443` 被 reset，但 curl 能 200 | curl 用简单 GET、git 用 HTTPS CONNECT 隧道；部分本机代理不支持 CONNECT。逐端口扫描 `curl -x http://127.0.0.1:<port> https://github.com`，挑返回 200 的用 `git -c http.proxy=... -c https.proxy=... push`。`gh` 走 API，清掉代理环境变量即可直连 |
| 为取便携 zip 的 SHA256 去下载 127 MB 文件，卡 20+ 分钟 | 统一用 `gh api .../releases/tags/<tag> --jq '.assets[] | "\(.name)  \(.digest)"'`，去掉 `sha256:` 前缀；三个本地资产与 API digest 交叉校验 |
| `git commit` 长时间无输出后被杀，文件已 add 却没 commit | `lint-staged` hook 约 2 分钟；给足 timeout，被中断后先 `git status` 确认再单独重试 commit |
| 推 tag 前远端多了网页端提交 | `git fetch origin master` 后 `git rebase origin/master`，再推 |
| `gh run watch` 报 502 中断 | API 波动不等于构建失败，`gh run view <run-id>` 确认两 job 状态 |
| 发布链 `checkUpdate()` 返回「无 update」 | 先按 4.4 查环境变量与智能分流；不要急着改 `normal.checkPrerelease` 或产品代码 |
| 任务栏图标升级后仍是旧图 | Windows Explorer 图标缓存；托盘是运行时 PNG 不受影响。重启资源管理器或注销即可，不必重新打包 |
| 仓库体积随发版膨胀 | 跑 `npm run clean`（`--dry-run` 先预览）。**绝不能删**：`node_modules`、`release/portable/portable/userData`、`release/portable/`、`.git` |

---

## 7. 一页速查

```bash
# 0 前置
npx tsc --noEmit && npm test && npm run verify:conventions && npx eslint ./src --no-fix
# 1 版本：根 package.json / release/portable/resources/app/package.json / 两个 .iss
# 2 打包部署
NODE_OPTIONS="--max-old-space-size=6144" npx electron-forge package
npm run deploy:portable
# 3 payload + 双安装器（SHA 写回 online .iss，stub 复制回 release/installer/）
# 4 提交 + tag
git tag mf-v1.0.0-beta.20 && git push origin master && git push origin mf-v1.0.0-beta.20
# 5 补 3 资产 → 取 4 个 API digest → 中文正文 → 回写 version.json → 推送
gh release upload mf-v1.0.0-beta.20 -R baidudock/ElegantMusicDesktop <3 个文件> --clobber
gh api repos/baidudock/ElegantMusicDesktop/releases/tags/mf-v1.0.0-beta.20 --jq '.assets[] | "\(.digest)  \(.name)"'
gh release edit mf-v1.0.0-beta.20 -R baidudock/ElegantMusicDesktop --notes-file tmp/release-notes-beta.20.md
# 6 验收
env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS npm run verify:release-chain
# 7 同步 Gitee（tag + 4 资产）
GITEE_TOKEN=<token> node scripts/release.js gitee
```

---

## 8. 交付完成判据

一次发版只有同时满足下列条件才算收尾：

1. CI 两 job 均 success，tag 与 `package.json` 版本一致；
2. Release **4 个资产齐备**，API `digest` 与本地三个资产 SHA256 一致；
3. Release 中文正文首行 `## 本期更新`，包含安装方式表与四个 SHA256；
4. `release/version.json` 的 `version` / `changeLog` / `download` 与线上一致并已推到 master；
5. `npm run verify:release-chain` **12/12**；
6. `HEAD == origin/master`，三处版本号一致，便携版 userData 完好，工作区无意外改动；
7. Gitee Release 已同步 tag 与 4 个资产（`node scripts/release.js gitee` 复核通过）。
