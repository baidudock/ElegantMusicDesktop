import { contextBridge, ipcRenderer } from "electron";

ipcRenderer.on("@/shared/plugin-manager/sync-plugins", (_evt, newPlugins) => {
    pluginUpdateCallback?.(newPlugins);
});

let pluginUpdateCallback: (plugins: IPlugin.IPluginDelegate[]) => void;

function onPluginUpdated(callback: (plugins: IPlugin.IPluginDelegate[]) => void) {
    pluginUpdateCallback = callback;
}


interface IPluginDelegateLike {
    platform?: string;
    hash?: string;
}

async function callPluginMethod<
    T extends keyof IPlugin.IPluginInstanceMethods,
>(
    pluginDelegate: IPluginDelegateLike,
    method: T,
    ...args: Parameters<IPlugin.IPluginInstanceMethods[T]>
) {
    return (await ipcRenderer.invoke("@shared/plugin-manager/call-plugin-method", {
        hash: pluginDelegate.hash,
        platform: pluginDelegate.platform,
        method,
        args,
    })) as ReturnType<IPlugin.IPluginInstanceMethods[T]>;
}

async function reloadPlugins() {
    const result = await ipcRenderer.invoke("@shared/plugin-manager/load-all-plugins");
    pluginUpdateCallback?.(result);
    // 返回插件列表本身：调用方（如真机验收脚本）需要权威计数，
    // 而 onPluginUpdated 的回调槽在 preload 里是单槽位，
    // 后注册者会覆盖先注册者 —— 靠回调拿数量不可靠。
    return result;
}

async function uninstallPlugin(hash: string) {
    await ipcRenderer.invoke("@shared/plugin-manager/uninstall-plugin", hash);
}

async function updateAllPlugins() {
    ipcRenderer.emit("@shared/plugin-manager/update-all-plugins");
}

async function installPluginFromRemote(url: string) {
    return await ipcRenderer.invoke("@shared/plugin-manager/install-plugin-remote", url);
}

async function installPluginFromLocal(url: string) {
    return await ipcRenderer.invoke("@shared/plugin-manager/install-plugin-local", url);
}

async function getLastInstallAudit() {
    return await ipcRenderer.invoke("@shared/plugin-manager/last-install-audit");
}

/**
 * 查询插件的宿主能力授权快照（2026-12-28，D 阶段 M0）。
 *
 * 只读通道 —— 返回每个已加载插件的「声明了什么 / 授予了什么 / 为什么拒」，
 * 供真机验收脚本与设置页的「插件能力」说明使用。
 * 不提供任何「提权」入口。
 */
async function getCapabilityGrants() {
    return await ipcRenderer.invoke("@shared/plugin-manager/get-capability-grants");
}

/**
 * 查询插件子进程状态（D 阶段 M1）。
 *
 * 只读通道 —— 返回每个插件的执行模式（子进程 / legacy）、子进程运行状态、
 * 崩溃记录。用于真机验收与调试面板。
 */
async function getPluginProcesses() {
    return await ipcRenderer.invoke("@shared/plugin-manager/get-plugin-processes");
}

const mod = {
    onPluginUpdated,
    callPluginMethod,
    reloadPlugins,
    uninstallPlugin,
    updateAllPlugins,
    installPluginFromLocal,
    installPluginFromRemote,
    getLastInstallAudit,
    getCapabilityGrants,
    getPluginProcesses,
};

contextBridge.exposeInMainWorld("@shared/plugin-manager", mod);
