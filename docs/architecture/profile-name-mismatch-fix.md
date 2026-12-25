# 歌手档案取错人 / 背景信息检索落空 —— 根因与修复（2026-12-25）

## 一、现象

歌单「欧美经典」中的《Team》— Natania —《Team》，条目信息本身是干净的：

- 歌名 `Team`
- 歌手 `Natania`
- 专辑 `Team`

但点「背景信息」→ **一片空白**；点「查看歌手资料」→ 显示 **"Natania Lalwani"**，
与歌名里的 `Natania` 对不上，看起来像「查到了另一个人」。

## 二、实测证据

全部为 2026-12-25 本机实测（`curl` 直连，调用前清空 `HTTP_PROXY/HTTPS_PROXY`——
本机代理环境变量会让 axios 直接返回 400）。

### 2.1 "Natania Lalwani" 是另一个艺人实体

iTunes `search?term=Natania&entity=musicArtist&limit=5&country=tw` 的候选顺序：

| 序 | artistName | artistId | primaryGenreName |
| --- | --- | --- | --- |
| 1 | **Natania Lalwani** | 1049122748 | Hip-Hop/Rap |
| 2 | Natania | 472231994 | Pop |
| 3 | Natania Karin | 1441595719 | Pop |
| 4 | Natania Karin | 1468080236 | Pop |
| 5 | Natania Karin Abbigail | 1468084279 | Pop |

按 artistId 查证两者是完全不同的两个人：

- `1049122748`（Natania Lalwani）— 曲目全部来自《Four More Shots Please!》剧集原声带
  （"Turn It Up"、"Hell of A Ride"、"Lost"、"On My Way"…），Hip-Hop/Rap；
- `472231994`（Natania）— Pop，曲目为 "Real Thing"、"Higher Love (feat. Natania & Subhi)"
  （《Smurfs》主题曲）、"Prayer of St. Francis"、"Show Me"、"World Go Round"…

**演唱《Team》的是后者**（iTunes 上该曲位于 `Team - Single`，2020-03-06，221129ms）。

### 2.2 为什么修复前会选错

`src/renderer/core/artist-profile/itunes.ts` 的 `searchArtist()` 原本是
「逐个候选做名字校验，**取第一个匹配就返回**」。

`isArtistNameMatch("Natania Lalwani", "Natania")` 因为第 2 条规则
「一方包含另一方」判为 **true** → 第一个候选直接被采纳 → 档案显示成另一个人。

### 2.3 背景信息为什么一片空白

背景信息（`buildSongProfile`）有四个源，本例**全部落空**：

| 源 | 实测结果 |
| --- | --- |
| MusicBrainz | `recording:"Team" AND artist:"Natania"` → **count: 0**（HTTP 200，未收录该录音） |
| TheAudioDB | `search.php?s=Natania` → `{"Message":"Not found"}`（`searchtrack.php` 同样 Not found） |
| Last.fm | 用户 `lastfm.apiKey` **为空** → 整条源被跳过 |
| iTunes | 见下 |

iTunes 这一条是**代码口径问题**：`buildSongProfile` 调用
`searchTrack(itunesGet, "Team", { artist: "Natania" })`，
而 `searchTrack` 的搜索词**只用歌名**、**limit 默认 5**。

实测 iTunes `search?term=Team&entity=song&limit=20&country=tw` 的前 20 条：

```
 1. Team | Lorde                    8. Team (Cedric Gervais Remix) | Noah Cyrus & MAX
 2. Team (TWINSICK Version) | Cara  9. Team (feat. Mogli …) | indie tribe, 116 & nobigdyl.
 3. The A Team | Ed Sheeran        10. Team (Young Bombs Remix) | Iggy Azalea
 4. Team | MAYCE                  11. Team (Techno Version) | Cara
 5. Team | Bon Iver                12. Team | Noah Cyrus & MAX
 6. Team | Noah Cyrus & MAX        13. Team | Lorde
 7. Team (Dave Audé Remix) | …     14. Team | Madilyn
                                   15-20. Postmodern Jukebox / Armani White / Tova / 宮野真守 / damon r.
```

**Natania 的 Team 完全不在前 20 名里**；只有把歌手也放进搜索词
（`term=Team Natania`）才 count=1 第一条命中。

于是取回的候选全是别人的同名歌，逐条被 `isItunesTrackMatch` 的歌手校验拒掉
→ iTunes 兜底返回 null → 四源全空 → 判定「未匹配到这首歌」→ 背景信息空白。

## 三、改动

### 3.1 完全相等的候选优先（歌手档案取错人）

新增 `match-quality.pure.ts` 的 `isExactArtistNameMatch()`（归一化后完全相等），
并让 `searchArtist()` 分两轮取候选：

1. **第一轮**：只看完全相等的候选 —— 命中即用；
2. **第二轮**：没有完全相等的才退回宽松匹配（`isArtistNameMatch`）。

效果：查「Natania」→ 命中 `artistId 472231994`（Natania，Pop）。
合法写法不受影响：查「Idina Menzel」仍能命中「Idina Menzel (Idina Menzel)」
（没有完全相等的候选，走第二轮）。

`theaudiodb.ts` 的 `lookupArtistByName()` 同样加了「完全相等优先」——
歌手档案的显示名优先级是 ADB → MB → Last.fm → iTunes，
ADB 取错人会把其它源修正过的名字也覆盖掉。

### 3.2 曲目检索加「带歌手」第二轮（背景信息落空）

- `searchTrack()` 新增 `artistInTerm` 选项：把歌手拼进搜索词
  （拼词只影响「搜什么」，匹配校验仍用原始歌名）；
- 新增纯模块 `itunes-fallback.pure.ts` 的 `searchItunesTrackByCandidates()` 编排两轮：
  **先纯歌名**（保持原有召回不动），**落空再带歌手**；
- `buildSongProfile()` 改用该编排。

实测：`term=Team` 落空 → `term=Team Natania` 命中 `Team | Natania | Team - Single`，
背景信息因此有了标题/歌手/专辑/发行日期/流派/封面。

### 3.3 曲目侧同样「完全相等优先」

`searchTrack()` 的歌手校验用的是宽松的 `isArtistNameMatch`（要放行
「Idina Menzel (Idina Menzel)」这类合法全称写法），代价是「Natania」也会匹配
「Natania Lalwani」。因此在通过校验的候选里，**歌手完全相等的优先**
（与 3.1 同口径）；若只有同名实体，则仍采纳它而不是整条落空。

### 3.4 歌手档案缓存键升版（旧错配缓存必须失效）

修完取数逻辑，**旧缓存仍会让修复看不见效果**：
`isCachedArtistProfileValid()` 用宽松的 `isArtistNameMatch` 校验，
「Natania Lalwani」与「Natania」在字符串关系上无法与
「Idina Menzel (Idina Menzel)」这类合法写法区分 → 旧错配记录被判为有效，
30 天 TTL 内每次打开都回放错人。

因此给 `artistCacheKey()` 加 `:v2` 版本位，让旧记录一次性失效、重新按新口径取数。
代价：升级后所有歌手档案缓存重建一次（每个条目一次请求）。
歌曲档案缓存键**不动** —— 背景信息此前是空的（无数据不写缓存），不存在旧错配。

## 四、验证

| 项 | 结果 |
| --- | --- |
| `npm test` | 2028/2028（新增 17 组用例） |
| `tsc --noEmit` | 0 error |
| `eslint ./src` | 0 error（296 历史 warning） |
| `verify:conventions` | 通过（pure 模块 89 → 90） |
| `verify:music-profile` | 通过 |
| `verify:artist-profile-guard` | 真机 26/26（新增 C2 同名实体、C3 两轮曲目检索） |

真实数据复测（`searchArtist` / `searchTrack` 走生产代码 + 真实 iTunes API）：

| 场景 | 结果 |
| --- | --- |
| `searchArtist("Natania")` | `Natania`（artistId 472231994，流行樂）✓ |
| `searchTrack("Team", {artist:"Natania"})` | null（复现原缺陷：歌名太常见）✓ |
| `searchTrack("Team", {artist:"Natania", artistInTerm:true})` | `Natania - Team`（Team - Single，2020-03-06）✓ |
| `searchArtist("Idina Menzel")`（回归） | `Idina Menzel` ✓ |
| `searchArtist("周杰伦")`（回归） | `周杰伦` ✓ |

## 五、遗留

- **Last.fm 未配置 API Key**：用户 `lastfm.apiKey` 为空，Last.fm 这条源整条跳过，
  背景信息只能拿到 iTunes 的数据（无艺人简介、无「创作背景」）。
  配了 key 后背景信息会明显更完整。
- **MusicBrainz 对该曲未收录**：`recording:"Team" AND artist:"Natania"` 为 0 条，
  这是数据源覆盖问题，非代码问题；MB 偶发 503 由 `withMbRetry` 处理。
- **TheAudioDB 对该歌手未收录**：`search.php?s=Natania` 返回 Not found，同上。

## References

| 来源 | 日期 | 层级 |
| --- | --- | --- |
| iTunes Search API 实测（`musicArtist` / `song` 两种 entity） | 2026-12-25 | 一手接口 |
| iTunes Lookup API 实测（artistId 1049122748 / 472231994） | 2026-12-25 | 一手接口 |
| MusicBrainz Web Service 实测（recording / artist 查询） | 2026-12-25 | 一手接口 |
| TheAudioDB v1 实测（`search.php` / `searchtrack.php`） | 2026-12-25 | 一手接口 |
| 本仓库 `src/renderer/core/artist-profile/*` | 2026-12-25 读取 | 项目内部 |
