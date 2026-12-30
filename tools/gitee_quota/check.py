#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Gitee 仓库附件配额巡检 —— 定时跑的只读体检脚本。

做什么
------
1. 读出仓库当前已占用的附件字节数（口径与 sync_gitee_release.py 一致）；
2. 按「下一次发版需要多少」判断余量；
3. 打印人可读摘要 + 机器可读结果（给 CI 判定用）；
4. 用**退出码**表达健康度，CI 直接看退出码决定要不要告警。

退出码约定
----------
    0  ok      —— 余量充足（>= 下一次发版所需 + 缓冲）
    1  tight   —— 余量不足以发下一版（但还能再撑一点），**需要处理**
    2  full    —— 配额已满，连最小附件都放不下，**必须处理**
    3  error   —— 巡检本身失败（网络/鉴权/权限），不是配额问题

为什么退出码要区分 tight 与 full
---------------------------------
两者都要人处理，但严重程度不同：full 意味着下一次发版的 Gitee 同步
**必然失败**；tight 意味着再攒一两个版本就会到那个状态。
分开才能让告警分级，而不是等到发版当天才炸。

与 sync_gitee_release.py 的关系
-------------------------------
判定逻辑（算余量、判状态）在纯模块 gitee_quota/pure.py，
本脚本只做 I/O 与汇报，不重复实现判定。

环境变量
--------
    GITEE_TOKEN      必需，Gitee 私人令牌
    GITEE_OWNER      缺省 gastation
    GITEE_REPO       缺省 ElegantMusicDesktop
    QUOTA_RESERVE_MB 预留缓冲（缺省 160，约等于一次发版的三件套体积）

用法
----
    python tools/gitee_quota/check.py
    python tools/gitee_quota/check.py --json          # 只输出 JSON
    python tools/gitee_quota/check.py --owner x --repo y
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from pure import (  # noqa: E402
    GITEE_REPO_QUOTA,
    MIN_ASSET_SIZE,
    classify,
    format_mb,
    remaining_quota,
)

GITEE_API = "https://gitee.com/api/v5"
TIMEOUT = 60

# 一次发版的三件套（payload + 离线安装器 + 在线安装器）约 158.6 MB，
# 留一点余量，缺省按 160 MB 计。
DEFAULT_RESERVE_MB = 160

EXIT_OK = 0
EXIT_TIGHT = 1
EXIT_FULL = 2
EXIT_ERROR = 3


def api_get(path: str, token: str, attempts: int = 3):
    """GET 一个 Gitee API 端点。

    Gitee 边缘节点偶发 404（不是 401/403/429，所以任何「鉴权失败」或
    「限速」判据都捕获不到，见 PITFALLS B82）—— 重试即可。
    """
    url = "%s%s%saccess_token=%s" % (
        GITEE_API, path, "&" if "?" in path else "?", token)
    last = None
    for attempt in range(1, attempts + 1):
        try:
            req = urllib.request.Request(url, headers={
                "Accept": "application/json",
                "User-Agent": "gitee-quota-check",
            })
            with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
                return json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as exc:
            last = exc
            # 4xx（除 429）是请求本身有问题，重试无意义
            if exc.code < 500 and exc.code != 429:
                raise
        except Exception as exc:  # noqa: BLE001
            last = exc
        if attempt < attempts:
            import time
            time.sleep(2 * attempt)
    raise last if last else RuntimeError("请求失败")


def fetch_usage(owner: str, repo: str, token: str):
    """读出仓库的附件占用。

    返回 (已用字节, 各发行版的附件明细)。
    口径：各发行版 release 附件之和；Gitee 自动附加的源码包不计入。
    """
    rels = api_get("/repos/%s/%s/releases?per_page=100" % (owner, repo), token)
    if not isinstance(rels, list):
        raise RuntimeError("发行版列表返回异常：%r" % str(rels)[:200])
    used = 0
    detail = []
    for rel in rels:
        rid = rel.get("id")
        if not rid:
            continue
        assets = api_get(
            "/repos/%s/%s/releases/%s/attach_files" % (owner, repo, rid), token)
        size = sum(int(a.get("size") or 0) for a in assets)
        used += size
        detail.append({
            "tag": rel.get("tag_name"),
            "assets": len(assets),
            "bytes": size,
            "names": [a.get("name") for a in assets],
        })
    return used, detail


def build_report(used: int, detail: list, reserve_bytes: int, quota: int = GITEE_REPO_QUOTA) -> dict:
    """组装机器可读报告。判定复用纯模块，不在这里重新实现。

    状态映射（classify 的三态 -> 本脚本的语义）：
        classify "short" -> "tight"  发版所需放不下，但还没到「连最小件都不行」
        classify "tight" -> "tight"  余量不足一个最小附件
        classify "ok"    -> "ok"     余量充足
    另有一条更严的规则：剩余连一个最小附件都放不下 -> "full"，
    因为那种状态下**任何**上传都会失败。
    """
    left = remaining_quota(used, quota)
    # classify 问的是「这次要新增 reserve_bytes 放不放得下」
    raw = classify(reserve_bytes, used, quota)
    if left < MIN_ASSET_SIZE:
        # 剩余不足一个最小附件 —— 连最小的都传不上去，属于最严重
        status = "full"
    elif raw == "ok":
        status = "ok"
    else:
        status = "tight"
    return {
        "used_bytes": used,
        "used_mb": round(used / 1048576.0, 1),
        "quota_bytes": quota,
        "quota_mb": round(quota / 1048576.0, 1),
        "remaining_bytes": left,
        "remaining_mb": round(left / 1048576.0, 1),
        "used_percent": round(used * 100.0 / quota, 1),
        "reserve_bytes": reserve_bytes,
        "reserve_mb": round(reserve_bytes / 1048576.0, 1),
        "status": status,
        "releases": sorted(detail, key=lambda d: d["tag"] or ""),
    }


def print_human(report: dict) -> None:
    print("=== Gitee 仓库附件配额巡检 ===")
    print("已占用    : %s / %s (%.1f%%)"
          % (format_mb(report["used_bytes"]), format_mb(report["quota_bytes"]),
             report["used_percent"]))
    print("可用上限  : %s" % format_mb(report["remaining_bytes"]))
    print("发版预留  : %s（一次发版三件套）" % format_mb(report["reserve_bytes"]))
    print("")
    print("发行版明细：")
    for r in report["releases"]:
        print("  %-24s %2d 附件 %8s" % (r["tag"], r["assets"], format_mb(r["bytes"])))
    print("")
    status = report["status"]
    if status == "ok":
        print("状态：ok —— 余量充足，可正常发版")
    elif status == "tight":
        print("状态：tight —— 余量不足以发下一版")
        print("  可用 %s，发版需要 %s，差 %s"
              % (format_mb(report["remaining_bytes"]),
                 format_mb(report["reserve_bytes"]),
                 format_mb(report["reserve_bytes"] - report["remaining_bytes"])))
        print("  建议：删除 Gitee 上不再需要的旧发行版附件后重跑")
    else:
        print("状态：full —— 配额已满，连最小附件都放不下")
        print("  可用 %s < 最小附件 %s"
              % (format_mb(report["remaining_bytes"]), format_mb(MIN_ASSET_SIZE)))
        print("  建议：立即清理 Gitee 上的历史发行版附件")
    print("")


def main() -> int:
    ap = argparse.ArgumentParser(description="Gitee 仓库附件配额巡检")
    ap.add_argument("--owner", default=os.environ.get("GITEE_OWNER", "gastation"))
    ap.add_argument("--repo", default=os.environ.get("GITEE_REPO", "ElegantMusicDesktop"))
    ap.add_argument("--json", action="store_true", help="只输出 JSON")
    ap.add_argument("--reserve-mb", type=int,
                    default=int(os.environ.get("QUOTA_RESERVE_MB", DEFAULT_RESERVE_MB)),
                    help="发版预留缓冲（MB），缺省 %d" % DEFAULT_RESERVE_MB)
    args = ap.parse_args()

    token = os.environ.get("GITEE_TOKEN", "").strip()
    if not token:
        print("! 未配置 GITEE_TOKEN，无法巡检", file=sys.stderr)
        return EXIT_ERROR

    try:
        used, detail = fetch_usage(args.owner, args.repo, token)
    except Exception as exc:  # noqa: BLE001
        print("! 巡检失败：%s" % exc, file=sys.stderr)
        return EXIT_ERROR

    report = build_report(used, detail, args.reserve_mb * 1048576)

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print_human(report)

    return {
        "ok": EXIT_OK,
        "tight": EXIT_TIGHT,
        "full": EXIT_FULL,
    }.get(report["status"], EXIT_OK)


if __name__ == "__main__":
    sys.exit(main())
