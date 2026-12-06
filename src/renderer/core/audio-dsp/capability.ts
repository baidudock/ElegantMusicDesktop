/**
 * 只读能力探测（阶段 1 骨架）。
 *
 * 不访问浏览器全局、不读取音频元素属性、不创建任何节点：
 * 所有环境事实由调用方注入，本模块只把「事实」翻译成准入输入。
 * 阶段 2 才会把真实探测结果注入进来；阶段 1 只用保守占位值。
 *
 * 隐私：输入只含 origin 分类与布尔能力位，不含完整音源 URL 与凭据。
 */
import { classifySource, type ICapabilityInput } from "./pure.ts";

export interface IProbeEnv {
    /** 音源 origin（只记 origin，不记完整 URL） */
    sourceOrigin: string;
    /** 页面 origin */
    pageOrigin: string;
    /** 是否本地文件（由调用方从公开元数据注入，不读元素属性） */
    isLocalFile: boolean;
    /** 特性开关是否已打开；关闭态根本不会走到探测 */
    featureEnabled: boolean;
    visualizationActive: boolean;
    audioContextAvailable: boolean;
    elementOwned: boolean;
    desktopOnly: boolean;
}

/**
 * 阶段 1 的占位环境：**所有能力位都按最坏情况**，因此恒不推出 allow。
 * 这不是真实探测结果，只是保证「开关打开也零行为改动」的保守默认。
 * 阶段 2 必须用真实注入替换它，并补有音源的真机基线。
 */
export const CONSERVATIVE_PROBE_ENV: IProbeEnv = Object.freeze({
    sourceOrigin: "",
    pageOrigin: "",
    isLocalFile: false,
    featureEnabled: true,
    visualizationActive: true,
    audioContextAvailable: false,
    elementOwned: true,
    desktopOnly: false,
});

/** 返回一个可重复调用的只读探测器；不缓存时间、不缓存播放器状态 */
export function createCapabilityProbe(env: IProbeEnv): () => ICapabilityInput {
    const frozen: IProbeEnv = Object.freeze({ ...env });
    return () => ({
        sourceClass: classifySource(
            frozen.sourceOrigin,
            frozen.pageOrigin,
            frozen.isLocalFile,
        ),
        featureEnabled: frozen.featureEnabled === true,
        visualizationActive: frozen.visualizationActive === true,
        audioContextAvailable: frozen.audioContextAvailable === true,
        elementOwned: frozen.elementOwned === true,
        desktopOnly: frozen.desktopOnly === true,
    });
}
