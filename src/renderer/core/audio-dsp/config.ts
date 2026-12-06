/**
 * 特性开关读取（D2：AppConfig 持久化 + 默认 false + prod 无 UI 入口）。
 *
 * `IAppConfig` 的所有 key 都是可选的，用户的旧配置文件里没有
 * `audioDsp.enabled` 时 `getConfig` 返回 undefined；这里显式兜底成 false，
 * 因此**不需要 schema 迁移**，也不会因为类型异常误开。
 */
import AppConfig from "@shared/app-config/renderer";

import { DSP_DEFAULT_ENABLED } from "./pure.ts";

export function isAudioDspEnabled(): boolean {
    const raw = AppConfig.getConfig("audioDsp.enabled");
    return typeof raw === "boolean" ? raw : DSP_DEFAULT_ENABLED;
}
