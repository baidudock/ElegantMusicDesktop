# Gitee 附件配额状态汇报（2026-12-31 00:14）

> 一页纸现状汇报。数据来自 Gitee API 实时查询。
> 技术细节与实测过程见 [`gitee-quota-verification.md`](./gitee-quota-verification.md)。

---

## 一、核心指标

| 指标 | 数值 |
| --- | --- |
| **已占用** | **309.4 MB / 1024 MB（30.2%）** |
| **可用上限** | **704.3 MB**（总配额 1024 MB × 0.99 安全系数后剩余） |
| 剩余（总配额口径） | 714.6 MB |
| 保留的发行版 | 2 个（beta.28、beta.22） |
| 附件总数 | 6 个 |
| 下一次发版所需 | 158.6 MB（beta.29 同款三件套） |
| **发版可行性** | **可行**，余量 545.7 MB |

---

## 二、清理前后对照

| | 清理前 | 清理后 | 变化 |
| --- | --- | --- | --- |
| 已占用 | 995.3 MB（97.2%） | **309.4 MB（30.2%）** | **↓ 685.9 MB** |
| 可用上限 | 18.5 MB | **704.3 MB** | **↑ 685.8 MB** |
| 保留发行版 | 7 个 | 2 个 | −5 个 |
| beta.29 能同步吗 | **不能**（连 payload 72 MB 都放不下） | **能**（余量 545.7 MB） | 状态逆转 |

处置内容：删除 beta.23~27 五个发行版（因 Gitee 单仓库附件总容量仅 1 GB，
被最近 6 个版本占满），保留最新的 beta.28 与次新的 beta.22，
并用腾出的空间补齐了 beta.22 此前因配额被拒的离线安装器。

**删除全部可逆** —— GitHub 上每个被删资产都有同尺寸原件，
GitHub 侧 26 个发行版未受任何影响。

---

## 三、当前保留内容明细

| 发行版 | 附件 | 占用 |
| --- | --- | --- |
| `mf-v1.0.0-beta.28` | `MusicFree-payload.7z`（72.4 MB）<br>`MusicFreeSetup-1.0.0-beta.28.exe`（83.8 MB）<br>`MusicFreeSetup-Online-1.0.0-beta.28.exe`（2.4 MB） | 158.6 MB |
| `mf-v1.0.0-beta.22` | `MusicFree-payload.7z`（68.7 MB）<br>`MusicFreeSetup-1.0.0-beta.22.exe`（79.7 MB）<br>`MusicFreeSetup-Online-1.0.0-beta.22.exe`（2.4 MB） | 150.8 MB |
| **合计** | 6 个附件 | **309.4 MB** |

**完整性已实测**：5 个保留资产逐个从 Gitee 下载并校验 SHA256，
全部 MATCH（对照 GitHub Release 的 `digest` 字段，非仅比对文件名与大小）。

两个发行版的说明里都含「历史版本已从本站移除，请从 GitHub 下载」的指引，
且已过时的「因配额不足未同步」标注已清除。

---

## 四、历史版本回填空间

19 个历史版本（beta.6~beta.21、v1.0.0-beta.4/5、v0.0.8-custom.1）
在 Gitee 上仍只有 tag、没有发行版与附件。

| 方案 | 每版成本 | 704.3 MB 最多可回填 |
| --- | --- | --- |
| 最小：payload + 在线安装器 | ~70.6 MB | **约 10 个** |
| 完整：三件套 | ~147 MB | 约 4 个 |
| 只留 payload.7z | ~68.5 MB | 约 10 个 |

**仍无法全覆盖** —— 19 个版本的最小组合需 1342 MB > 总配额 1024 MB。
即便用满剩余空间，最多也只能覆盖约一半。

回填入口（令牌只从环境变量读）：

```bash
export GITEE_TOKEN=<token>
export GITHUB_TOKEN=$(gh auth token)
export GITHUB_REPOSITORY=baidudock/ElegantMusicDesktop
export GITEE_OWNER=gastation

python tools/sync_gitee_release.py --dry-run <tag>   # 先看差异
python tools/sync_gitee_release.py <tag>             # 实际同步
```

> 回填时注意：每上传一个版本就消耗一次配额，预检会随剩余递减而逐版收窄。
> 详见验证文档「读 dry-run 输出时的一个陷阱」。

---

## 五、两点须留意

**1. Gitee 自动附加的源码包不计入配额。**
每个发行版会附 `<tag>.zip` / `<tag>.tar.gz`，实测它们不占附件配额
（用 25 MB / 40 MB 探测文件反证：占用量只随 release 附件增长）。

**2. 手工在 Gitee 页面改的说明会被同步覆盖。**
发行版说明是每次同步用 GitHub 原文重建的。
需要长期保留的说明性内容必须声明在
`tools/sync_gitee_release.py` 的 `GITEE_REMOVED_TAGS` 里，
由 `build_removed_note()` 每次重新生成 —— C+A 方案就踩过这个坑。

---

## 六、查询与监控

随时查当前占用：

```bash
python tools/sync_gitee_release.py --dry-run <tag>
```

输出关键行：

```
· 仓库附件配额：已用 309.4 MB / 上限 1024.0 MB（剩余 704.3 MB），本次需新增 158.6 MB
```

`--dry-run` 不做任何写入，可放心重复跑。

**配额预检已内置**（`tools/gitee_quota/pure.py`，41 项单测）：
上传前先统计仓库已用附件量，放不下时明确报
「仓库附件配额不足，请先清理历史附件」并列出各项数值，
而不是让上传去撞那句笼统的「文件大小已超出仓库附件配额：1 GB」。
放不下的附件会在发行版说明里标注去向。

CI 上已实测：3 次运行全 success，配额统计 22.4 秒，无 429/5xx；
本地压测 60 次连续请求全 200 —— **配额统计不会被限速**。

### 定时巡检

`.github/workflows/gitee-quota-check.yml` 每天体检一次
（UTC 03:40 / 北京 11:40），余量不足时开 issue 告警
（标签 `gitee-quota-alert`，同标签复用已有 issue 追加评论，不刷屏）。
巡检脚本是 `tools/gitee_quota/check.py`：

```bash
python tools/gitee_quota/check.py            # 人可读摘要
python tools/gitee_quota/check.py --json     # 机器可读
```

退出码即健康度，CI 直接看它决定要不要告警：

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| 0 | ok | 余量充足，可正常发版 |
| 1 | tight | 余量不足以发下一版，**需要处理** |
| 2 | full | 配额已满，连最小附件都传不上去，**必须处理** |
| 3 | error | 巡检本身失败（网络/鉴权），**不是**配额问题 |

> **⚠️ 生效前提**：GitHub 的 `workflow_dispatch` 与 `schedule` 都只认
> **默认分支（master）上**的工作流文件。特性分支上新加的工作流无法被
> dispatch 触发（API 返回 404），schedule 也不会执行。
> 所以 `gitee-quota-check.yml` **合并到 master 后**才会每日自动跑。
>
> 验证时可用「master 上的工作流 + 分支 ref」组合 ——
> `gh api .../actions/workflows/sync-gitee-release.yml/dispatches -f ref=<分支>`
> 会 checkout 分支代码，从而在 CI 环境里验证分支上的改动。

发行版同步（`sync-gitee-release.yml`）里也已嵌入一次体检，
在同步前把余量摆到日志里；余量不足时**不阻断同步**
（同步脚本自己会预检并给出可执行指引），只是提前预警。

---

## 七、结论

**Gitee 附件配额已从「濒临耗尽」恢复到「宽裕」，下一次发版不再受阻。**

剩余 704.3 MB 可容纳约 4 个完整版本的三件套，
或约 10 个历史版本的最小组合。历史版本无法全覆盖是配额硬限制的必然结果，
这一取舍已由「C+A」方案显式确认并在发行版说明中向用户标明。
