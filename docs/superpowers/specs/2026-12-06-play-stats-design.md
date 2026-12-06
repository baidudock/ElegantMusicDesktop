# 播放统计（听歌记录）设计

> 日期：2026-12-06
> 约束：**不碰音频链路**（`AGENTS.md:120`）
> 状态：本轮实现

## 一、目标与边界

**目标**：在本地记录用户的听歌行为，能查看「今日 / 本周 / 本月 / 累计」的播放时长与次数，
以及按播放次数排序的 Top 歌曲榜；数据可一键清空。

**接入方式（唯一入口）**：只订阅 `trackPlayer.on(...)` 的三个公开事件
`MusicChanged` / `StateChanged` / `ProgressChanged`，**`track-player/index.ts` 一行不改**。

「不碰音频链路」的口径沿用项目既有定义（`track-player/index.ts:106-107`
`setAutoNextInterceptor` 注释）：不加 `crossOrigin`、不动 `captureStream()`、
不动「全局音量 × 本地增益」模型、不碰 `<audio>` 的 `src/volume`。
播放统计连这些都沾不到——它只读事件、只写本地数据库。

## 二、现状盘点：为什么不是重复造轮子

| 已有能力 | 实际含义 | 与统计的关系 |
| --- | --- | --- |
| `playCount`（`MusicSheetlikeItem` 等） | 歌单曲目数 / 音源平台给的播放量元数据 | **不是**用户本地听歌次数 |
| `recently-playlist`（`core/recently-playlist/index.ts:83`） | 去重的最近播放**列表**，`playCount` 就是列表长度 | 只记录「播过哪些」，无次数 / 时长 / 时间聚合 |
| `getUserPreferenceIDB / setUserPreferenceIDB` | Dexie（IndexedDB）持久化，见 `renderer/utils/user-perference.ts` | 直接复用，新 key `playStats` |
| `trackPlayer.on/off` | 公开订阅（EventEmitter3），Last.fm / 睡眠定时已用 | 直接复用 |

结论：**播放统计是真缺口**，且所有基建都是现成的。

## 三、统计口径（必须先定死，否则数字不可信）

1. **有效播放增量**：只在 `0 < delta <= 2` 秒时累加。
   - `delta <= 0`：拖进度条回退、AB 循环跳回 A、切歌归零 → 不计。
   - `delta > 2`：大跳跃 / 长时间挂起 / 跨歌曲 → 不计。
   - 这一条同时让本功能与 **AB 循环**、**Last.fm scrobble**（同样的过滤口径）天然互不污染。
2. **一次「播放」**：切换歌曲时结算上一首；本次累计有效秒数
   ≥ `min(MIN_EFFECTIVE_SECONDS, duration / 2)` 才 `playCount + 1`。
   `duration` 未知 / 非法时回退到固定阈值 15 秒。比 Last.fm 的 scrobble 规则宽松，
   用于「听歌报告」而非「官方榜单上报」。
3. **累计时长**：只累加有效增量，不按 `duration` 补满（没听完就只记实际听的）。
4. **按日归属**：以**结算时刻**的本地日期为准（`YYYY-MM-DD`，本地时区），
   不依赖 UTC，避免跨零点错日。
5. **状态门**：只在 `PlayerState.Playing` 时累计；暂停期间 `ProgressChanged`
   即便偶发触发也不计。

## 四、数据结构

```ts
interface IPlayStatsData {
  version: 1;
  updatedAt: number;                       // 最后写入时间戳
  tracks: Record<string, ITrackStat>;      // key = `${platform}:${id}`
  days: Record<string, IDayStat>;          // key = YYYY-MM-DD
}
interface ITrackStat {
  platform: string; id: string;
  title: string; artist: string;
  playCount: number; totalSeconds: number; lastPlayedAt: number;
}
interface IDayStat { playCount: number; totalSeconds: number; }
```

- `tracks` 增长由 `pruneDays` 之外的策略控制：首版**不自动淘汰曲目**（本地数据量可控），
  但 `days` 保留最近 400 天，防止无限膨胀。
- 老数据 / 解析失败 → `emptyStats()` 兜底，不让统计模块拖垮启动。

## 五、分层与挂载

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 纯逻辑 | `src/renderer/core/play-stats/pure.ts` | key 生成、增量过滤、计数判定、聚合、Top 榜、概览、时长格式化、剪枝 |
| 单测 | `pure.test.ts` | 每个具名值导出都有直接断言（`verify-conventions` 第 5 项硬检查） |
| 装配 | `index.ts` | 订阅三个事件 → 内存累计 → 切歌结算 → 节流持久化；`Store` 暴露 `usePlayStats()` |
| 链路测试 | `runtime.test.ts` | mock 外设驱动「切歌 → 结算 → 聚合 → 写盘」完整链路 |
| 挂载 | `renderer/document/bootstrap.ts` | `setupPlayStats()`，幂等，与 `setupLastFmScrobbler()` 并列 |
| UI | 设置页新分区 `playStats` | 概览卡片 + Top 歌曲榜 + 清空按钮 |

**不改** `track-player/index.ts`、`audio-controller.ts`、任何可视化 / karaoke 代码。

## 六、持久化与节流

- 写盘只走 `setUserPreferenceIDB("playStats", data)`；需在
  `src/types/user-perference.d.ts` 的 `IUserPreference.IDBType` 补一行类型声明。
- **触发时机**：① 切歌结算（必然写）；② 每 60 秒定时 flush 一次（防止长时间单曲循环丢数据）；
  ③ `visibilitychange` 页面隐藏时 flush。
- **不每帧写**：`ProgressChanged` 只更新内存，避免 Dexie 事务打爆主线程。
- 启动 `getUserPreferenceIDB` 异步读回；读失败按空数据统计，不阻塞。

## 七、UI 形态

设置页新增分区 `playStats`（`routers/index.ts` 注册，分区名 `settings.section_name.play_stats`），
理由：新增侧边栏 / 路由视图要改分散的导航表（`/main/recently_play` 这类），范围大、回归面广；
设置页分区是**一处注册 + 一个自包含组件**，且 `About` / `Backup` 本来就在设置页，形态一致。

展示：概览（今日 / 本周 / 本月 / 累计时长、播放次数、去重曲目数）、
Top 10 歌曲（次数、累计时长）、清空按钮（二次确认）。

## 八、隐私

- 数据**只存本地 IndexedDB**，不上传、不写入任何网络请求。
- 不记录文件路径 / URL / 凭据；曲目只存 `platform/id/title/artist`。
- 提供一键清空；统计不随备份恢复自动扩散（首版不接入备份导出）。

## 九、验证

| 层次 | 手段 | 期望 |
| --- | --- | --- |
| 纯逻辑 | `node:test` | 增量过滤、跨零点、阈值边界、Top 排序、空数据、剪枝全有断言 |
| 链路 | `runtime.test.ts`（mock 外设） | 切歌结算、seek 不计、暂停不计、节流写盘次数可控 |
| 静态 | `tsc` / `eslint ./src` / `verify:conventions` | 0 错、三语 key 一致、pure 导出 0 缺口 |
| 产物 | `package` + `deploy:portable` | 新 bundle 含统计代码 |
| 真机 | `verify:desktop` / `verify:isolation` | 7/7、13/13（证明播放器 / 窗口行为无回归） |

统计数字本身需**人工真机确认**：播放两首歌后打开设置页看概览是否变化
（自动化冒烟目前不覆盖设置页分区渲染）。

## 十、已知边界（首版）

- 不含导出 CSV / 听歌报告图片、不含离线补算、不含跨设备同步。
- 网页版与桌面版共用渲染层但**各自独立数据库**，统计不共享。
- 「本周」按自然周（周一起算）、「本月」按自然月；时区取本地。
- 若将来收紧 `webSecurity` 或重构持久化，本模块只需换 `setUserPreferenceIDB` 实现。
