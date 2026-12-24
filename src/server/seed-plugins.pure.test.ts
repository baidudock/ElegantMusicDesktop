import assert from "node:assert/strict";
import test from "node:test";
import {
    decidePluginFileAction,
    selectPluginsToUpdate,
} from "./seed-plugins.pure.ts";

test("文件不存在 → 更新", () => {
    assert.equal(decidePluginFileAction("a.js", "x", null), "update");
});

test("内容相同 → 跳过（不做无谓写盘）", () => {
    assert.equal(decidePluginFileAction("a.js", "x", "x"), "skip-same");
    assert.equal(
        decidePluginFileAction("a.js", Buffer.from("x"), Buffer.from("x")),
        "skip-same",
    );
});

test("同名但内容不同 → 更新（旧插件残留的核心场景）", () => {
    assert.equal(decidePluginFileAction("a.js", "new", "old"), "update");
    assert.equal(
        decidePluginFileAction("a.js", Buffer.from("new"), Buffer.from("old")),
        "update",
    );
});

test("字符串与 Buffer 混比也能判等", () => {
    assert.equal(
        decidePluginFileAction("a.js", "same", Buffer.from("same")),
        "skip-same",
    );
    assert.equal(
        decidePluginFileAction("a.js", Buffer.from("same"), "same"),
        "skip-same",
    );
});

test("批量判定：只挑出需要更新的", () => {
    const pairs = [
        { name: "same.js", source: "a", existing: "a" },
        { name: "diff.js", source: "b", existing: "old" },
        { name: "new.js", source: "c", existing: null },
    ];
    assert.deepEqual(selectPluginsToUpdate(pairs), ["diff.js", "new.js"]);
});

test("空列表 → 无需更新", () => {
    assert.deepEqual(selectPluginsToUpdate([]), []);
});
