"""build_removed_note 的单元测试（放到 tools/gitee_quota/pure.test.py 之外的独立文件）。

原因：build_removed_note 在 sync_gitee_release.py 里，而该文件 import 了
urllib 等标准库并带 __main__ 入口，不适合当纯模块测试。
这里只测纯字符串生成逻辑，直接 import 会被副作用影响，
所以改为独立文件、独立导入。
"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# 直接从源码里抽出被测函数，避免 import 整个同步脚本
import re

SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                   "sync_gitee_release.py")
with open(SRC, encoding="utf-8") as f:
    _src = f.read()

_m = re.search(
    r"^def build_removed_note\(.*?(?=^def |\Z)", _src, re.S | re.M)
assert _m, "未找到 build_removed_note"
_ns = {"_src_gh_repo": None}
exec(compile(_m.group(0), "sync_gitee_release.py", "exec"), _ns)
build_removed_note = _ns["build_removed_note"]

GH = "baidudock/ElegantMusicDesktop"
REMOVED = ["mf-v1.0.0-beta.23", "mf-v1.0.0-beta.24", "mf-v1.0.0-beta.25",
           "mf-v1.0.0-beta.26", "mf-v1.0.0-beta.27"]


class TestBuildRemovedNote(unittest.TestCase):
    def test_empty_returns_empty(self):
        self.assertEqual(build_removed_note(GH, []), "")

    def test_mentions_all_removed_tags(self):
        text = build_removed_note(GH, REMOVED)
        for t in REMOVED:
            self.assertIn(t, text)

    def test_each_tag_has_a_link(self):
        text = build_removed_note(GH, REMOVED)
        for t in REMOVED:
            self.assertIn("https://github.com/%s/releases/tag/%s" % (GH, t), text)

    def test_explains_the_reason(self):
        """必须说明是仓库附件总容量限制，否则用户不知道去 GitHub 的原因。"""
        text = build_removed_note(GH, REMOVED)
        self.assertIn("仓库附件总容量", text)
        self.assertIn("1 GB", text)

    def test_points_to_github_not_gitee(self):
        """链接必须指向 GitHub —— 那些版本已不在 Gitee 上了。"""
        text = build_removed_note(GH, REMOVED)
        self.assertNotIn("gitee.com", text)

    def test_says_site_keeps_only_recent(self):
        text = build_removed_note(GH, REMOVED)
        self.assertIn("本站仅保留最近版本", text)

    def test_uses_blockquote_format(self):
        """说明主体是引用块，每行以 '> ' 开头。"""
        text = build_removed_note(GH, REMOVED)
        for line in text.split("\n"):
            if line.strip():
                self.assertTrue(line.startswith(">"), "非引用行: %r" % line)

    def test_single_tag(self):
        text = build_removed_note(GH, ["mf-v1.0.0-beta.23"])
        self.assertIn("mf-v1.0.0-beta.23", text)
        self.assertEqual(text.count("releases/tag/"), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
