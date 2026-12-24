import assert from "node:assert/strict";
import test from "node:test";
import {
    decideMvSearchEntry,
    withTriedMvSearchKey,
    type IMvSearchEntryAction,
} from "./search-entry.pure.ts";

test("decideMvSearchEntry：首次自动匹配，再次手动搜索", () => {
    const empty: ReadonlySet<string> = new Set();
    const first: IMvSearchEntryAction = decideMvSearchEntry(empty, "song-a");
    assert.equal(first, "auto-match");

    const afterFirst = withTriedMvSearchKey(empty, "song-a");
    assert.equal(empty.size, 0);
    assert.equal(decideMvSearchEntry(afterFirst, "song-a"), "manual-search");
    // 换歌后仍从自动匹配开始
    assert.equal(decideMvSearchEntry(afterFirst, "song-b"), "auto-match");
});

test("withTriedMvSearchKey：多次记录互不影响、不重复插入", () => {
    const one = withTriedMvSearchKey(new Set(), "song-a");
    const two = withTriedMvSearchKey(one, "song-b");
    assert.equal(one.size, 1);
    assert.equal(two.size, 2);
    assert.deepEqual([...two], ["song-a", "song-b"]);

    const same = withTriedMvSearchKey(two, "song-a");
    assert.equal(same.size, 2);
});
