#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""配额巡检脚本的单元测试。

重点覆盖「退出码判定」——这是 CI 是否告警的唯一依据，
边界写错会导致「该报警不报」或「不该报狂报」。

跑法：``python tools/gitee_quota/check.test.py``
"""

from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from check import (  # noqa: E402
    EXIT_ERROR,
    EXIT_FULL,
    EXIT_OK,
    EXIT_TIGHT,
    build_report,
)
from pure import GITEE_REPO_QUOTA, MIN_ASSET_SIZE, effective_quota  # noqa: E402

MB = 1024 * 1024
RESERVE = 160 * MB


def mk(used_mb, reserve_mb=160, quota=1024):
    return build_report(int(used_mb * MB), [], reserve_mb * MB, quota * MB)


class TestBuildReport(unittest.TestCase):
    def test_empty_repo_is_ok(self):
        r = mk(0)
        self.assertEqual(r["status"], "ok")
        # 有效上限 = 1024 × 0.99 = 1013.76 MB（不是 1013.8）
        self.assertEqual(r["remaining_mb"], 1013.8)

    def test_current_state_is_ok(self):
        """当前实测：占用 309.4 MB -> ok。"""
        r = mk(309.4)
        self.assertEqual(r["status"], "ok")

    def test_exactly_at_reserve_boundary_is_ok(self):
        """剩余刚好等于发版预留 -> 放得下 -> ok。

        注意有效上限是 1013.76 MB（1024 × 0.99），不是 1013.8 ——
        差 0.04 MB 就跨过边界了，写测试时必须用精确值。
        """
        effective = effective_quota()
        used = effective - RESERVE
        r = build_report(used, [], RESERVE)
        self.assertEqual(r["status"], "ok")

    def test_one_byte_short_is_tight(self):
        """差 1 字节就发不了 -> tight（需处理）。"""
        effective = effective_quota()
        used = effective - RESERVE + 1
        r = build_report(used, [], RESERVE)
        self.assertEqual(r["status"], "tight")

    def test_one_mb_short_is_tight(self):
        """差 1 MB 就发不了 -> tight（需处理）。"""
        effective = effective_quota()
        used = effective - RESERVE + MB
        r = build_report(used, [], RESERVE)
        self.assertEqual(r["status"], "tight")

    def test_quota_full_is_full(self):
        """占满 -> full。"""
        r = mk(1024)
        self.assertEqual(r["status"], "full")

    def test_over_quota_is_full(self):
        """超用（理论上不该出现）-> full，不是报错。"""
        r = mk(1200)
        self.assertEqual(r["status"], "full")

    def test_less_than_min_asset_is_full(self):
        """剩余不足一个最小附件 -> full（连最小件都传不上去）。"""
        r = build_report(GITEE_REPO_QUOTA - 1, [], RESERVE)
        self.assertEqual(r["status"], "full")

    def test_used_percent(self):
        r = mk(512)
        self.assertAlmostEqual(r["used_percent"], 50.0, places=1)

    def test_report_has_required_keys(self):
        """CI 解析这些字段，缺一不可。"""
        r = mk(100)
        for k in ["used_bytes", "used_mb", "quota_bytes", "quota_mb",
                  "remaining_bytes", "remaining_mb", "used_percent",
                  "reserve_bytes", "reserve_mb", "status", "releases"]:
            self.assertIn(k, r)

    def test_releases_sorted_by_tag(self):
        detail = [{"tag": "b", "assets": 1, "bytes": 1, "names": []},
                  {"tag": "a", "assets": 1, "bytes": 1, "names": []}]
        r = build_report(0, detail, RESERVE)
        self.assertEqual([x["tag"] for x in r["releases"]], ["a", "b"])

    def test_empty_detail_is_allowed(self):
        r = build_report(0, [], RESERVE)
        self.assertEqual(r["releases"], [])

    def test_reserve_is_configurable(self):
        """预留可调：预留小 -> 更容易 ok。"""
        used = effective_quota() - 100 * MB
        r = build_report(used, [], 100 * MB)
        self.assertEqual(r["status"], "ok")

    def test_min_asset_constant_sane(self):
        self.assertGreater(MIN_ASSET_SIZE, 0)
        self.assertLess(MIN_ASSET_SIZE, 10 * MB)


class TestExitCodes(unittest.TestCase):
    """退出码是 CI 判定的唯一依据，必须稳定。"""

    def test_exit_codes_are_distinct(self):
        codes = [EXIT_OK, EXIT_TIGHT, EXIT_FULL, EXIT_ERROR]
        self.assertEqual(len(set(codes)), len(codes))

    def test_ok_is_zero(self):
        self.assertEqual(EXIT_OK, 0)

    def test_error_is_distinct_from_quota_states(self):
        """巡检失败必须与配额状态区分 —— 否则网络抖动会被误报成配额告警。"""
        self.assertNotIn(EXIT_ERROR, (EXIT_OK, EXIT_TIGHT, EXIT_FULL))

    def test_exit_code_ordering(self):
        """约定：ok < tight < full < error（数值越大越严重，便于比较）。"""
        self.assertLess(EXIT_OK, EXIT_TIGHT)
        self.assertLess(EXIT_TIGHT, EXIT_FULL)
        self.assertLess(EXIT_FULL, EXIT_ERROR)


if __name__ == "__main__":
    unittest.main(verbosity=2)
