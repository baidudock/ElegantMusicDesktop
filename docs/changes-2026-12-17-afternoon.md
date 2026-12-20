# 变更说明：搜索键统一提取 + 换源映射落盘（2026-12-17 下午）

> 批次：五批
> 触发来源：用户 14:23 明确的两条指令
> 状态：已部署便携版（`release/portable`，15:57），**未提交、未发版**
> 配套设计文档：[`architecture/search-key-extraction.md`](./architecture/search-key-extraction.md)
> 验证结果：单测 1579 项 / 0 失败；真机 7 套验收脚本全绿；tsc 0 error；eslint 0 error

---

## 零、摘要

本批改动解决两个用户可感知的问题：

| 问题 | 现象 | 解法 |
| --- | --- | --- |
| **搜索口径不一** | 同一首歌在不同入口搜出完全不同的结果（主搜索框能找到原唱，MV 搜索却搜到一堆改编版） | 新建 `core/search-key/` 统一出口，**八条搜索链路全部接入** |
| **换源不记忆** | 源失效后跨平台换源能播，但重启就忘，下次播同一首歌又要重新搜一遍 | 新建 `core/source-map/`，映射**落盘**并新增**播放前查映射** |

两条指令的原文：

> 「本项目当中，所有的搜索，无论直接点击按钮，还是右击弹出菜单，包括搜索歌曲、歌词、MV 等等，都必须先提取歌曲名和歌手名再搜索」
>
> 「换源后必须记住并覆盖失效源，不然下次播同一首歌又要搜」

---

## 一、搜索键统一提取

### 1.1 改造前的现状

应用里有八条「拿歌名去检索」的链路，各自拼检索词，口径不一：

| 链路 | 改造前 | 问题 |
| --- | --- | --- |
| 主搜索框 | `extractSearchQuery` | 只剥标签，不拆歌名/歌手 |
| 搜歌词弹窗 | `getSearchKeyword` | 同上 |
| 智能歌词 | `buildSearchQueries` | 同上 |
| 听歌识曲 | `buildSearchQueries` | 同上 |
| MV 搜索弹窗 | `[title, artist].join(" ")` | **完全未清洗** |
| MV 自动匹配 | `getSearchTitle` | 只剥修饰词 |
| 找完整版 | 插件拿原始 title | 插件自己拼关键词，全脏 |
| 换源跨平台搜索 | 插件拿原始 title | 同上 |

### 1.2 新增统一出口

新建 `src/renderer/core/search-key/`：

| 文件 | 职责 |
| --- | --- |
| `pure.ts` | 纯逻辑：分层提取、歌手摘除、条目副本构造（**32 个单测**） |
| `index.ts` | 装配层：接语料库、用户覆盖信息、设置开关 |

提取强度按**语料库投票优先**分层降级：

```
1. 用户手动改过的 meta   → 用户自己定的，最可信
2. 语料库投票命中        → 同一首歌在不同音源下的规范写法
3. 启发式提取            → 剥修饰词、拆尾部歌手
4. 只剥标签              → 至少去掉画质/版本标注
5. 原样                  → 什么都不确定时不动
```

**语料库**（`core/track-title/`）是本地歌单 / 收藏 / 本地音乐构成的平行语料：
同一首歌在不同音源下的 `(title, artist)` 互为标准答案，投票即可得规范写法。
它能正确判 `Hung Up- Madonna` 的连字符方向（`Madonna - Hung Up` 是反的），
靠的是「这个歌手在库里出现过」这种纯语法区分不了的事实。

产出结构：

```ts
interface ISearchKey {
    title: string;      // 干净的歌名
    artist: string;     // 干净的歌手
    keyword: string;    // 检索词「歌名 歌手」
    source: "meta" | "corpus" | "extract" | "clean" | "raw";
    confidence: number;
    originalTitle: string;
    originalArtist: string;
}
```

`title` 与 `artist` 分开给，是因为插件的关键词矩阵需要分别用这两个值；
`keyword` 是给「只接受一个检索词」的调用方用的。

### 1.3 关键取舍：歌手名永远保留

平台搜索是**联合匹配** —— 「歌名 + 歌手」命中的是「原唱 / 翻唱 / 演奏版」的**聚合条目**。
剥掉歌手会让正版沉底（实测：搜 `晴天` 正版掉到第 4 名，搜 `晴天 - 周杰伦` 第 2 名就是正版）。

所以清洗只剥**标签**，永远保留歌手。这条与既有文档
[`architecture/search-query-cleaning.md`](./architecture/search-query-cleaning.md) 一致。

### 1.4 主搜索框走另一条路径

用户手打的是**自由文本**，不是某首歌的元数据 —— 可能搜歌名、可能搜歌单名、可能搜 UP 主名。
所以主搜索框走 `buildFreeTextQuery`：剥标签 → 试「歌名 - 歌手」拆分（语料库佐证）→ 拆不出就原样用。

### 1.5 八条链路接入明细

| 链路 | 改动点 | 怎么用 |
| --- | --- | --- |
| 主搜索框 | `search-view/hooks/useSearch.ts` | `getFreeTextQuery(query)` |
| 搜歌词弹窗 | `Modal/SearchLyric/index.tsx` + `hooks/useSearchLyric.ts` | 预填用 `getSearchKeyFor(item).keyword` |
| 智能歌词 | `core/smart-lyric/index.ts` | 新增 `buildLyricQueries`：搜索键优先，`buildSearchQueries` 兜底 |
| 听歌识曲 | 同上（走 `searchLyricCandidatesByText`） | 同上 |
| MV 搜索弹窗 | `Modal/MusicVideoSearch/index.tsx` | `defaultKeyword` 改用 `getSearchKeyFor(item).keyword` |
| MV 自动匹配 | `core/mv-match/index.ts` | `getSongForMvMatch` 与 `searchMvCandidates` 都走搜索键 |
| 找完整版 | `core/music-full-version/index.ts` | `searchAlternativeItems` 传 keyword **且**给插件清洗后的条目副本 |
| 换源跨平台搜索 | 同上（复用 `searchAlternativeItems`） | 同上 |

### 1.6 两处不能省的细节

**「给插件一份清洗后的条目副本」** —— 插件的关键词矩阵是从 `musicItem.title` 拼的
（`歌名 + 歌手` / `歌名 MV` / `官方 MV` / `完整版` …）。只传 keyword 而不改 title，
**矩阵里的每一项都还是脏的**。所以 `getSearchableItem` 会造一份 `title` 已清洗的副本给插件。

**`getMusicAlternatives` 的 keyword 参数一直没人用** —— 插件的
`getMusicAlternatives(musicItem, page, keyword)` 第三个参数就是检索词覆盖，
但应用侧**从来没传过**。本批把清洗后的 keyword 传进去，插件侧不用改就能受益。

---

## 二、换源映射落盘

### 2.1 改造前的三个缺口

| 缺口 | 表现 |
| --- | --- |
| **映射不落盘** | 换源结果只活在内存，重启就忘，下次播同一首歌又要重新搜 |
| **歌单覆盖只认精确匹配** | 旧条目已被移出歌单时，再也覆盖不到 |
| **用户改过的信息随旧条目消失** | 换源后歌名 / 歌手又变回原样 |

### 2.2 一张持久化映射表

```
失效条目 (QQ音乐@123)  →  可用条目 (网易云@456)
```

| 环境 | 存储 |
| --- | --- |
| 桌面版 | Dexie 新表 `musicSourceMap`（`musicSheetDB` 升级到 **1.5**） |
| 网页版 | 服务端 `ILibraryData.musicSourceMap` + `/api/library/source-map` 路由 |

记录结构（`IMusic.IMusicSourceMapItem`）：

```ts
{
    platform: string;    // 失效条目的 platform
    id: string;          // 失效条目的 id
    toPlatform: string;  // 换上去的条目的 platform
    toId: string;        // 换上去的条目的 id
    reason?: string;     // 换源原因（failed / preview / quality，用于排查）
    at?: number;         // 记录时间（毫秒时间戳）
}
```

### 2.3 播放前查映射

`TrackPlayer.playIndex` 在取源**之前**查映射：命中就把队列里的条目原地换成目标条目，
**直接播，不走取源流程** —— 更不会触发跨平台搜索。

目标条目不在本地库时（搜索结果直接播的那种）跳过映射，照常走取源流程，失败时再走换源救援。

### 2.4 歌单覆盖升级为两把钥匙

| 钥匙 | 命中条件 | 为什么需要 |
| --- | --- | --- |
| 精确匹配 | 歌单里存的就是这个 platform@id | 常规情况 |
| 映射匹配 | 歌单里存的是「映射链上除末端外的某一层」 | 旧条目已被移出歌单，精确匹配找不到 |

### 2.5 映射会成链，必须走到末端

映射不是一对一，是可能成链的：

```
QQ音乐@123（失效） → 网易云@456（也失效） → 酷狗@789（最终可用）
```

第一轮换源时 `网易云@456` 能播；第二轮它自己也失效了，换成 `酷狗@789`。
这时播 `QQ音乐@123` 必须直接用 `酷狗@789` —— 用中间那层 `网易云@456` 会又播不出来。

所以查映射要**沿链走到末端**（`core/source-map/pure.ts` 的 `walkChain`），并且：

- **防成环**：`A→B→A` 时停在环上，链不可信 → 不给结论（走正常取源流程）；
- **限深**：`MAX_CHAIN_DEPTH = 8`，超长链当脏数据处理；
- **末端不可覆盖**：末端是最终可用的那个，只覆盖除末端外的各层。

`getStaleChainRefs` 返回的就是「链上除末端外的各层」——
歌单覆盖用它，这些旧条目留在歌单里下次播就会又撞上失效源。

### 2.6 目标条目顺手入库

换源目标**不一定在本地歌曲库里** ——「从搜索结果直接播」的歌从来没进过歌单，
换源时新条目也就没有入库。映射表只记 `platform@id`，
光靠它拿不到条目的完整信息（歌名、歌手、时长），映射等于白记。

所以 `rememberSourceMap` 会顺手 `songStore.music.put(to)` 把目标条目入库，
并在内存里留一份副本 —— 播放前查映射能直接拿到可用条目，不用等一次数据库读。

### 2.7 元数据迁移

换源时把旧条目的 meta（用户手动改过的歌名 / 歌手 / 专辑）迁到新条目。
新条目上已有自己的覆盖信息时**不覆盖** —— 保留用户后来的修改。

实现：`core/music-meta/index.ts` 的 `migrateMusicMeta`（逐字段检查，新条目已有该字段则跳过）。

---

## 三、改动文件清单

### 新增（6 个）

| 文件 | 说明 |
| --- | --- |
| `src/renderer/core/search-key/pure.ts` | 搜索键提取纯逻辑 |
| `src/renderer/core/search-key/pure.test.ts` | 32 个单测 |
| `src/renderer/core/search-key/index.ts` | 装配层：接语料库 / meta / 开关 |
| `src/renderer/core/source-map/pure.ts` | 映射链纯逻辑（`walkChain` / `getStaleChainRefs`） |
| `src/renderer/core/source-map/pure.test.ts` | 19 个单测 |
| `src/renderer/core/source-map/index.ts` | 落盘 / 查询 / 批量记 / 诊断桥 |
| `scripts/verify-source-map.js` | 真机验收（17 项断言） |
| `docs/architecture/search-key-extraction.md` | 设计文档 |
| `docs/changes-2026-12-17-afternoon.md` | **本文档**（变更说明） |

### 修改

| 领域 | 文件 |
| --- | --- |
| 存储层 | `core/db/music-sheet-db.ts`（Dexie 1.5 新表）、`core/db/song-store-dexie.ts`、`core/db/song-store-http.ts`、`core/db/song-store-types.ts` |
| 服务端 | `server/library/{routes,ops,store,types,pure.ts,pure.test.ts}`、`common/library-format.ts` |
| 类型 | `types/media.d.ts`（`IMusicSourceMapItem`） |
| 播放链路 | `core/track-player/index.ts`（播放前查映射 + 记映射 + 元数据迁移） |
| 换源/找完整版 | `core/music-full-version/index.ts`（两把钥匙覆盖 + 传 keyword） |
| MV | `core/mv-match/index.ts` |
| 歌词 | `core/smart-lyric/index.ts`（`buildLyricQueries`） |
| 界面 | `Modal/templates/{MusicAlternatives,MusicVideoSearch,SearchLyric}/`、`search-view/hooks/useSearch.ts` |
| 启动装配 | `document/bootstrap.ts`（`setupSourceMap()` 入初始化队列 + `installSourceMapBridge()` 挂诊断桥） |
| 其它 | `core/music-meta/index.ts`、`scripts/lib/acceptance-harness.js`（B50 根治） |

---

## 四、验证

### 单元测试

| 模块 | 断言数 |
| --- | --- |
| `search-key/pure.test.ts` | 32 |
| `source-map/pure.test.ts` | 19 |
| 全量 `npm test` | **1579 通过 / 0 失败 / 6 cancelled** |

`cancelled 6` 是既有 hook 问题，与本批改动无关。

### 真机验收（全部通过）

| 脚本 | 结果 | 覆盖 |
| --- | --- | --- |
| `verify:source-map` | **17/17** | 映射落盘、重启后仍在、播放前查映射、歌单覆盖、清除 |
| `verify:source-fallback` | 10/10 | 换源兜底 |
| `verify:bilingual` | 35/35 | 双语匹配无回归 |
| `verify:mv-match` | 21/21 | MV 自动匹配无回归 |
| `verify:track-title` | 22/22 | 歌名提取无回归 |
| `verify:artist-candidates` | 28/28 | 歌手候选无回归 |
| `verify:desktop` | 7/7 | 桌面版冒烟 |

### 静态检查

| 检查 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | ✅ 0 错误 |
| `npm run verify:conventions` | ✅ 通过（pure 模块 72 个） |
| `npx eslint ./src --no-fix` | ✅ 0 error（271 warning 为历史遗留基线） |

---

## 五、过程中发现并修掉的三个缺陷

这三处是自查发现的**真实缺陷**，不是设计变更：

### 5.1 映射白记（目标条目不在本地库）

换源目标没入库时，映射只记了 `platform@id`，但查不到条目完整信息（歌名、歌手、时长），
下次播旧条目拿不到可用条目 —— 映射等于白记。

**修复**：`rememberSourceMap` 顺手 `songStore.music.put(to)` 入库，并在内存留副本。

### 5.2 映射成链时用中间层（会又播不出来）

多轮换源后映射成链，若查映射只取一层（直接边），会拿到中间那层已失效的条目。

**修复**：`walkChain` 沿链走末端，附防成环与限深 8。

### 5.3 `getStaleChainRefs` 单层映射返回空

歌单覆盖取「该被覆盖的旧条目」时，单层映射（只有一条边）返回空数组 ——
恰好是最常见的情况没覆盖到。

**修复**：重构为基于 `walkChain` 的统一实现。

---

## 六、连带修复：根治 B50

`scripts/lib/acceptance-harness.js` 的 `createIsolatedApp()` 原先只要隔离实例目录存在就**跳过重建**，
硬链接指向的是上一次 package 的旧 bundle —— 重新 package 不会更新隔离实例。

本批排查期间因此出现「诊断桥方法不存在」的假象，**差点误判功能没实现**。

**修复**：改为已存在则先删后重建。

---

## 七、已知边界

- **主搜索框不做语料库拆分时**：语料库没收录的「歌名 - 歌手」不会被拆，
  原样搜（`Some Song- Unknown Artist`）；这是有意的保守边界；
- **插件侧各写各的**：插件自己的关键词矩阵仍可能与本套口径不一致
  （`bilibili-mv` 自带 `stripDecorations`），本批只保证**应用侧传进去的是干净的**；
- **映射目标不在本地库时跳过**：搜索结果直接播的条目没有本地记录，
  拿不到完整信息，换源失败时仍会再搜一次；
- **真机无专项断言**：搜索需要真实网络，不适合放进隔离实例验收，
  真实接口命中率的提升未做端到端测量；
- **换源映射表会单调增长**：目前没有过期清理机制，
  失效条目累积到一定量时需要考虑回收（当前规模不影响使用）。

---

## 八、交付状态

| 项 | 状态 |
| --- | --- |
| 便携版部署 | ✅ 已部署（`release/portable`，15:57） |
| 用户数据 | ✅ 完好（`portable/userData` 12 插件 + 歌单库） |
| Git 提交 | ⏸ 未提交（按用户 12-16 约定攒量） |
| 发版 | ⏸ 未发版（版本号仍为 `1.0.0-beta.23`） |
