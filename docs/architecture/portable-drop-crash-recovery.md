# 便携版启动十几秒后自行退出 —— 根因与修复（2026-12-25）

## 一、现象

便携版（`release/portable/MusicFree.exe`）启动后**十几秒内自行退出**：

- 进程数从 6 归零，无任何提示；
- 主进程日志停在启动后 1~5 秒（`First Screen` 之后就不再有输出）；
- **Windows 事件日志里查不到任何崩溃记录** —— `Application Error`（Id 1000）、
  `Windows Error Reporting`（Id 1001）、`Application Hang`（Id 1002）全都没有；
- 应用自身的 `main.log` 也没有退出记录。

干净退出 + 无崩溃记录，让它一直查不出原因。

## 二、取证

### 2.1 关键证据：Chromium 自己的致命日志

把 stderr 落到文件后，退出前的最后几行是：

```
[32348:1225/220016.469:ERROR:gpu_process_host.cc(991)] GPU process exited unexpectedly: exit_code=-1073740791
[32348:1225/220016.511:ERROR:gpu_process_host.cc(991)] GPU process exited unexpectedly: exit_code=5
... （连续 8 次 exit_code=5）
[32348:1225/220016.833:FATAL:gpu_data_manager_impl_private.cc(448)] GPU process isn't usable. Goodbye.
```

读法：

- `-1073740791` = `0xC0000409` = `STATUS_STACK_BUFFER_OVERRUN`。
  在 Chromium 里这是 `__fastfail` 的退出码，来源是 GPU 进程内部的断言失败
  （stderr 里同时能看到 `check.cc(297) Check failed: false. NOTREACHED`）。
- `exit_code=5` 是 Chromium 的 `content::RESULT_CODE_KILLED` ——
  **Chromium 主动杀掉**重启出来的 GPU 进程，不是操作系统的 access denied。
- 最后那句 `FATAL: ... GPU process isn't usable. Goodbye.` 是 Chromium
  **终止浏览器进程**的直接原因。

所以真实的死亡链条是：

> GPU 进程断言崩溃 → Chromium 连环重启并杀掉 GPU 进程 → 判定 GPU 不可用
> → FATAL 终止浏览器进程 → 应用（连同托盘、播放）一起消失。

主进程走的是 Chromium 的终止路径，不是 Windows 层面的硬崩溃 ——
这正好解释了为什么事件日志里一个字都没有。

### 2.2 排除掉几个看似可疑的因素

| 怀疑项 | 实测 | 结论 |
| --- | --- | --- |
| `ELECTRON_RUN_AS_NODE=1` | 部分宿主环境注入。Electron 程序会以**纯 Node 模式**启动：不拉起 Chromium，参数被 Node 解析（`bad option: --enable-logging`），无脚本参数时读空 stdin 后以退出码 0 结束 | **确实致命**，但只解释"完全没反应"，不解释"跑起来又死" |
| `NODE_OPTIONS` 的 `--require` shim | shim 是 WorkBuddy 的 safe-delete 钩子，给 fs 删除操作套了拦截 | 无关：带它启动的实例照样能跑好几分钟 |
| 部署目录的 GPU 依赖被改坏 | `vk_swiftshader.dll` / `d3dcompiler_47.dll` / `libEGL.dll` / `libGLESv2.dll` / `vulkan-1.dll` 与 `out/` 逐个比对 SHA256 | 全部一致，无损坏 |
| 可视化窗口（透明 + GPU 合成）引发崩溃 | `config.json` 里 `visualization.enabled = false`，崩溃发生时窗口根本没开 | 排除 |
| GPU 崩溃是偶发 | 5 次不带规避手段的启动，**每次**都出现 GPU 进程崩溃 | 系统性，非偶发 |

### 2.3 一次走错的判断（留档）

中途曾用两组对照实验得出"根因是 stdout 继承了父进程的管道"：

| 实验 | stdout 承接方式 | 结果 |
| --- | --- | --- |
| A | 重定向到文件 | 启动后 6 进程正常，跨过调用边界仍存活 |
| B | 继承父进程管道 | 启动后约 5 秒死亡 |

**这个结论不成立。** 后续用重定向方式启动的实例（22:00 那次）照样 FATAL 退出了。
真实情况是：GPU 崩溃后，Chromium 有时能恢复（实验 A 只是运气好，重启了 3 次就稳住了），
有时会升级成 FATAL。stdout 管道只影响"崩得早还是晚"，不决定"崩不崩"。

## 三、修复

### 3.1 根因修复：禁用 GPU 加速（`src/main/index.ts`）

主进程启动前加：

```ts
if (!process.env.MUSICFREE_ENABLE_GPU) {
    app.commandLine.appendSwitch("disable-gpu");
}
```

依据：

- 本应用用不到 GPU 加速 —— 可视化走的是 **Canvas 2D**
  （`src/renderer-visualization/core/engine.ts` 的 `canvas.getContext("2d")`），
  没有 WebGL、没有视频、没有 3D；
- 实测**关掉 GPU 反而更快**：首屏 2.34s，而开着 GPU 时是 2.46~3.96s
  （省掉了 GPU 进程的启动开销）；
- `--disable-gpu` 启动后 stderr 里**一条 GPU 进程错误都没有**，也不再有 FATAL。

需要硬件加速的机器可以设 `MUSICFREE_ENABLE_GPU=1` 打开 —— 前提是那台机器的
GPU 进程扛得住 Chromium 118 的断言。

### 3.2 顺带治好的：音频服务崩溃循环

3.1 的可观测性（`child-process-gone` 处理器）上线后，立刻暴露出**另一个
改动前就存在**的问题：

```
[info] [crash] 子进程异常退出 {"type":"Utility","reason":"crashed","exitCode":5,"name":"Audio Service"}
```

Chromium 的 Audio Service 工具进程在**崩溃循环** —— 崩了被 Chromium 杀掉重启
（`exitCode=5` = `content::RESULT_CODE_KILLED`），实测 **2 分钟内 2400+ 次**。

对照实验确认它与 GPU 无关：开 GPU / 关 GPU 两组里都同样在崩
（开 GPU 组 20 秒内 24 次）。根因大概率在本机音频驱动的默认输出格式上。

解法是 Chromium 自带的开关，把音频服务收回主进程：

```ts
if (!process.env.MUSICFREE_ENABLE_OUT_OF_PROCESS_AUDIO) {
    app.commandLine.appendSwitch("disable-features", "AudioServiceOutOfProcess");
}
```

实测 **40 秒内 0 次崩溃**。代价是音频处理占用主进程一点 CPU，对本应用可忽略。

### 3.3 启动侧：`scripts/launch-portable.js`（新增）

`npm run start:portable` 启动便携版，顺带堵住两个启动卫生问题
（它们不是本次 FATAL 的根因，但都会让应用莫名其妙消失）：

1. 剥掉 `ELECTRON_RUN_AS_NODE` 与 `NODE_OPTIONS`；
2. **stdout/stderr 重定向到 `release/portable/launch.*.log`**（已被 `.gitignore`
   的 `release/portable/**/*.log` 排除，不污染 git status）。
   应用会往 stdout 灌大量内容（实测单次歌词搜索的 `console.log` 就能刷 70KB+），
   父进程一退出，管道写端失效，后续写入失败会连带影响子进程；
3. `detached: true` + `unref()`，让应用脱离脚本进程，脚本退出不影响它；
4. 启动 3 秒后回查一次 PID，进程不在就提示"便携版本来就开着"
   （单实例锁会让新实例自行退出，这是正常行为）；
5. 每次启动先把上一轮的日志轮转成 `launch.*.prev.log` —— 上一轮的 stderr
   是复盘"上次为什么挂了"的关键证据（Chromium 的 FATAL 就写在里面），
   但直接追加会让新旧记录混在一起，看不出哪条属于哪次运行。

### 3.4 应用侧：崩溃可观测 + 窗口自愈（`src/main/index.ts`）

- `app.on("child-process-gone")` 与 `render-process-gone` 处理器，把退出类型、
  原因、退出码记进 `main.log`。下次再掉线能直接定位到是谁挂的、为什么挂。
- `window-all-closed` 改为：若**刚刚发生过崩溃**（10 秒内）且重建次数未超上限
  （3 次），不退出进程，延迟 1 秒重建主窗口；否则照旧 `app.quit()`。
  次数上限是必需的 —— GPU 彻底不可用时，重建的窗口会立刻再崩，
  无上限就变成"建窗 → 崩 → 建窗"的死循环，比直接退出更糟。

**注意**：这层兜底挡不住 Chromium 的 `FATAL: GPU process isn't usable` ——
那条 FATAL 由 Chromium 自己执行，应用层的 JS 处理器来不及跑。
所以 3.1 才是根因修复，3.3 只负责让"渲染进程挂了"这类可恢复的情况不再带走整个应用。

## 四、验证

- `npx tsc --noEmit` → 0 error；
- `npx eslint src/main/index.ts scripts/launch-portable.js` → 0 error
  （`src/main/index.ts` 的 `catch (e)` 未使用告警是改动前就有的）；
- `npm run build:portable` → 类型检查 / 单元测试 / 约定检查 / 打包 / 产物校验全通过；
- `npm run start:portable` 启动 → 进程正常，窗口正常，stderr 无 GPU 错误，
  `source-health` 按 5 分钟周期持续触发，不再掉线；
- 音频服务崩溃：修复前 2 分钟 2400+ 次，修复后 40 秒 0 次。

## 五、遗留

> 以下三项已在 2026-12-26 全部处理完毕，详见
> [`runtime-stability-deep-dive.md`](./runtime-stability-deep-dive.md)。
> 这里保留当时的原始记录。

1. **GPU 进程本身的崩溃没被修，只是被绕开了**。根因在这台机器的图形栈
   （虚拟显卡 / 驱动），与应用代码无关。需要查的话得看
   `GPU process exited unexpectedly` 时的 Chromium GPU 进程栈，
   本机没有配套的调试符号，暂无法定位到具体断言。
2. **音频服务崩溃的根因也没被定位**。`AudioServiceOutOfProcess` 是绕开，
   不是修复 —— 本机音频驱动的默认输出格式仍可能是问题根源，
   换成独立音频服务（`MUSICFREE_ENABLE_OUT_OF_PROCESS_AUDIO=1`）仍会崩。
3. **更新检查一直失败**：`raw.githubusercontent.com` 与 `cdn.jsdelivr.net`
   拉 `version.json` 报 `ECONNRESET`。应用自己的智能分流判定为 `mode=direct`，
   没走系统代理，因此出不了网。与本次修复无关，另行处理。
