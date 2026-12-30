#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Gitee 仓库附件配额的判定逻辑（纯函数，零依赖）。

为什么需要它
------------
Gitee 社区版有两个不同的限制，性质完全不同：

1. **单附件上限 100 MB** —— 平台硬限制，重试无用，只能跳过并在说明里标注。
2. **单仓库附件总容量 1 GB** —— 仓库级配额，被历史附件占用。

只处理第 1 条时，第 2 条会以一句笼统的
「验证失败：文件大小已超出仓库附件配额：1 GB」砸下来，
看起来像平台故障，实际是「历史附件把配额占满了」。
本模块把第 2 条的判定提前到上传之前，并给出可执行的处置指引。

为什么单独抽成纯模块
--------------------
配额判定要覆盖临界值（正好放得下 / 差 1 字节 / 已超用），
这类边界最容易在胶水代码里写错。抽成零依赖纯函数后可以用单元测试穷举边界，
避免又出现「判定散在调用点、边界没测到」的老问题。

命名沿用项目既有约定：``<领域>/pure.py`` + ``<领域>/pure.test.py``。

配额口径
--------
- 计入：各发行版 **release 附件**（``releases/{id}/attach_files`` 返回的 assets）。
- 不计入：Gitee 为每个发行版自动附加的源码包（``<tag>.zip`` / ``<tag>.tar.gz``）——
  实测它们不占附件配额（用 25 MB / 40 MB 探测文件反证：
  占用量只随 release 附件增长，源码包不计）。

官方配额（社区版，个人用户）：
    附件单文件大小上限 100MB，单仓库附件总容量 1G
    https://help.gitee.com/account/usage-quota
"""

from __future__ import annotations

# Gitee 社区版：单仓库附件总容量 1 GB
GITEE_REPO_QUOTA = 1024 * 1024 * 1024

# 单附件上限 100 MB（与 sync_gitee_release.py 的 GITEE_MAX_ASSET 一致）
GITEE_MAX_ASSET = 100 * 1024 * 1024

# 预留余量：附件先落盘再上传，加上 Gitee 侧的边界处理，
# 贴着上限传可能在上传途中被拒。留 1% 缓冲。
QUOTA_SAFETY_RATIO = 0.99

# 配额紧张的经验阈值：剩余不足一个最小附件（在线安装器约 2.4 MB）时预警
MIN_ASSET_SIZE = 2 * 1024 * 1024


def effective_quota(quota: int = GITEE_REPO_QUOTA,
                    safety_ratio: float = QUOTA_SAFETY_RATIO) -> int:
    """可安全使用的配额上限（扣掉安全余量）。"""
    return int(quota * safety_ratio)


def remaining_quota(used: int,
                    quota: int = GITEE_REPO_QUOTA,
                    safety_ratio: float = QUOTA_SAFETY_RATIO) -> int:
    """剩余可用字节数。已超用时返回 0（不返回负数，避免误判为「还有空间」）。"""
    return max(0, effective_quota(quota, safety_ratio) - used)


def fits(needed: int, used: int,
         quota: int = GITEE_REPO_QUOTA,
         safety_ratio: float = QUOTA_SAFETY_RATIO) -> bool:
    """本次新增 needed 字节能否放得下。"""
    if needed <= 0:
        return True
    return needed <= remaining_quota(used, quota, safety_ratio)


def classify(needed: int, used: int,
             quota: int = GITEE_REPO_QUOTA,
             safety_ratio: float = QUOTA_SAFETY_RATIO) -> str:
    """把「新增 needed / 已用 used」归类成一个状态。

    返回值：
      ``ok``       —— 放得下
      ``tight``    —— 放得下，但剩余不足一个最小附件（下一个版本大概率会失败）
      ``short``    —— 放不下
    """
    if needed <= 0:
        return "ok"
    if not fits(needed, used, quota, safety_ratio):
        return "short"
    if remaining_quota(used, quota, safety_ratio) < MIN_ASSET_SIZE:
        return "tight"
    return "ok"


def split_affordable(assets, used: int,
                     quota: int = GITEE_REPO_QUOTA,
                     safety_ratio: float = QUOTA_SAFETY_RATIO):
    """把待上传附件分成「放得下」与「放不下」两组。

    ``assets`` 是 ``[{"name": str, "size": int}, ...]``。
    按体积从小到大贪心装入，尽量多放几个小的（大文件往往单件就超限）。

    返回 ``(affordable, rejected)``，两个都是原列表里的元素引用。
    """
    left = remaining_quota(used, quota, safety_ratio)
    affordable = []
    rejected = []
    ordered = sorted(assets, key=lambda a: a.get("size") or 0)
    for a in ordered:
        size = a.get("size") or 0
        if size <= left:
            affordable.append(a)
            left -= size
        else:
            rejected.append(a)
    return affordable, rejected


def format_mb(num: int) -> str:
    """字节数转 MB 字符串（保留一位小数），用于日志与报错文案。"""
    return "%.1f MB" % (num / 1048576.0)


def describe_shortage(needed: int, used: int,
                      quota: int = GITEE_REPO_QUOTA,
                      safety_ratio: float = QUOTA_SAFETY_RATIO) -> str:
    """生成「配额不足」的中文说明，明确指出该清什么。

    措辞要点：必须让读者一眼看出是**仓库附件配额**（不是单文件 100 MB 上限），
    并给出可执行的下一步，而不是只说「失败了」。
    """
    limit = effective_quota(quota, safety_ratio)
    left = remaining_quota(used, quota, safety_ratio)
    return (
        "仓库附件配额不足，请先清理历史附件\n"
        "  · 本次需要新增: %s\n"
        "  · 当前已占用: %s\n"
        "  · 可用上限  : %s（总配额 %s，扣除 %.0f%% 安全余量）\n"
        "  · 当前剩余  : %s\n"
        "  · 处置建议  : 删除 Gitee 上不再需要的旧发行版附件后重跑"
        % (
            format_mb(needed),
            format_mb(used),
            format_mb(limit),
            format_mb(quota),
            (1 - safety_ratio) * 100,
            format_mb(left),
        )
    )
