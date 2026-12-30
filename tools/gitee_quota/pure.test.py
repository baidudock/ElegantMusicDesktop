#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gitee_quota/pure.py 的单元测试。

跑法：``python tools/gitee_quota/pure.test.py``

重点覆盖边界：正好放得下 / 差 1 字节 / 已超用 / 需要为 0。
这些是最容易在胶水代码里写错的地方。
"""

from __future__ import annotations

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from pure import (  # noqa: E402
    GITEE_MAX_ASSET,
    GITEE_REPO_QUOTA,
    MIN_ASSET_SIZE,
    QUOTA_SAFETY_RATIO,
    classify,
    describe_shortage,
    effective_quota,
    fits,
    format_mb,
    remaining_quota,
    split_affordable,
)

MB = 1024 * 1024


class TestConstants(unittest.TestCase):
    def test_repo_quota_is_one_gib(self):
        """社区版单仓库附件总容量是 1 GB。"""
        self.assertEqual(GITEE_REPO_QUOTA, 1024 * MB)

    def test_max_asset_is_100_mib(self):
        """单附件上限 100 MB。"""
        self.assertEqual(GITEE_MAX_ASSET, 100 * MB)

    def test_safety_ratio_leaves_headroom(self):
        """安全余量必须小于 1，否则等于没有余量。"""
        self.assertLess(QUOTA_SAFETY_RATIO, 1.0)
        self.assertGreater(QUOTA_SAFETY_RATIO, 0.9)

    def test_min_asset_size_positive(self):
        self.assertGreater(MIN_ASSET_SIZE, 0)


class TestEffectiveQuota(unittest.TestCase):
    def test_applies_safety_ratio(self):
        self.assertEqual(effective_quota(1000, 0.9), 900)

    def test_default_quota_with_default_ratio(self):
        self.assertEqual(effective_quota(), int(GITEE_REPO_QUOTA * QUOTA_SAFETY_RATIO))

    def test_less_than_total(self):
        self.assertLess(effective_quota(), GITEE_REPO_QUOTA)


class TestRemainingQuota(unittest.TestCase):
    def test_fresh_repo_has_full_quota(self):
        self.assertEqual(remaining_quota(0), effective_quota())

    def test_partially_used(self):
        used = 500 * MB
        self.assertEqual(remaining_quota(used), effective_quota() - used)

    def test_exhausted_returns_zero(self):
        self.assertEqual(remaining_quota(effective_quota()), 0)

    def test_over_used_never_negative(self):
        """已超用时返回 0，绝不能返回负数（负数会被当成「还有空间」）。"""
        self.assertEqual(remaining_quota(GITEE_REPO_QUOTA * 2), 0)
        self.assertGreaterEqual(remaining_quota(GITEE_REPO_QUOTA * 2), 0)

    def test_never_negative_for_any_overflow(self):
        for used in [effective_quota(), effective_quota() + 1, GITEE_REPO_QUOTA,
                     GITEE_REPO_QUOTA * 10]:
            self.assertGreaterEqual(remaining_quota(used), 0)


class TestFits(unittest.TestCase):
    def test_zero_needed_always_fits(self):
        """新增 0 字节恒可放下（否则「附件都已存在」的重跑会被误判为失败）。"""
        self.assertTrue(fits(0, used=0))
        self.assertTrue(fits(0, used=GITEE_REPO_QUOTA))

    def test_small_need_fits(self):
        self.assertTrue(fits(10 * MB, used=0))

    def test_exact_fit_fits(self):
        """正好等于剩余量应放得下。"""
        used = 100 * MB
        left = remaining_quota(used)
        self.assertTrue(fits(left, used))

    def test_one_byte_over_does_not_fit(self):
        """差 1 字节就不能放 —— 边界必须严格。"""
        used = 100 * MB
        left = remaining_quota(used)
        self.assertFalse(fits(left + 1, used))

    def test_exceeds_total_quota(self):
        self.assertFalse(fits(GITEE_REPO_QUOTA, used=0))

    def test_fits_when_repo_over_used_but_need_zero(self):
        self.assertTrue(fits(0, used=GITEE_REPO_QUOTA * 2))


class TestClassify(unittest.TestCase):
    def test_ok_when_room_to_spare(self):
        self.assertEqual(classify(10 * MB, used=0), "ok")

    def test_short_when_exceeds(self):
        self.assertEqual(classify(GITEE_REPO_QUOTA, used=0), "short")

    def test_short_when_one_byte_over(self):
        used = 100 * MB
        self.assertEqual(classify(remaining_quota(used) + 1, used), "short")

    def test_zero_need_is_ok_even_when_repo_full(self):
        self.assertEqual(classify(0, used=GITEE_REPO_QUOTA), "ok")

    def test_tight_when_less_than_min_asset_left(self):
        """剩余不足一个最小附件时预警 —— 此时下一个版本几乎必然失败。"""
        used = effective_quota() - (MIN_ASSET_SIZE - 1)
        self.assertEqual(classify(1, used), "tight")

    def test_not_tight_when_exactly_min_asset_left(self):
        used = effective_quota() - MIN_ASSET_SIZE
        self.assertEqual(classify(1, used), "ok")

    def test_all_statuses_are_known(self):
        seen = {classify(0, 0),
                classify(1, effective_quota()),
                classify(1, effective_quota() - 1)}
        self.assertTrue(seen <= {"ok", "tight", "short"})


class TestSplitAffordable(unittest.TestCase):
    def test_all_fit_when_empty_repo(self):
        assets = [{"name": "a", "size": 10 * MB}, {"name": "b", "size": 20 * MB}]
        affordable, rejected = split_affordable(assets, used=0)
        self.assertEqual(len(affordable), 2)
        self.assertEqual(rejected, [])

    def test_nothing_fits_when_repo_full(self):
        assets = [{"name": "a", "size": 10 * MB}]
        affordable, rejected = split_affordable(assets, used=GITEE_REPO_QUOTA)
        self.assertEqual(affordable, [])
        self.assertEqual(len(rejected), 1)

    def test_smaller_assets_are_preferred(self):
        """贪心按体积从小到大装入，小文件优先保住。

        场景：剩余约 814 MB，大文件 900 MB 单独就放不下，小文件 5 MB 能放下。
        """
        assets = [
            {"name": "big", "size": 900 * MB},
            {"name": "small", "size": 5 * MB},
        ]
        used = 200 * MB
        affordable, rejected = split_affordable(assets, used=used)
        self.assertEqual([a["name"] for a in affordable], ["small"])
        self.assertEqual([a["name"] for a in rejected], ["big"])

    def test_both_fit_when_quota_is_large_enough(self):
        """剩余足够时两个都放得下（与上一条对照，确认不是无条件拒大文件）。"""
        assets = [
            {"name": "big", "size": 900 * MB},
            {"name": "small", "size": 5 * MB},
        ]
        affordable, rejected = split_affordable(assets, used=0)
        self.assertEqual(len(affordable), 2)
        self.assertEqual(rejected, [])

    def test_zero_sized_asset_is_always_affordable(self):
        assets = [{"name": "empty", "size": 0}]
        affordable, rejected = split_affordable(assets, used=GITEE_REPO_QUOTA)
        self.assertEqual(len(affordable), 1)
        self.assertEqual(rejected, [])

    def test_missing_size_treated_as_zero(self):
        assets = [{"name": "unknown"}]
        affordable, rejected = split_affordable(assets, used=0)
        self.assertEqual(len(affordable), 1)

    def test_total_does_not_exceed_remaining(self):
        assets = [{"name": "a", "size": 100 * MB}, {"name": "b", "size": 100 * MB}]
        used = 800 * MB
        affordable, rejected = split_affordable(assets, used=used)
        total = sum(a["size"] for a in affordable)
        self.assertLessEqual(total, remaining_quota(used))

    def test_empty_input(self):
        affordable, rejected = split_affordable([], used=0)
        self.assertEqual(affordable, [])
        self.assertEqual(rejected, [])


class TestFormatMb(unittest.TestCase):
    def test_one_mib(self):
        self.assertEqual(format_mb(MB), "1.0 MB")

    def test_zero(self):
        self.assertEqual(format_mb(0), "0.0 MB")

    def test_one_gib(self):
        self.assertEqual(format_mb(GITEE_REPO_QUOTA), "1024.0 MB")

    def test_has_unit(self):
        self.assertIn("MB", format_mb(12345))


class TestDescribeShortage(unittest.TestCase):
    def test_mentions_quota_not_single_file_limit(self):
        """文案必须点明是「仓库附件配额」，避免与单文件 100 MB 上限混淆。"""
        text = describe_shortage(200 * MB, used=900 * MB)
        self.assertIn("仓库附件配额", text)
        self.assertIn("清理历史附件", text)

    def test_includes_all_key_numbers(self):
        used = 900 * MB
        needed = 200 * MB
        text = describe_shortage(needed, used=used)
        self.assertIn(format_mb(needed), text)
        self.assertIn(format_mb(used), text)

    def test_mentions_remaining(self):
        text = describe_shortage(200 * MB, used=900 * MB)
        self.assertIn("剩余", text)

    def test_has_actionable_advice(self):
        """必须给出可执行的下一步，不能只陈述失败。"""
        text = describe_shortage(200 * MB, used=900 * MB)
        self.assertIn("建议", text)
        self.assertIn("删除", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
