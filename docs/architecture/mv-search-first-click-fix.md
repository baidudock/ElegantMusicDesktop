# 「搜索 MV」第一次点击不自动匹配 —— 根因与修复

日期：2026-12-25
范围：`src/renderer/core/mv-match/`、`src/renderer/components/Modal/templates/MusicVideoSearch/`、`src/renderer/document/commands.ts`、`deploy/plugins/bilibili-mv.js`

## 一、现象与要求

用户实测：**第一次点「搜索 MV」，没有自动匹配**，屏幕出现「没找到足够可信的 MV，请手动选择」；
**第二次点「搜索 MV」才进入人工选定**。

要求（用户明确）：**第一次点就要自动匹配；匹配不可信或失败时，当场就能人工选定**，
不许要求点第二次。

## 二、根因（四条叠加，缺一不可解释现象）

### 2.1 插件候选的 `artist` 填的是 UP 主名，与歌曲歌手不同源

`deploy/plugins/bilibili-mv.js` 的 `toMusicItem()`：

```js
artist: video.author || '',   // B 站 UP 主名
```

而插件筛候选用的强信号恰恰是「标题里有歌手名」（`titleHasArtist`），
**筛的时候认歌手，输出的时候把 UP 主名填进 `artist`**。

评分公式（`pure.ts`）里歌手占 0.22：

```
0.42×名字 + 0.22×歌手 + 0.28×时长 + 0.08×官方标记 − 0.30×错版扣分
```

UP 主名与歌曲歌手做相似度比对，这一项**永远在扣分、从不加分**。

### 2.2 歌名短时，被候选标题的前后缀稀释

bigram Dice 衡量的是「整个标题与歌名有多像」。B 站 MV 标题几乎总带前后缀：

```
「陈奕迅」新歌《孤勇者》Mv          → 歌名「孤勇者」只占 3 字，相似度 0.44
【4K/HDR珍藏】陈奕迅《孤勇者》，谁说站在光里的才算英雄？  → 0.17
```

歌名只有两三个字时，标题越花哨，名字这一项越拿不到分 ——
明明是这首歌的 MV，却过不了 `MIN_TITLE_SCORE = 0.58` 这一关。
插件筛候选用的是「歌名要完整出现在标题里」，评分器却用 Dice，两套口径。

### 2.3 自动匹配失败的两个分支只弹一句 toast，不给候选列表

`run.ts` 此前：

- `status === "unsupported"`（没有插件支持 MV 检索）→ 只 `toast.info`，**不开弹窗**；
- `catch`（插件抛错、检索超时）→ 只 `toast.error`，**不开弹窗**。

这两种情况下用户第一次点击手里**什么都没有**。

### 2.4 入口状态机在结果未知前就把歌曲标记为「已试过」

`entry.ts`：

```js
if (decideMvSearchEntry(autoMatchTriedKeys, key) === "auto-match") {
    autoMatchTriedKeys = withTriedMvSearchKey(autoMatchTriedKeys, key);  // 先记
    return runAutoMatchMv(musicItem);                                   // 后跑
}
```

第一次点击被独占给自动匹配。自动匹配一旦空手而归（2.3），
用户**必须再点一次**才进 `manual-search` 分支拿到候选列表 ——
这就是「第二次点击搜索 MV 才让人工选定」的由来。

### 2.5 附带缺陷：弹窗内点搜索按钮没反应

`MusicVideoSearch/index.tsx`：

```js
setSubmittedKeyword(value === defaultKeyword ? null : value);
```

关键词与默认关键词相同时 `submittedKeyword` 仍是 `null`，与初值相同 →
**状态不变 → effect 不重跑 → 检索不发生**。用户在弹窗里点放大镜毫无反应。

### 2.6 附带缺陷：三个入口两套行为

- 详情页按钮、列表右键菜单 → 走 `handleSearchMv`（首次自动匹配）；
- 快捷键 `SearchMusicVideo` → 直接 `showModal("MusicVideoSearch")`（直接弹候选列表）。

同一个功能，快捷键与按钮表现不一致。

## 三、真实数据基线（修复前后对照）

用用户已装的 B 站 MV 插件（`userData/musicfree-plugins/bvt6luRwn5WmmJ12CUZqa.js`，v1.3.0）
对四首真实歌曲跑 `getMusicVideoCandidates`，逐条打分（2026-12-25）：

| 歌曲 | 修复前 confident | 修复后 confident | 候选总数 |
| --- | --- | --- | --- |
| 晴天 - 周杰伦 | 0 | 3 | 20 |
| 孤勇者 - 陈奕迅 | 0 | 5 | 20 |
| 海阔天空 - Beyond | 6 | 12 | 20 |
| 爱你 - Beyond | 0 | 0 | 20 |
| **合计** | **6** | **20** | **80** |

「爱你」修复后仍为 0 是**正确**的：B 站上候选全是王心凌、郭富城的同名歌，
插件找不到 Beyond 那首，这本来就该交给人工选。

## 四、改动清单

| 文件 | 改动 |
| --- | --- |
| `src/renderer/core/mv-match/pure.ts` | ① 新增 `mvTitleMentionsSong()`：歌名作为完整词段出现在标题里时，名字维度取足分（0.92），不再被前后缀稀释；② 新增 `mvTitleMentionsArtist()`：标题里出现歌曲歌手名时，歌手维度取满分（`artistFromTitle`）；③ 新增 `artistMismatch` 一票否决：候选自称是别的歌手就不自动播；④ 时长闸门 `MIN_DURATION_SCORE` 0.4 → 0.7，且**只对「两边都有时长」生效**，缺失时长仍按中性分 0.5 放行。权重与总阈值 0.72 一律未动。 |
| `src/renderer/core/mv-match/run.ts` | `unsupported` 与异常两个分支改为**当场打开候选列表**；`openMvCandidates` 增加 `hint` 参数，只有低置信度才带「请手动选择」提示条。 |
| `src/renderer/components/Modal/templates/MusicVideoSearch/index.tsx` | 引入 `searchSeq` 计数器，点搜索无条件 +1，强制检索重跑；`initialItems` 捷径只在 `searchSeq === 0` 时生效（用户主动搜过就走真实检索）。 |
| `src/renderer/document/commands.ts` | 快捷键 `SearchMusicVideo` 改走 `handleSearchMv`，与按钮、右键菜单统一。 |
| `deploy/plugins/bilibili-mv.js` | 标题命中歌曲歌手名时，候选 `artist` 改填歌手本人（不再填 UP 主名），列表「歌手」列与评分口径都对得上。 |
| `scripts/verify-mv-match.js` | 新增七组断言：UP 主名场景的歌手分、短歌名分段匹配、同名歌歌手否决、搜索按钮确实重检索、无插件时也开候选列表。 |
| `src/renderer/core/mv-match/pure.test.ts` | 新增六组单测：分段匹配边界、UP 主名场景拿满分、无歌手名不给额外分、歌手否决、时长缺失不否决、时长明显不符否决。 |

## 五、验收

| 项 | 结果 |
| --- | --- |
| `npm test` | 2011/2011 |
| `tsc --noEmit` | 0 error |
| `eslint ./src` | 0 error（295 历史 warning） |
| `verify:conventions` | 通过 |
| `verify:mv-match`（真机，隔离实例） | **28/28** |

## 六、遗留与边界

- **插件改动对已装插件不生效**：桌面端插件装在 `userData/musicfree-plugins/`，不从
  `deploy/plugins/` 自动同步；`deploy/plugins/` 是服务端 seed 用的官方源。
  本次修复**不依赖**插件更新 —— 评分层的修正走 `src/`，重新打包后立即生效；
  插件那处是「本来就该对」的修正，对新装/服务端 seed 的插件生效。
- **阈值未放松**：总阈值 0.72、名字 ≥0.58 三道闸门原样保留，
  现场版、翻唱、字幕版、伴奏仍由 `WRONG_VERSION_RE` 扣 0.30。
  时长闸门 0.4 → 0.7 是**收紧**，且只拦「时长存在但明显不符」，不拦「时长缺失」。
- **歌手否决闸门的三种例外**：候选没写歌手（中性）、候选写的就是这位歌手、
  标题里直接出现这位歌手 —— 都不算矛盾。
- **短歌名误命中**：「爱你」「晴天」这类通用歌名会召回别人的同名 MV，
  由 2.3 的歌手否决闸门兜住；实测「爱你 - Beyond」的 20 条候选全部被正确否决。

## References

| 来源 | 日期 | 层级 |
| --- | --- | --- |
| 本仓库 `src/renderer/core/mv-match/pure.ts`、`run.ts`、`entry.ts` | 2026-12-25 读取 | 项目内部 |
| 本仓库 `deploy/plugins/bilibili-mv.js` | 2026-12-25 读取 | 项目内部 |
| 本仓库 `scripts/verify-mv-match.js`（真机验收） | 2026-12-25 | 项目内部 |
| 用户已装插件 `bvt6luRwn5WmmJ12CUZqa.js`（B 站 MV v1.3.0）真实检索结果 | 2026-12-25 实测 | 本地实测 |
