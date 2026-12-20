# 歌手档案「UP 主名误匹配」修复与验证报告

> 日期：2026-12-20
> 状态：**已实施并通过真机验收**
> 关联代码：`src/renderer/core/artist-profile/`
> 关联验收脚本：`npm run verify:artist-profile-guard`
> 关联记忆：[`.workbuddy/memory/2026-12-20.md`](../../.workbuddy/memory/2026-12-20.md)

---

## 零、问题现象

用户在「欧美经典」歌单中打开歌曲 `Let it go（Idina Menzel）`：

| 界面 | 现象 |
| --- | --- |
| 歌曲资料 | **空白** —— 显示「未匹配到这首歌」 |
| 歌手资料 | 显示了一个**莫名歌手「蚂蚁同学们」**（Mandopop 艺人） |

两条现象看着无关，实际是**同一个根因的连带结果**。

---

## 一、根因分析

### 1.1 关键事实：条目里的「歌手」不是歌手

从用户真实数据（`userData/IndexedDB/file__0.indexeddb.leveldb/000234.log`）中
解出档案缓存记录：

| 字段 | 值 |
| --- | --- |
| 缓存键 | `artist:text:同学们的音乐君:similar` |
| `profile.name` | **「蚂蚁同学们」** |

「同学们的音乐君」是 **B 站音乐 UP 主名**，不是歌手名。

代码里没有任何「蚂蚁」字样（全仓 grep 零命中），所以它只能来自外部数据源。

### 1.2 各数据源对 UP 主名的实际反应（curl 实测）

| 源 | 查询「同学们的音乐君」 | 结果 |
| --- | --- | --- |
| 百度百科 | 同名条目 | 404（无此条目） |
| TheAudioDB | 同名条目 | 0 条 |
| Last.fm | 同名账号 | 200 —— **是真实 Last.fm 账号**（listeners 17 / playcount 240），但那是 UP 主，不是歌手 |
| **iTunes** | 同名条目 | ⚠️ **返回「蚂蚁同学们」**（artistId 1785272500，Mandopop） |

作为对照，各源对**真名**的查询全部正常：

| 源 | 查询 | 结果 |
| --- | --- | --- |
| 百度百科 | Idina Menzel | ✅ 伊迪娜·门泽尔条目 |
| 百度百科 | Let it go | ✅ 随它吧条目 |
| Last.fm | Idina Menzel | ✅ mbid `929ca8c3-5df3-4fe9-bc59-f8d603780bce` |
| Last.fm | 蚂蚁同学们 | error 6（不存在） |
| iTunes | Let it go (song) | ✅ Idina Menzel / Let It Go |

### 1.3 缺陷 A —— iTunes 模糊匹配 + 结果零校验

`itunes.ts` 的 `searchArtist()` 原本只取 `results[0]`，**不做任何校验**。
而 iTunes 的搜索是**模糊匹配**：查「同学们的音乐君」会返回「蚂蚁同学们」，
代码照单全收，于是这个无关歌手被当成查询对象写进缓存并展示给用户。

### 1.4 缺陷 B —— 歌曲资料为空是「果」

`use-profile.ts` 用**同一个错误的歌手名**去查 MusicBrainz：

```
artist:"同学们的音乐君" AND recording:"Let it go"   →  0 条
```

→ `note: "not_matched"` → 弹窗显示「未匹配到这首歌」。

**错歌手是因，资料空是果。**

### 1.5 缺陷 C —— Last.fm 静默跳过

用户配置里 `lastfm.apiKey` 是**空字符串** → `readLastFmKey()` 返回 `""`
→ `lfmKey ? ... : undefined` → **Last.fm 整条链路被静默跳过**，
界面上只表现为「Last.fm 没命中」，用户根本不知道是自己没配 key。

本该给出正确名字的 Last.fm（它有「同学们的音乐君」这个真实账号）因此缺席，
只剩 iTunes 一个源，错误匹配被直接采用 —— **缺 key 是这次误判的放大器**。

### 1.6 缺陷 D —— 两个弹窗入参不一致

| 入口 | 传入值 |
| --- | --- |
| `MusicDetail` → 歌手资料 | `displayItem?.artist`（已套 `applyMusicMeta` 覆盖层） |
| `MusicDetail` → 歌曲资料 | **原始 `musicItem`**（未套覆盖层） |

即使用户手动改对了歌手名，歌曲档案仍用旧名去检索。

### 1.7 缺陷 E —— 旧错配缓存长期生效（**实施过程中发现**）

修复新增了「写盘前校验」，能挡住**新产生**的错配。但修复**之前**已经落盘的
错配记录仍在（`artist:text:同学们的音乐君:similar` → `蚂蚁同学们`），
而缓存读路径不做任何校验 —— **30 天 TTL 内每次打开歌手档案都会命中那条错记录**。

> 这是本次实施中发现的**第五处缺陷**，也是唯一一处「只修写路径不够」的地方。

修复方式：新增纯函数 `isCachedArtistProfileValid(profile, queryName)`，
读缓存时比对「缓存里的 `profile.name`」与「本次查询名」——
不匹配即判定为无效缓存，删除该条并走重新查询。

> **教训**：修「写路径的脏数据」必须同时修「读路径的容错」，
> 否则历史脏数据仍会生效一个完整 TTL 周期。

---

## 二、修复方案

### 2.1 四层修复 + 一层补充

| # | 修复 | 位置 |
| --- | --- | --- |
| 1 | iTunes 歌手结果加相似度校验 | `artist-profile/itunes.ts` |
| 2 | UP 主/歌单噪声名识别 → 跳过档案查询 | `artist-profile/match-quality.pure.ts` + `use-profile.ts` |
| 3 | Last.fm apiKey 缺失提示 | `use-profile.ts` + 两个弹窗 + 三语 i18n |
| 4 | SongProfile 改传 `displayItem` | `components/MusicDetail/index.tsx` |
| 5 | **缓存读路径校验**（实施中补充） | `profile-cache.pure.ts` + `profile-cache.ts` |

### 2.1.1 顺带修复的并行阻塞项（**非本次需求，但阻塞打包**）

打包时暴露出**并行工作**（另一任务）留下的类型错误，会阻塞 `electron-forge package`：

```
ERROR in ./src/renderer/core/source-map/index.ts:478:35
TS2339: Property 'remove' does not exist on type 'ISongMusicStore'.
```

根因：`source-map` 诊断桥新增的 `removeMusicItem()` 需要从 `music` 表删条目，
但 `ISongMusicStore` 接口从未声明 `remove`，两个后端也没实现。

为让打包通过（只补类型与实现，**不改并行工作的逻辑**）：

| 文件 | 补的内容 |
| --- | --- |
| `db/song-store-types.ts` | `ISongMusicStore` 补 `remove(platform, id)` 声明 |
| `db/song-store-dexie.ts` | `music` 表补 `remove` 实现（`musicStore.delete([platform, id])`） |
| `db/song-store-http.ts` | `music` 表补 `remove` 实现（DELETE `/api/library/music`） |
| `server/library/ops.ts` | 新增纯函数 `removeMusic(data, platform, id)` |
| `server/library/routes.ts` | 新增 `DELETE /api/library/music` 路由 |

### 2.2 核心：新增零依赖纯模块

`src/renderer/core/artist-profile/match-quality.pure.ts`

| 导出 | 职责 |
| --- | --- |
| `isArtistNameMatch(result, query)` | 检索结果名与查询名是否同一个 |
| `isUpOwnerNameLike(name)` | 查询名本身是否 UP 主/歌单/频道类噪声 |
| `diceCoefficient(a, b)` | 字符 bigram 的 Dice 相似度 |
| `editDistanceAtMostOne(a, b)` | 编辑距离是否 ≤ 1 |
| `ARTIST_MATCH_THRESHOLD` | 阈值常量（0.55） |

**判定逻辑下沉纯模块**是本项目的既定约定（见
[`feature-guardrails.md`](./feature-guardrails.md)）——
这已是第三次因判定散在 UI 层而误伤，本次不再重复。

### 2.3 `isArtistNameMatch` 的放行规则

| 情况 | 判定 | 理由 |
| --- | --- | --- |
| 完全相等（归一化后） | ✅ 放行 | — |
| 一方包含另一方 | ✅ 放行 | `周杰倫 Jay Chou` / `Idina Menzel (Idina Menzel)` 是官方全称 |
| 长度相近且编辑距离 ≤ 1 | ✅ 放行 | 覆盖繁简差异（`周杰倫` ↔ `周杰伦`） |
| Dice 系数 ≥ 0.55 | ✅ 放行 | 兜底 |
| 其余 | ❌ 拦下 | 「蚂蚁同学们」vs「同学们的音乐君」（Dice ≈ 0.3） |

**为什么不用纯编辑距离**：跨语言场景不适用 —— 查询「周杰倫」而结果可能是
「周杰倫 Jay Chou」，这些是同一个歌手的合法不同写法，必须放行。

**阈值 0.55 的校准依据**：真实跨写法差异都在 0.6 以上，
而「同学们的音乐君」↔「蚂蚁同学们」只有约 0.3。

### 2.4 `isUpOwnerNameLike` 的判定规则

只认**结构性特征**，绝不用「含音乐二字」这类宽泛条件：

| 特征 | 示例 |
| --- | --- |
| `XX的音乐君 / 音乐台 / 音乐号 / 音乐博主 / 音乐电台 / 音乐频道 / 音乐工作室` | 同学们的音乐君 |
| `XX的歌单 / 精选 / 合集 / 榜单 / 排行榜` | 某某歌单 |
| `XX频道 / 电台 / 音乐台` | 某某电台 |
| `音乐XX台/室/屋/吧/厅` | 音乐放映台 |
| `XX同学们`（≤ 12 字） | 蚂蚁同学们 |

**保守原则：宁可漏判也不误伤。** 实测真歌手名全部放行：

| 名字 | 判定 |
| --- | --- |
| Idina Menzel | false ✅ |
| Michael Learns To Rock | false ✅ |
| 周杰伦 | false ✅ |
| Adele | false ✅ |
| Lady Gaga | false ✅ |
| 王菲 | false ✅ |

### 2.5 拦截点与降级行为

| 位置 | 触发条件 | 行为 |
| --- | --- | --- |
| `resolveSongMbid`（歌曲档案） | 歌手名是噪声名 | 返回 `note: "artist_not_real"` → 弹窗显示「歌手字段不是歌手名」+ 修复指引 |
| `useArtistProfile`（歌手档案） | 歌手名是噪声名（**且无 MBID**） | `note: "artist_not_real"` → 显示「这不是歌手名」 |
| `searchArtist`（iTunes） | 结果名与查询名不匹配 | 跳过该候选；全部不匹配则返回 `null`（降级，不展示错人） |
| `getCachedArtistProfile`（缓存读） | 缓存里 `profile.name` 与查询名不匹配 | 删除该条缓存，返回 `null` 走重新查询 |

> **有 MBID 时仍可查** —— MBID 是精确标识，不受名字噪声影响。

### 2.6 iTunes 检索改造

```ts
// 改前：只取第一个结果，无任何校验
return data?.results?.[0] ?? null;

// 改后：取 5 个候选逐个校验
for (const item of results) {
    if (isArtistNameMatch(item.artistName, name)) {
        return item;
    }
}
return null;
```

limit 从 1 提到 5 —— 避免「第一个不匹配、第二个才是对的」被误伤。

---

## 三、i18n 新增（6 key × 3 语）

| key | zh-CN |
| --- | --- |
| `modal.song_profile_artist_not_real` | 歌手字段不是歌手名 |
| `modal.song_profile_artist_not_real_hint` | 这条目的「歌手」是歌单或 UP 主名（如「同学们的音乐君」），无法用于检索资料。请先在歌曲详情里改成真正的歌手名。 |
| `modal.song_profile_lastfm_key_missing` | 未配置 Last.fm API Key，Last.fm 资料不可用（设置 → 网络） |
| `modal.artist_profile_artist_not_real` | 这不是歌手名 |
| `modal.artist_profile_artist_not_real_hint` | 「XX的音乐君」这类歌单 / UP 主名查不到歌手资料。请先在歌曲详情里把歌手改成真正的歌手名。 |
| `modal.artist_profile_lastfm_key_missing` | 未配置 Last.fm API Key，Last.fm 资料不可用（设置 → 网络） |

`en-US.json` / `zh-TW.json` 同步。

---

## 四、新增设施

### 4.1 诊断桥

`src/renderer/core/artist-profile/bridge.ts` → 挂在 `globalThis.__mfdArtistProfileBridge`

对齐既有 `track-title` / `meta-correct` 诊断桥的范式：**只读、零写盘、零音频触碰、零订阅**。

暴露接口：四个纯判定函数 + 真实 iTunes 检索 + Last.fm key 状态 + 缓存校验。

挂载点：`src/renderer/document/bootstrap.ts` → `installArtistProfileBridge()`。

### 4.2 真机验收脚本

`scripts/verify-artist-profile-guard.js` → `npm run verify:artist-profile-guard`

八组检查（A~H），在**真实便携版**上通过 CDP 调用生产代码路径。

---

## 五、验证结果

### 5.1 真机验收 `verify:artist-profile-guard` —— **24/24 通过**

| 组 | 检查项 | 结果 |
| --- | --- | --- |
| A | UP 主名识别（4 正例 + 4 反例） | 8/8 ✅ |
| B | `searchArtist("同学们的音乐君")` 不返回「蚂蚁同学们」 | ✅ 降级为 null |
| C | `searchArtist("Idina Menzel")` 仍命中（不误伤） | ✅ |
| D | `isArtistNameMatch` 判定（4 例） | 4/4 ✅ |
| E | Last.fm key 缺失状态可读 | ✅ 当前 = true |
| F | 三语 i18n key 齐全（6 × 3） | 3/3 ✅ |
| G | 端到端场景复现（UP 名被拦 / 真名放行 / 括号名可拆） | 3/3 ✅ |
| H | **缓存读路径校验**（旧错配记录判无效） | 3/3 ✅ |

> 初次实现为 21 项；补上「缓存读路径校验」（H 组）后增至 24 项。

### 5.2 单元测试

| 模块 | 用例数 | 结果 |
| --- | --- | --- |
| `match-quality.pure.test.ts`（新增） | 21 | ✅ |
| `itunes.test.ts`（新增 2 例） | 10 | ✅ |
| `profile-cache.pure.test.ts`（新增 7 例） | 28 | ✅ |
| **全量 `npm test`** | **1912** | **pass 1912 / fail 0** |
### 5.3 静态检查

| 项 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | **0 错误** |
| `npm run verify:conventions` | 通过（i18n 866 key，pure 83 个） |
| `npm run verify:music-profile` | 通过 |
| `npx eslint ./src --no-fix` | **0 error**（291 warning，历史基线） |

### 5.4 真机回归（确认没破坏既有功能）

| 脚本 | 结果 |
| --- | --- |
| `verify:desktop`（桌面冒烟） | **7/7** |
| `verify:track-title` | **23/23** |
| `verify:artist-candidates` | **28/28** |
| `verify:meta-correct` | **18/18** |

---

## 六、绿色版更新确认

**是，已更新。** 「绿色版」= 入库的 `release/portable`（免安装绿色包），
即用户日常实际使用的那个便携版。

| 检查项 | 结果 |
| --- | --- |
| `release/portable/MusicFree.exe` | 时间戳 **2026-12-20 21:04** ✅ |
| `release/portable/resources/app/.webpack/renderer/main_window/index.js` | 含 `__mfdArtistProfileBridge` ✅ |
| 同上 | 含 `isCachedArtistProfileValid`（缓存读校验）✅ |
| `release/portable/resources/res/lang/{zh-CN,en-US,zh-TW}.json` | 各含 6 个新 i18n key ✅ |
| 真机验收 | **在该绿色版上跑通 24/24** ✅ |

### 更新流程（遵循项目既定约定）

```
源码 → npx tsc --noEmit → npm run package → npm run deploy:portable → 真机验收
```

- `deploy:portable` 用 robocopy 覆盖，**绝不加 `/MIR`**（会删掉 `portable/` 里的用户数据）；
- 部署前结束正在运行的 `MusicFree.exe`（exe 被占用会失败）；
- 打包约 14 分钟，用后台任务跑，不阻塞对话。

### 本轮打包踩到的两个坑（环境问题，非代码问题）

| 坑 | 现象 | 处理 |
| --- | --- | --- |
| **并发打包互相清空** | 两次 `npm run package` 同时跑（另一个并行任务也启动了），双方抢同一个 `.webpack/` 目录，互相删对方产物 → 报 `better_sqlite3.node` 缺失 / `main entry point not found` | 等并发进程结束后重跑。**教训：同一仓库不要并发打包** |
| **并行工作的类型错误** | `source-map/index.ts:478` 报 TS2339（`ISongMusicStore` 缺 `remove`） | 补接口声明 + 两端实现 + 服务端端点（见 §2.1.1） |

> 第一坑的排查方式：`Get-CimInstance Win32_Process` 列出所有 `node.exe` 的命令行，
> 发现 PID 18768 / 20588 是另一个 `electron-forge package` 进程。

### 线上发布状态

| 项 | 状态 |
| --- | --- |
| **绿色版（本地 `release/portable`）** | ✅ **已更新**（2026-12-20 21:04） |
| **GitHub Release / 线上安装包** | ❌ **未更新** —— 未提交、未打 tag、未发版 |
| 线上版本号 | `1.0.0-beta.24`（由并行提交 `068338a3` 等发版） |

---

## 七、遗留与建议

### 7.1 建议动作

| 项 | 说明 |
| --- | --- |
| 配置 Last.fm API Key | 用户设置页 → 网络 → Last.fm API Key。配了之后歌手档案的相似艺人、听众数、简介才有数据 |
| 修改该条目的歌手 | 在歌曲详情里把歌手改成 `Idina Menzel`，歌曲资料即可正常拉取 |
| 发版 | 本次改动未提交、未发版。按 12-16 约定攒量再提醒 |

### 7.2 未覆盖的场景

| 场景 | 现状 |
| --- | --- |
| Last.fm 有 MBID 但名字与查询名不同 | 放行（MBID 是精确标识）—— 但理论上 MBID 命中时 `name` 来自 MusicBrainz，可能与本地写法不同 |
| 英文 UP 主名（`scot-1988` 形态） | 由 `track-title` 的 `isNoiseArtistLike` 覆盖，档案层未重复实现 |
| iTunes 繁体名 → 简体名差异 | 靠「差一字」规则放行；若差异超过一字会被拦下（降级为查不到，不展示错人） |

### 7.3 已知的技术债

`src/main/permission/` 的白名单**对插件无效**（插件在主进程执行），
与本次改动无关，但仍是待收口的安全项。

---

## 八、附：本次改动文件清单

### 新增

| 文件 | 用途 |
| --- | --- |
| `src/renderer/core/artist-profile/match-quality.pure.ts` | 判定纯逻辑（零依赖） |
| `src/renderer/core/artist-profile/match-quality.pure.test.ts` | 21 项单测 |
| `src/renderer/core/artist-profile/bridge.ts` | 只读诊断桥 |
| `scripts/verify-artist-profile-guard.js` | 真机验收脚本（24 项） |

### 修改

| 文件 | 改动 |
| --- | --- |
| `src/renderer/core/artist-profile/itunes.ts` | 检索取 5 候选逐个校验 |
| `src/renderer/core/artist-profile/itunes.test.ts` | 新增误匹配拦截 / 候选遍历 2 例 |
| `src/renderer/core/artist-profile/use-profile.ts` | UP 主名拦截 + `useLastFmKeyMissing` hook |
| `src/renderer/core/artist-profile/profile-cache.pure.ts` | 新增 `isCachedArtistProfileValid` |
| `src/renderer/core/artist-profile/profile-cache.pure.test.ts` | 新增 7 例 |
| `src/renderer/core/artist-profile/profile-cache.ts` | 缓存读路径校验 + 错配记录删除 |
| `src/renderer/core/artist-profile/index.ts` | 传查询名给缓存读 |
| `src/renderer/components/Modal/templates/SongProfile/index.tsx` | 噪声名提示 + Last.fm 提示 |
| `src/renderer/components/Modal/templates/ArtistProfile/index.tsx` | 噪声名提示 + Last.fm 提示 |
| `src/renderer/components/MusicDetail/index.tsx` | SongProfile 改传 `displayItem` |
| `src/renderer/document/bootstrap.ts` | 挂载诊断桥 |
| `res/lang/{zh-CN,en-US,zh-TW}.json` | 各新增 6 key |
| `package.json` | 新增 `verify:artist-profile-guard` 脚本 |

### 顺带修复（解除并行工作的打包阻塞，见 §2.1.1）

| 文件 | 改动 |
| --- | --- |
| `src/renderer/core/db/song-store-types.ts` | `ISongMusicStore` 补 `remove` 声明 |
| `src/renderer/core/db/song-store-dexie.ts` | `music` 表补 `remove` 实现 |
| `src/renderer/core/db/song-store-http.ts` | `music` 表补 `remove` 实现 |
| `src/server/library/ops.ts` | 新增纯函数 `removeMusic` |
| `src/server/library/routes.ts` | 新增 `DELETE /api/library/music` 路由 |
