# Gitee 镜像仓库改名与记忆订正说明

> **日期**：2026-12-12
> **类型**：仓库运维变更（不涉及产品代码、不发版、不重新打包）
> **关联**：了结 2026-12-10 遗留的「Gitee 改名未成功，token 已失效」
> **当前版本**：`1.0.0-beta.23`（改名前后未变），`HEAD = origin/master = d1049f02`

这份文档随仓库入库，记录一次**平台侧仓库改名**的完整经过、影响范围、可复用命令，
以及随之订正的工作记忆条目，便于以后复核或改回去。

---

## 1. 变更摘要

| 对象 | 改前 | 改后 |
| --- | --- | --- |
| Gitee 仓库显示名 `name` | `ElegantMusicFreeDesktop` | `ElegantMusicDesktop` |
| Gitee 仓库路径 `path` | `elegant-music-free-desktop` | `elegant-music-desktop` |
| `full_name` / `human_name` | `gastation/elegant-music-free-desktop` / `gastation/ElegantMusicFreeDesktop` | `gastation/elegant-music-desktop` / `gastation/ElegantMusicDesktop` |
| 页面地址 | `https://gitee.com/gastation/elegant-music-free-desktop` | `https://gitee.com/gastation/elegant-music-desktop` |
| 本地 `gitee` remote | `git@gitee.com:gastation/elegant-music-free-desktop.git` | `git@gitee.com:gastation/elegant-music-desktop.git` |
| 默认分支 | `master` | `master`（未变） |

**未改动**：`origin`（GitHub `baidudock/ElegantMusicDesktop`）、`maotoumao`（上游）、
所有产品代码、三语文案、发布产物、版本号、CI 与线上 Release。

---

## 2. 背景与根因

2026-12-10 做 ElegantMusic 品牌改名时，GitHub 侧已用 `gh repo rename` 成功改名为
`ElegantMusicDesktop`，但 Gitee 侧失败，当时的结论是「`~/.git-credentials` 里 gitee
token 已失效（API 401），需用户网页端操作或重新生成 token」。该结论一直挂在
`.workbuddy/memory/2026-12-10.md` 第 544 行。

本次重新诊断，查明的真实根因是：

- `~/.git-credentials` 中的 gitee 条目为 `https://gastation:***@gitee.com`，
  凭证**长度 18 字节、前缀 `WRON`，是占位/无效值**，并非 Gitee 私人令牌；
- 用它调 API 两次均返回 `401 {"message":"401 Unauthorized: Access token does not exist"}`；
- 环境变量（`GITEE_TOKEN` 等）、全局 git 配置、常见令牌文件、gitee CLI 中均无其他可用令牌；
- 目标名 `ElegantMusicDesktop` 查询返回 `404 Not Found Project`，**没有命名冲突**。

也就是说问题不是「令牌过期」，而是「本机从来没有可用的 API 私人令牌」。
仓库改名是平台侧管理操作，SSH / git 命令无法完成，必须要有 API 私人令牌或网页登录态。
用户选择提供私人令牌后，本次改名得以完成。

---

## 3. 具体改动清单

### 3.1 平台侧（Gitee，唯一实质变更）

通过 Gitee OpenAPI v5 修改仓库设置，同时传 `name` 与 `path`：
- `name = ElegantMusicDesktop`
- `path = elegant-music-desktop`

`path` 沿用 Gitee 现有命名风格确定：旧仓库 `ElegantMusicFreeDesktop` ↔
`elegant-music-free-desktop`，去掉 `Free` 即 `elegant-music-desktop`。

### 3.2 本地侧

- `git remote set-url gitee git@gitee.com:gastation/elegant-music-desktop.git`
  （写入 `.git/config`，**不入库**）；
- 未做任何 `git push gitee` —— 遵循项目约定「gitee 镜像按用户要求不推送」；
- 未新建分支、未改工作区文件，工作区仍是 3 个按约定不提交的未跟踪文件
  （用户导出的歌单 JSON + 两张 Gemini jpeg）。

### 3.3 工作记忆订正（`.workbuddy/memory/`，该目录已在 `.gitignore`，不入库）

| 文件 | 订正内容 |
| --- | --- |
| `MEMORY.md` 第 8–9 行（项目定位） | Gitee 名 `gastation/elegant-music-free-desktop` → `gastation/elegant-music-desktop`，补显示名 `ElegantMusicDesktop` |
| `MEMORY.md` 第 29–31 行（关键路径） | 同上，并注明「2026-12-12 改名、本地 remote 已同步」；保留「按用户要求不推送」 |
| `MEMORY.md` 第 8、29 行（顺带订正） | 过时的 GitHub 名 `baidudock/ElegantMusicFreeDesktop` → 实际 remote `baidudock/ElegantMusicDesktop`（12-10 已改名，记忆未同步） |
| `2026-12-12.md` | 追加本次改名的完整记录（诊断、API 用法、结果、收尾） |
| `2026-12-10.md` | 旧结论**不改写**（日志 append-only），由今日日志交叉引用标注「了结」 |

### 3.4 临时文件（均已删除）

- `tmp/.gitee-token` —— 用户填写的令牌（32 字节），位于已忽略的 `tmp/`
  （`.gitignore:97`），用完即删；**令牌未进聊天记录、未打印到任何输出、未写入入库文件**；
- `tmp/rename-gitee-repo.cjs` —— 一次性改名脚本，含 `--check` 预检与 `--sync-remote`。

---

## 4. 可复用命令（下次改 Gitee 仓库名直接照跑）

**认证**：Gitee API v5 用 query 参数 `access_token`；私人令牌需在 Gitee
「设置 → 私人令牌」生成，权限至少包含 `projects` / `repo`。

```bash
# 1) 认证预检：能提前区分「令牌不存在」与「权限不足」
curl -s "https://gitee.com/api/v5/user?access_token=<TOKEN>"

# 2) 只读确认仓库当前状态与目标名是否被占用
curl -s "https://gitee.com/api/v5/repos/<OWNER>/<OLD_PATH>"
curl -s "https://gitee.com/api/v5/repos/<OWNER>/<NEW_PATH>"   # 期望 404

# 3) 改名：PATCH，token 在 query，name/path 在 form body
curl -s -X PATCH \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data "name=<NEW_NAME>&path=<NEW_PATH>" \
  "https://gitee.com/api/v5/repos/<OWNER>/<OLD_PATH>?access_token=<TOKEN>"

# 4) 复核 + 同步本地 remote
curl -s "https://gitee.com/api/v5/repos/<OWNER>/<NEW_PATH>"
git remote set-url gitee git@gitee.com:<OWNER>/<NEW_PATH>.git
```

**注意**：
- 少数情况下 Gitee 要求 `access_token` 放在 form body 中，若上面第 3 步失败，
  把 token 一并写进 `--data` 重试；
- `name` 是显示名、`path` 是 URL 路径，两者独立，改名时**建议同时传**，否则
  `full_name` 会停留在旧路径；
- 不要把令牌写进入库文件或聊天记录；用完立即清理。

---

## 5. 影响与风险评估

| 项 | 结论 |
| --- | --- |
| 老克隆 / 旧 remote | **不会立刻坏**：改名后旧路径 API 仍返回 `HTTP 200`，Gitee 保留了重定向 |
| 发版链路 | **完全不受影响**：发版目标始终是 `origin`（GitHub `baidudock/ElegantMusicDesktop`），gitee 按约定不推送 |
| 应用内更新器 / 线上 Release | 不受影响，未改 `release/version.json`、未发版、未打包 |
| 用户数据 | 不受影响，未触碰 `release/portable/portable/userData` |
| 凭证安全 | 令牌文件已删除，未在任何输出中泄露 |
| 产品代码 | 零改动，无需重新 `tsc` / 单测 / 打包 / 发版 |

---

## 6. 验证记录

```
--check 预检
  令牌有效，账号：gastation（gastation）
  当前仓库：gastation/elegant-music-free-desktop  name=ElegantMusicFreeDesktop  path=elegant-music-free-desktop
  目标名称：name=ElegantMusicDesktop  path=elegant-music-desktop

执行改名（--sync-remote）
  改名成功：gastation/elegant-music-desktop  name=ElegantMusicDesktop  path=elegant-music-desktop
  复核通过：新路径可访问，name=ElegantMusicDesktop
  本地 gitee remote 已同步为：git@gitee.com:gastation/elegant-music-desktop.git

线上复核（公开 API）
  full_name: gastation/elegant-music-desktop
  human_name: gastation/ElegantMusicDesktop
  name: ElegantMusicDesktop   path: elegant-music-desktop
  default_branch: master
  旧路径 /api/v5/repos/gastation/elegant-music-free-desktop → HTTP 200
```

`git remote -v` 复核：`origin` 与 `maotoumao` 保持原值；`git status --short` 无新增
已跟踪改动。

---

## 7. 如果要改回去

用同样的 PATCH 把 `name` / `path` 改回 `ElegantMusicFreeDesktop` /
`elegant-music-free-desktop`，再把本地 remote 改回
`git@gitee.com:gastation/elegant-music-free-desktop.git`。

**前置检查**：先确认目标 `path` 未被占用 —— 由于 Gitee 对旧路径保留重定向，
`GET /api/v5/repos/gastation/elegant-music-free-desktop` 现在仍返回 200，
**不能用「200」判断目标名是否可用**，需以返回的 `full_name` / `path` 字段为准，
必要时先在网页端确认新路径的占用情况，避免撞名。

改回去同样不涉及产品代码与发版，也不需要重新打包。

---

## 8. 关联资料

- 发布链路与验收指南：`docs/release-pipeline.md`
- 逐版本变更/回滚记录：`docs/releases/`
- 项目约定（远端名、tag 前缀、不推送 gitee）：`AGENTS.md`
- 12-10 品牌改名原始记录：`.workbuddy/memory/2026-12-10.md`（本地记忆，不入库）
