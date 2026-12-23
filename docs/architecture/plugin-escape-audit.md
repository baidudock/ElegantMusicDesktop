# 插件执行边界风险审计与告知（2026-12-23）

> 关联：`docs/review-2026-12-16.md` §1.1（插件执行边界未收口）
> 定位：**只审计、只告知、零阻断**——为后续真正的进程隔离（D 阶段）争取可见性与可追溯性。
> 用户决策：先做逃逸风险审计 + 告知，零破坏现有插件，不等 MSVC 工具链。

---

## 一、关键发现：逃逸是现网事实，不是理论风险

`src/shared/plugin-manager/main/plugin.ts` 用 `Function(...)` 在主进程求值插件代码：

```ts
_instance = Function(`
    'use strict';
    return function(require, __musicfree_require, module, exports, console, env, process) {
        ${funcCode}
    }
`)()(_require, _require, _module, _module.exports, console, env, _process);
```

`_require` 白名单只放行 9 个包（`cheerio` / `crypto-js` / `axios` / `dayjs` / `big-integer` /
`qs` / `he` / `@react-native-cookies/cookies` / `webdav` / `musicfree/storage`），
但 `Function` 包裹的是普通函数作用域，不是真沙箱。

**2026-12-23 实测用户便携版 12 个插件**，发现 PlaylistOut 官方插件
（`K6sFXJk3NHdJ4cH9lxom_.js`，v2.3.0）已在主动利用逃逸路径，其源码注释明确写明：

> 「插件运行在 Function(...) 沙箱中，沙箱白名单 `require('fs')` 返回 null；
> 但通过 `new Function('s', 'return import(s)')` 调用原生 ESM dynamic import('module')」
> 「Tier 2: new Function 逃逸沙箱 → 真实 `process.mainModule.require`」

用途是读取本地 UTF-8 歌单 JSON 文件（本地歌单导入功能）。实测命中 6 条逃逸规则：
`function-constructor`、`dynamic-import`、`process-main-module`、`process-binding`、
`global-probe`、`fs-require`。

**这一发现直接决定了修复路径**：
- 静态拦截 `new Function` / `process.mainModule` 会让 PlaylistOut 的本地歌单导入立即失效；
- 简单收紧 `Function()` 作用域同样无效（`new Function()` 可在任意位置重新拿到构造器）；
- 真正的边界收口必须靠**进程隔离 + 受控能力通道**（§1.1 D 阶段），且需为这类插件提供
  官方受限 fs 替代 API 或接受其功能降级。

### 既有防护边界（避免重复劳动）

| §1.1 阶段 | 内容 | 状态 |
| --- | --- | --- |
| A | 远程安装源强制 HTTPS（回环除外）+ 证书校验 + 30s 超时 + 10MB 上限 | ✅ 12-17 已落地 |
| B | 安装前 SHA256 指纹展示 + 下载审计日志 | ✅ 12-17 已落地 |
| **B+** | **执行边界逃逸特征审计 + 安装后风险告知** | ✅ **本次（12-23）** |
| C | 发布者签名 / 清单哈希期望值验签 | ❌ 未做（现有 12 插件均无签名） |
| D | 插件执行迁出主进程（utilityProcess / 子进程 + RPC 白名单） | ❌ 未做（数周级） |

---

## 二、实现方案

### 2.1 纯模块：`src/shared/plugin-manager/main/escape-audit.pure.ts`

零依赖，符合 `npm run verify:conventions`。导出：

| 导出 | 职责 |
| --- | --- |
| `stripJsComments(code)` | 轻量状态机剥离单行/块注释，保留字符串字面量（避免 `https://` 被误剥） |
| `findEscapePatterns(codeWithoutComments)` | 按规则表匹配，返回 `IEscapeFinding[]`（rule / level / label / count） |
| `summarizeEscapeLevel(findings)` | 汇总为 `clean` / `warning` / `critical` |
| `auditPluginEscapeRisk(code)` | 主入口，组合上述三者 |

**规则表**（仅在剥注释后的代码上匹配，保守精确、宁可漏报不误伤）：

| rule | level | 匹配目标 |
| --- | --- | --- |
| `function-constructor` | critical | `(new )?Function(` 动态代码构造 |
| `direct-eval` | critical | `eval(` |
| `dynamic-import` | critical | `import(` 动态 ESM 导入 |
| `process-main-module` | critical | 以 `process` 结尾的标识符 `.mainModule`（覆盖 `realProcess.mainModule` 变体） |
| `process-binding` | critical | `process.binding` / `_linkedBinding` / `dlopen` |
| `constructor-reflect` | critical | `constructor.constructor` / `__proto__` |
| `global-probe` | critical | `globalThis` / `global.` |
| `fs-require` | warning | `require('fs')` |
| `child-process` | warning | `child_process` |

**注释剥离的必要性**：PlaylistOut 的注释里大段描述「new Function 逃逸」等手法；
若不先剥注释，会产生大量误报。状态机同时保留字符串字面量中的 `//`，避免破坏 URL。

### 2.2 真实插件校准结果

对用户便携版 12 个插件全量扫描：

| 结果 | 数量 | 插件 |
| --- | --- | --- |
| `critical` | 1 | `K6sFXJk3NHdJ4cH9lxom_.js`（PlaylistOut，6 条规则） |
| `clean` | 11 | 其余全部 |

**零误伤**，这是「只告知、不阻断」得以成立的前提。

### 2.3 接入链路（零破坏契约）

| 位置 | 改动 |
| --- | --- |
| `plugin.ts` | `Plugin` 新增 `escapeAudit` 字段；构造时审计字符串源码；命中非 clean 时 `logger.logInfo("[plugin][escape-audit] ...")` 留痕（含 name / path / hash / level / rules） |
| `main/index.ts` | `lastInstallAudit` 字段；`installPluginFromRawCodeImpl` 写入；新增只读 IPC `@shared/plugin-manager/last-install-audit` |
| `preload.ts` / `renderer.ts` | 暴露并透传 `getLastInstallAudit()` |
| `plugin-manager-view/index.tsx` | 安装成功 toast 后异步读取审计结果，非 clean 时追加 `toast.warn`（三语 i18n `escape_audit_warning`） |
| `res/lang/*.json` | 新增 `plugin_management_page.escape_audit_warning`（zh-CN / en-US / zh-TW） |

**不改变任何既有返回值、安装判定与执行流程**——PlaylistOut 等依赖逃逸的插件照常加载与运行。

---

## 三、验证

| 项 | 结果 |
| --- | --- |
| `escape-audit.pure.test.ts` | 14/14（含 PlaylistOut 真实逃逸片段、注释不误报、规则边界） |
| `npm test` | 1966 / fail 0 / cancelled 0 |
| `npx tsc --noEmit` | 0 错误 |
| `npm run verify:conventions` | 通过（i18n 884 key / pure 85 个） |
| `npx eslint ./src --no-fix` | 0 error（293 warning 历史基线） |
| 真机 `npm run verify:plugin-escape-audit` | **11/11**（含 12 插件零回归、PlaylistOut 判 critical、三条逃逸规则命中） |
| 真机 `npm run verify:plugin-supply-chain` | **6/6**（既有加固无回归） |
| 真机 `npm run verify:desktop` | **7/7** |
| 打包 + 部署便携版 | 成功（9 分钟，robocopy 退出码 3） |

---

## 四、后续路线

1. **D 阶段进程隔离**是唯一根本解法：把 `Function()` 迁到独立子进程 / `utilityProcess`，
   通过 RPC 暴露白名单 API，并为 PlaylistOut 的本地歌单读取提供受限 fs 通道。
2. 在那之前，本审计提供三层可见性：主进程日志留痕、安装后 toast 告知、真机验收脚本可断言。
3. 审计**不是安全边界**——它不阻止恶意代码执行，只让「装进来的东西具备什么能力」可见。
