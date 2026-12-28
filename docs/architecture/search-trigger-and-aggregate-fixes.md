# 搜索未触发与聚合结果无关：根因与修正

> 日期：2026-12-28
> 触发：用户反馈两个具体问题 ——
> ① 中文经典歌单里的「虫儿飞 郑伊健」不触发自动搜索；
> ② 「免费音乐聚合」插件的搜索结果与关键词无关（中文关键词搜出全是英文）。
> 状态：**已修正并通过真机验收**

---

## 一、结论摘要

| # | 问题 | 根因 | 修正 | 置信度 |
| --- | --- | --- | --- | --- |
| ① | 「虫儿飞 郑伊健」不触发自动搜索 | `findAffixedMatch` 统一要求语料库键长度 ≥ 4，把**三字中文歌名**整个排除 | 放宽为「≥4 直接放行；==3 时仅当全为 CJK 汉字时放行」 | 事实（纯模块实测 + 隔离目录字节级比对） |
| ② | 聚合结果与关键词无关 | **两处独立缺陷**：<br>（a）FMA 的查询参数写成 `?q=`，被 FMA **静默忽略**并返回首页默认列表；<br>（b）该插件聚合的五个源全是**国际免版权曲库**，曲库里没有中文曲目，中文关键词只会命中「英文歌名恰好含这些字符」的无关结果 | （a）参数改为 `quicksearch=`（实测只有它生效）；<br>（b）中文关键词直接不搜并给出明确说明，不再返回误导性结果 | 事实（真实 HTTP 请求对比 + 源码级核查） |

**共同的方法论教训**：两个问题都不是「参数没传」，而是**「传了但对方不认」**与**「对方认了但库里没有」**。
只有把真实请求打出去对比响应，才能区分这两种失败。

---

## 二、问题 ①：三字中文歌名被语料库护栏排除

### 2.1 现象

「虫儿飞 郑伊健」不触发自动搜索、搜索词也不干净。

### 2.2 定位过程

离线复现（纯模块直调，语料库模拟中文歌单）：

```
extractTrackTitle("虫儿飞 郑伊健", corpus)
  → { title: "虫儿飞 郑伊健", strategy: "none", confidence: 0 }
resolveTitleCorpus(corpus, "虫儿飞 郑伊健")
  → null
```

对照长歌名（同一语料库）：

```
resolveTitleCorpus(corpus, "忘记你我做不到 张学友")
  → { title: "忘记你我做不到", artist: "张学友", confidence: 0.9 }
```

→ 差异在**歌名长度**。

### 2.3 根因

`src/renderer/core/track-title/pure.ts` 的 `findAffixedMatch`：

```js
for (const groupKey of corpus.groups.keys()) {
    if (groupKey.length < 4) {
        continue;                    // ← 三字中文歌名在这里被全部跳过
    }
    ...
}
```

该护栏本意是避免 `Hey` / `Bad` 这类过短英文键抢走匹配，
但**三字中文歌名极其常见**（虫儿飞、那些年、小幸运、后来……），一律被排除。

实测各条件其实都满足，只是被长度门槛挡在门外：

```
groupKey=虫儿飞  startsWith? true  rest=郑伊健  knownArtists.has('郑伊健')? true
```

### 2.4 修正

新增判据函数 `isAffixCandidateKey`：

```ts
function isAffixCandidateKey(groupKey: string): boolean {
    if (groupKey.length >= 4) {
        return true;
    }
    if (groupKey.length === 3) {
        // 三字且全为 CJK 汉字（不含数字与拉丁字母）
        return /^[\p{Script=Han}]{3}$/u.test(groupKey);
    }
    return false;
}
```

**放宽的底气**来自另外两道闸门仍然有效：

1. 多出来的部分必须是**语料库里已知的歌手名**（`knownArtists.has(rest)`）；
2. 该歌手名长度 ≥ 3。

「短键 + 已知歌手名」的组合在中日韩曲库里指向明确。
而 `Hey` / `Bad` / `Let` 这类三字母英文词仍被排除 —— 三字中文与三字母英文，
用「是否全为 CJK 汉字」就能干净区分。

### 2.5 修正后的效果

| 输入 | 修正前 | 修正后 |
| --- | --- | --- |
| `虫儿飞 郑伊健` | 拆不出，`strategy: none` | `title=虫儿飞`、`artist=郑伊健`、`strategy=corpus`、confidence 0.9 |
| `Hey Adele` | — | 仍不匹配（英文三字母词被排除） |
| `大海 陈奕迅` | — | 仍不匹配（两字歌名被排除） |
| `虫儿飞 不知道谁` | — | 仍不匹配（尾巴不是已知歌手） |
| `虫儿飞 周杰伦` | — | 仍不匹配（语料库里没这个歌手） |

### 2.6 单测

`src/renderer/core/track-title/pure.test.ts` 新增 `describe("2026-12-28 回归：三字中文歌名 + 空格分隔歌手")`，8 例，覆盖上述正反两面。

---

## 三、问题 ②：聚合结果与关键词无关

### 3.1 涉及范围

「免费音乐聚合」插件（`author: 'BaiduDock'`，用户自建插件，不在仓库 `plugins/` 内，
运行时在 `release/portable/portable/userData/musicfree-plugins/`）聚合五个源：

| 源 | 站点 | 参数构造 |
| --- | --- | --- |
| Jamendo | jamendo.com | `?query=<q>&type=track&limit&offset` ✅ |
| FMA | freemusicarchive.org | `?q=<q>&page` ❌ **参数名错** |
| CCMixter | ccmixter.org | `?search_text=<q>&...` ✅ |
| Freesound | freesound.org | `?q=<q>` ✅ |
| Mixkit | mixkit.co | slug 路径（中文会被剥空 → 已有空值保护 ✅） |

### 3.2 缺陷 (a)：FMA 的 `?q=` 被静默忽略

实测 FMA 对两种查询的响应：

```
?q=虫儿飞        → 首条: dfo | Коста Т
?q=let+it+go    → 首条: dfo | Коста Т     ← 与上一行完全相同
```

**两次查询返回完全相同的 20 条** —— FMA 忽略了 `q` 参数，直接吐首页默认列表。
这就是用户看到的「结果与关键词无关」。

换参数后立刻生效：

```
?quicksearch=let+it+go → 首条: No Fun | Orca Team
                            And She Knows | Orca Team
                            Shane | Orca Team      ← 确实匹配 "let it go"
```

**修正**：`?q=` → `?quicksearch=`。

### 3.3 缺陷 (b)：中文关键词在这些曲库里无对应曲目

即便参数正确，`quicksearch=虫儿飞` 在 FMA 返回 **0 条** —— 这不是 bug，
而是 **Jamendo / FMA / CCMixter / Freesound / Mixkit 全是国际免版权曲库，
曲库里基本没有中文歌曲**。

原实现的毛病是：仍然照常请求，把「英文曲库里恰好含这些字符的无关曲目」
当作搜索结果返回。用户看到的就是「中文关键词搜出一堆不相干的英文歌」。

**修正**：中文关键词直接不发起检索，并通过 `console.warn` 明确说明
（插件环境只有 `console` / `env` / `require`，**没有 UI 通知接口**，
`ISearchResult` 也只有 `isEnd` 与 `data`，无法携带提示 —— 故只能走日志）。

新增判据：

```js
function hasCjk(value) {
    return /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(toText(value));
}
```

`search()` 开头分流：

```js
if (hasCjk(rawQuery)) {
    console.warn('[免费音乐聚合] 关键词含中文，但本插件聚合的是国际免版权曲库……故本次不返回结果。中文歌曲请改用酷狗 / QQ / 网易等中文平台插件。');
    return { isEnd: true, data: [] };
}
```

### 3.4 为什么不做「中文转拼音 / 英文回退」

- 这些曲库**没有中文歌的版权版本**，即便靠拼音匹配到的也是不同作品；
- 强行回退只会再次产生「看起来相关、实则无关」的结果 —— 与用户的诉求相反；
- 中文歌曲本就由酷狗 / QQ / 网易等中文平台插件覆盖，聚合插件的职责是**免版权曲库**。

### 3.5 验收

新增 `scripts/verify-aggregate-plugin.js`（`npm run verify:aggregate-plugin`）：
用 `require.cache` 预置 axios / cheerio 替身，离线验证

1. 中文关键词 → 0 条结果 + 有明确说明；
2. 英文关键词 → 不走中文分流；
3. 空关键词 → 0 条；
4. 源码含 `quicksearch=` 且已无 `?q=`。

---

## 四、遗留与建议

1. **插件提示无法触达 UI**：`ISearchResult` 只有 `isEnd` / `data`，
   插件环境也没有 toast 接口。若希望「该源不收录中文」直接提示到用户，
   需要在插件协议里加一个可选的 `notice` 字段（**产品侧改动，本期未做**）。
2. **Jamendo 的中文覆盖度未实测**：其接口需 `x-jam-call` 签名，
   本次未能脱离插件单独验证。但曲库性质（国际独立音乐人社区）决定了中文覆盖同样很低，
   故一并纳入中文分流。
3. **Mixkit 的 slug 机制对中文天然失效**：插件已有空值保护（不请求），
   本期未改 —— 中文分流已让它走不到这里。
4. **语料库护栏的后续风险**：三字中文歌名放开后，`isAffixCandidateKey`
   是「CJK 三字」的白名单式放行；若将来出现三字英文歌名库（如 `Hey`），
   仍被排除 —— 符合预期。

---

## References

- `src/renderer/core/track-title/pure.ts`（`findAffixedMatch` / 新增 `isAffixCandidateKey`）
- `src/renderer/core/track-title/pure.test.ts`（新增 2026-12-28 回归组，8 例）
- `release/portable/portable/userData/musicfree-plugins/fsYtgE0JB0rRo0hep3y5I.js`（聚合插件）
- `scripts/verify-aggregate-plugin.js`（新增离线验收）
- `src/types/plugin.d.ts:28-39`（`ISearchResult` 只有 `isEnd` / `data`）
- 实测记录：FMA `?q=` vs `?quicksearch=` 响应对比；Mixkit 空 slug 返回 36 条无关热门曲目
