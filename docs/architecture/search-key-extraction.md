# 搜索键提取：所有搜索都先提取歌名与歌手

> 日期：2026-12-17
> 背景：用户明确要求 ——「本项目当中，所有的搜索，无论直接点击按钮，还是右击弹出菜单，
> 包括搜索歌曲，歌词，MV 等等，都必须先提取歌曲名和歌手名再搜索」。

这篇文档记录**统一提取出口**的设计、口径与各链路接入方式，
以及「换源后记住并覆盖失效源」这条独立改造的落点。

配套：
- [`search-query-cleaning.md`](./search-query-cleaning.md) —— 剥标签的既有逻辑（本文的上游）
- [`search-query-cleaning-gaps.md`](./search-query-cleaning-gaps.md) —— 那套逻辑的盲区

---

## 一、问题：八条链路各写各的

应用里有八条「拿歌名去检索」的链路。改造前它们的检索词口径不一：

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

结果就是**同一首歌在不同链路里搜出完全不同的结果**：
主搜索框能找到原唱，MV 搜索却搜到一堆改编版。

---

## 二、解法：一个统一出口

新建 `src/renderer/core/search-key/`：

| 文件 | 职责 |
| --- | --- |
| `pure.ts` | 纯逻辑：分层提取、歌手摘除、条目副本构造（**32 个单测**） |
| `index.ts` | 装配层：接语料库、用户覆盖信息、设置开关 |

### 提取强度：语料库投票优先

用户选定的口径。按优先级降级：

```
1. 用户手动改过的 meta      → 用户自己定的，最可信
2. 语料库投票命中           → 同一首歌在不同音源下的规范写法
3. 启发式提取               → 剥修饰词、拆尾部歌手
4. 只剥标签                 → 至少去掉画质/版本标注
5. 原样                     → 什么都不确定时不动
```

**语料库**（`core/track-title/`）是本地歌单 / 收藏 / 本地音乐构成的平行语料：
同一首歌在不同音源下的 `(title, artist)` 互为标准答案，投票即可得规范写法。
它能正确判 `Hung Up- Madonna` 的连字符方向（`Madonna - Hung Up` 是反的），
靠的是「这个歌手在库里出现过」这种纯语法区分不了的事实。

### 关键取舍：歌手名永远保留

平台搜索是**联合匹配** —— 「歌名 + 歌手」命中的是「原唱 / 翻唱 / 演奏版」的
**聚合条目**。剥掉歌手会让正版沉底（实测：搜 `晴天` 正版掉到第 4 名，
搜 `晴天 - 周杰伦` 第 2 名就是正版）。

所以清洗只剥**标签**，永远保留歌手。这条与既有文档一致。

#### 2026-12-17 澄清补充：空歌手要从语料库补回真实歌手

用户进一步明确：**所有搜索必须先用「歌名 + 歌手名」共同当搜索词**；
当自动矫正把噪声歌手（如「全球典藏音乐」）清空为 `""` 后，**不能直接拿空歌手去搜**，
而要从语料库补回可信歌手（如 Madonna），用「Hung Up Madonna」去搜。

修复了两个点（详见 `changes-2026-12-17-afternoon.md` 之后的六批记录）：

1. **`buildSearchKey` 的空歌手回退缺陷**：原用 `metaArtist || originalArtist`，
   空串被当成"没设置"而回退到噪声歌手。改为区分「显式清空（`""`）」与「未设置（`undefined`）」
   —— 与 `track-title/pure.ts` 的 `resolveEffectiveMusic` 同一口径。
2. **装配层补歌手**：`getSearchKeyFor` / `getSearchKeyForTarget` 在歌手为空或噪声
   （`artistScore < 0.8`）时，用 `corpusArtistFor` 补回语料库可信歌手。
   判定下沉为纯函数 `applyCorpusArtist`（零依赖、6 单测 + 2 端到端）。
   语料库也没有歌手时退化为「只用干净歌名」，绝不拼噪声歌手。

八条链路全部走装配层函数，修复完整传导；主搜索框手打走 `getFreeTextQuery`（自由文本另一套逻辑）。

### 产出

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

### 主搜索框走另一条路径

用户手打的是**自由文本**，不是某首歌的元数据 ——
可能搜歌名、可能搜歌单名、可能搜 UP 主名。所以主搜索框走
`buildFreeTextQuery`：剥标签 → 试「歌名 - 歌手」拆分（语料库佐证）→ 拆不出就原样用。

---

## 三、接入方式（八条链路）

| 链路 | 改动点 | 怎么用 |
| --- | --- | --- |
| 主搜索框 | `search-view/hooks/useSearch.ts` | `getFreeTextQuery(query)` |
| 搜歌词弹窗 | `Modal/SearchLyric/index.tsx` | 预填用 `getSearchKeyFor(item).keyword` |
| 智能歌词 | `core/smart-lyric/index.ts` | 新增 `buildLyricQueries`：搜索键优先，`buildSearchQueries` 兜底 |
| 听歌识曲 | 同上（走 `searchLyricCandidatesByText`） | 同上 |
| MV 搜索弹窗 | `Modal/MusicVideoSearch/index.tsx` | `defaultKeyword` 改用 `getSearchKeyFor(item).keyword` |
| MV 自动匹配 | `core/mv-match/index.ts` | `getSongForMvMatch` 与 `searchMvCandidates` 都走搜索键 |
| 找完整版 | `core/music-full-version/index.ts` | `searchAlternativeItems` 传 keyword **且**给插件清洗后的条目副本 |
| 换源跨平台搜索 | 同上（复用 `searchAlternativeItems`） | 同上 |

### 「给插件一份清洗后的条目副本」为什么不能省

插件的关键词矩阵是从 `musicItem.title` 拼的（`歌名 + 歌手` / `歌名 MV` /
`官方 MV` / `完整版` …）。只传 keyword 而不改 title，**矩阵里的每一项都还是脏的**。

所以 `getSearchableItem` 会造一份 `title` 已清洗的副本给插件。

### `getMusicAlternatives` 的 keyword 参数一直没人用

插件的 `getMusicAlternatives(musicItem, page, keyword)` 第三个参数就是检索词覆盖，
但应用侧**从来没传过**。本轮把清洗后的 keyword 传进去，
插件侧不用改就能受益。

---

## 四、换源：记住并覆盖失效源

### 问题

源播不出来时（403 / 404 / 签名过期 / 防盗链），系统会跨平台找到同一首歌的
另一个能播的源。改造前的问题：

| 缺口 | 表现 |
| --- | --- |
| **映射不落盘** | 换源结果只活在内存，重启就忘，下次播同一首歌又要重新搜 |
| **歌单覆盖只认精确匹配** | 旧条目已被移出歌单时，再也覆盖不到 |
| **用户改过的信息随旧条目消失** | 换源后歌名 / 歌手又变回原样 |

### 解法：一张持久化映射表

```
失效条目 (QQ音乐@123)  →  可用条目 (网易云@456)
```

写进本地数据库：

| 环境 | 存储 |
| --- | --- |
| 桌面版 | Dexie 新表 `musicSourceMap`（`musicSheetDB` 版本 1.5） |
| 网页版 | 服务端 `ILibraryData.musicSourceMap` + `/api/library/source-map` 路由 |

### 播放前查映射

`TrackPlayer.playIndex` 在取源**之前**查映射：命中就把队列里的条目原地换成目标条目，
**直接播，不走取源流程** —— 更不会触发跨平台搜索。

目标条目不在本地库时（搜索结果直接播的那种）跳过映射，
照常走取源流程，失败时再走换源救援。

### 歌单覆盖升级为两把钥匙

| 钥匙 | 命中条件 | 为什么需要 |
| --- | --- | --- |
| 精确匹配 | 歌单里存的就是这个 platform@id | 常规情况 |
| 映射匹配 | 歌单里存的是「映射链上除末端外的某一层」 | 旧条目已被移出歌单，精确匹配找不到 |

### 映射会成链，必须走到末端

映射不是一对一，是可能成链的：

```
QQ音乐@123（失效） → 网易云@456（也失效） → 酷狗@789（最终可用）
```

第一轮换源时 `网易云@456` 能播；第二轮它自己也失效了，换成 `酷狗@789`。
这时播 `QQ音乐@123` 必须直接用 `酷狗@789` ——
用中间那层 `网易云@456` 会又播不出来。

所以查映射要**沿链走到末端**（`core/source-map/pure.ts` 的 `walkChain`），
并且：

- **防成环**：`A→B→A` 时停在环上，链不可信 → 不给结论（走正常取源流程）；
- **限深**：`MAX_CHAIN_DEPTH = 8`，超长链当脏数据处理；
- **末端不可覆盖**：末端是最终可用的那个，只覆盖除末端外的各层。

### 目标条目顺手入库

换源目标**不一定在本地歌曲库里** ——「从搜索结果直接播」的歌从来没进过歌单，
换源时新条目也就没有入库。映射表只记 `platform@id`，
光靠它拿不到条目的完整信息（歌名、歌手、时长），映射等于白记。

所以 `rememberSourceMap` 会顺手 `songStore.music.put(to)` 把目标条目入库，
并在内存里留一份副本 —— 播放前查映射能直接拿到可用条目，不用等一次数据库读。

### 元数据迁移

换源时把旧条目的 meta（用户手动改过的歌名 / 歌手 / 专辑）迁到新条目。
新条目上已有自己的覆盖信息时不覆盖 —— 保留用户后来的修改。

---

## 五、验证

- **单测**：`search-key/pure.test.ts` 32 项；`source-map/pure.test.ts` 19 项
- **约定校验**：`npm run verify:conventions` 通过（pure 72 个）
- **全量**：`npm test` 1579 项 / fail 0 / cancelled 6（既有 hook 问题，与本改动无关）
- **类型**：`npx tsc --noEmit` 0 error
- **lint**：`npx eslint ./src --no-fix` 0 error
- **真机**：`npm run verify:source-map`（映射落盘 + 重启后仍在 + 播放前查映射 + 歌单覆盖 + 清除）

---

## 六、已知边界

- **主搜索框不做语料库拆分时**：语料库没收录的「歌名 - 歌手」不会被拆，
  原样搜（`Some Song- Unknown Artist`）；这是有意的保守边界；
- **插件侧各写各的**：插件自己的关键词矩阵仍可能与本套口径不一致
  （`bilibili-mv` 自带 `stripDecorations`），本轮只保证**应用侧传进去的是干净的**；
- **映射目标不在本地库时跳过**：搜索结果直接播的条目没有本地记录，
  拿不到完整信息，换源失败时仍会再搜一次；
- **真机无专项断言**（搜索需要真实网络）：搜索键的口径靠单测覆盖，
  真实接口命中率的提升未做端到端测量。

### 2026-12-17 晚：三段式放宽与两个提取缺陷修复（用户反馈）

用户反馈两个具体样本提取不出歌名/歌手：

| 样本 | 问题 |
| --- | --- |
| `Thats Why You Go Away - Michael Learns To Rock - remix drum score no drum voice` | 三段式；尾段版本描述不在 `TRAILING_ARTIST_RE` 允许范围 → 整串原样 |
| `漫步人生路 (1983年15周年香港巡回演唱会)` | 尾括号含「演唱会」，但不在 `stripTailTag` 的版本信号词表 → 不剥 |

**修复了三处**（全部在 `track-title/pure.ts`）：

1. **新增 `stripTrailingVersionSegment`**：剥掉三段式的版本描述尾段
   （判据：三段、尾段命中英文版本词、纯 ASCII、且**不是已知歌手**）。
   剥完退化成两段式，走原有 `splitTrailingArtist` 逻辑。
2. **三段式放宽语料库门控**（用户 2026-12-17 确认）：
   剥掉版本尾段后方向已被结构确认（「歌手 - 歌名 - 版本描述」现实中几乎不存在），
   可**不经语料库**直接拆。
3. **`extractTrackTitle` 把拆出的歌手带进 `artist` 字段**，`resolveEffectiveMusic`
   采信它（此前 fallback 回落 `originalArtist` → 搜索键拿到空 artist）。
4. **`stripTailTag` 信号词补中文演出词**：演唱会 / 巡回 / 音乐会 / 音乐节 / 专场 等。

### 2026-12-18 早：两段式也放宽语料库（用户明确要求「直接直拆」）

**口径再次放宽**：`splitTrailingArtist` **不再要求语料库佐证**，
默认「左 = 歌名，右 = 歌手」。语料库现在只用于一处 ——
三段式剥版本尾段时确认尾段**不是**已知歌手。

保留的**形态护栏**（不依赖语料库）：长度下限、歌名段不含连字符、歌手段像人名
（`ARTIST_LIKE_RE`）、歌手段不是噪声名（`ARTIST_NOISE_WORDS`）、歌手段不过长（>24 字符）、
`artistScore` 反向判定（首段明显更像歌手且尾段不像 → 判为「歌手 - 歌名」，不拆）。

**配套修正：语料库优先**。放宽后直拆会把 `Madonna - Hung Up`（歌手在前）**拆反**，
丢掉语料库原有的双向匹配能力。因此在 `extractTrackTitle` 开头加了一步：
**先让语料库直接匹配原始串**（`resolveTitleCorpus` 能双向处理「歌名 - 歌手」与「歌手 - 歌名」）。
有库时永远拿到正确方向，无库时才走直拆兜底。

**已知取舍**：无库时（冷启动）`Justin Timberlake - Cry Me A River` 这类「歌手 - 歌名」
写法会被拆反（得到歌名 `Justin Timberlake`、歌手 `Cry Me A River`）。
这是放宽门控的必然结果 —— 用户明确要求「直接直拆」。

**关于「原来是不是有过成熟算法」**：查遍 `track-title` 全部提交历史
（`7512c82c` → `7c3c61c1` → `4a50a98d` → `9a78e6a4`），**不存在**纯规则的成熟拆算法 ——
连字符拆自始至终都要求语料库佐证（`9a78e6a4` 引入时就带门控）。
「有一阵子能提取」的可能解释：当时歌单里有干净的同名条目，语料库有佐证所以拆得开。

### ✅ 磁盘上的孤儿副本：user-preference.ts（preference）—— 已删除（2026-12-18 发现，2026-12-19 处置）

排查 `user-perference.ts` 读取异常时，发现磁盘上有两个近乎同名的文件：

| 文件名 | 在 git 里 | 被 import | 行尾 |
| --- | --- | --- | --- |
| `user-perference.ts`（**per**ference） | ✅ 有完整历史（`7b5a4f54` 等 7 次提交） | ✅ **19 处** | CRLF |
| `user-preference.ts`（**pre**ference） | ❌ 从未提交 | ❌ 0 处 | LF |

**两者内容逐行完全相同（169 行 / 0 差异）。**

**结论：仓库是自洽的，不存在编译问题。**
实测把 pre 副本移走后 `npx tsc --noEmit` = **0 错误**，
`visualization-usage/assembly.test.ts` = **6/6 通过** —— 干净检出能正常编译。

**来历**（取证结论）：2026-10-27 04:42 有 347 个文件同时被写入（含上游专有的
`index.new.ts`、`src/types/preload.d.ts` 等当前仓库没有的文件）——
那是一次**整目录批量解压/复制**。pre 副本是更早一次 clone 的残留（LF 行尾，
`core.autocrlf=true` 下「刚 clone」的样子），因文件名不同而在那次解压中幸存下来。

**为何容易看混**：`user-preference` 是 `user-perference` 的**字符串前缀**，
`grep "user-preference"` 会同时命中两者 —— 本次排查中因此一度误判成
「代码 import 的是 pre、git 里存的是 per、clone 会编译失败」。**该结论是错的**，
已由「移走 pre 副本后 tsc 仍为 0 错误」证伪。

**处置（2026-12-19）**：pre 副本已从磁盘删除（删除前经 `check:orphan-preference`
扫描 872 个文件确认 0 处代码/配置依赖，且与 git 版逐字节一致）。
`.gitignore` 中的排除条目保留 —— 它防的是「今后再出现同名文件被误提交」。
核查工具：`npm run check:orphan-preference`
（`scripts/check-orphan-preference.js`）—— 逐字节精确区分两个名字，
并把「真依赖 / 文档提及 / 注释提及 / 拼错却生效的 mock 键」分类输出。

**顺带修正**：`visualization-usage/assembly.test.ts` 的 mock 键原写成
`@renderer/utils/user-preference`（pre），实际被 mock 的是
`@renderer/utils/user-perference`（per）—— 靠「取路径前两段做前缀匹配」才碰巧生效。
已改为正确名字（测试 6/6 不变）。
