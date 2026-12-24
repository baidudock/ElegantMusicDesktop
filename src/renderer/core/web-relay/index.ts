/**
 * 桌面版 → Web 服务端的「插件调用中继」客户端。
 *
 * ## 背景
 *
 * 网页版部署在 Render 免费层（新加坡），插件是在**服务端**跑的，
 * 而网易云 / 酷狗会对海外 IP 风控（网易云 `code=-462`、酷狗返回空）。
 * 于是网页版里「搜索完整播放版本」永远只剩 QQ 音乐一个来源。
 *
 * 桌面端在国内，插件全都正常。所以桌面端启动时向服务端登记，
 * 服务端遇到本地跑不出结果的插件调用时，把任务交回给桌面端执行。
 *
 * ## 行为
 *
 * - 没配 `webServer.url`：不启动（与歌单推送一致）
 * - 服务端不可达 / 休眠：每隔几秒重试，不影响应用本身
 * - 桌面端关机：服务端自然就找不到中继，退回原来的行为
 *
 * 详见 `src/server/relay.ts`。
 */

import { getJson, postJson } from "@/common/http-request";
import { delay } from "@/common/time-util";
import AppConfig from "@shared/app-config/renderer";
import PluginManager from "@shared/plugin-manager/renderer";
import {
    getWebServerUrl,
    pushLibraryToWebServer,
} from "@renderer/core/web-sync";

/** 服务端下发的任务 */
interface IRelayTask {
    id: string;
    hash: string;
    platform: string;
    method: string;
    args: any[];
}

/** 轮询响应 */
interface IRelayPollResponse {
    task?: IRelayTask | null;
    /**
     * 服务端的歌单库是不是空的。
     *
     * Render 免费层没有持久盘，重新部署会把 /data 清空。
     * 桌面端常开着的时候，它就是那个能补推的人。
     */
    libraryMissing?: boolean;
}

let started = false;

/** 已经补推成功过了（同一轮运行里只补一次） */
let libraryRestored = false;
/** 上一次尝试补推的时间 */
let lastLibraryPushAt = 0;

/** 两次补推之间至少隔多久（毫秒） */
const libraryPushInterval = 30 * 1000;

/** 启动中继客户端 */
export function setupWebRelay(): void {
    if (started) {
        return;
    }
    started = true;
    void run();
}

/** 读配置里的中继令牌 */
function getRelayToken(): string {
    return (AppConfig.getConfig("webServer.token") ?? "").trim();
}

async function run(): Promise<void> {
    const url = getWebServerUrl();
    if (!url) {
        return;
    }
    const token = getRelayToken();

    /**
     * 服务端下发的客户端标识。
     *
     * 每次 poll 都要带上它，服务端据此判断「这是我的桌面端」而不是
     * 外部探测。没有它的话，外部对 poll 端点的访问会刷新服务端的
     * 在线判定，导致服务端把插件调用交给一个并不存在的桌面端。
     */
    let clientId = "";

    /* 登记自己 */
    try {
        const registered = await postJson<{ clientId?: string }>(
            `${url}/api/relay/register`,
            { token },
        );
        clientId = (registered?.clientId ?? "").trim();
        console.log("[web-relay] 已向服务端登记", clientId ? `clientId=${clientId}` : "");
    } catch (e) {
        // 服务端还没起 / 令牌不对：不影响应用本身，继续重试
        console.log("[web-relay] 登记失败，稍后重试", e);
    }

    for (;;) {
        try {
            /**
             * 还没拿到 clientId（首次登记失败，或服务端重启换了标识）时
             * 重新登记一次 —— 拿不到它，服务端不会把我们算作在线客户端，
             * 中继任务就永远派不到我们手上。
             */
            if (!clientId) {
                try {
                    const registered = await postJson<{ clientId?: string }>(
                        `${url}/api/relay/register`,
                        { token },
                    );
                    clientId = (registered?.clientId ?? "").trim();
                } catch (e) {
                    console.log("[web-relay] 重新登记失败，稍后重试", e);
                }
            }
            const pollUrl =
                `${url}/api/relay/poll?token=${encodeURIComponent(token)}` +
                (clientId ? `&clientId=${encodeURIComponent(clientId)}` : "");
            const payload = await getJson<IRelayPollResponse>(pollUrl);
            if (payload?.libraryMissing) {
                await restoreLibrary(url);
            }
            const task = payload?.task;
            if (task) {
                await execute(url, token, task);
            } else {
                await delay(2000);
            }
        } catch (e) {
            // 服务端休眠 / 网络不通 / 令牌不对
            await delay(5000);
        }
    }
}

/**
 * 服务端的歌单库空了（被重新部署清掉了），把本地那份补推上去。
 *
 * 桌面版是主副本，所以用 overwrite：推上去的就是最终版本，
 * 不会被服务端已有的旧数据挡住。
 */
async function restoreLibrary(url: string): Promise<void> {
    if (libraryRestored) {
        return;
    }
    const now = Date.now();
    if (now - lastLibraryPushAt < libraryPushInterval) {
        return;
    }
    lastLibraryPushAt = now;
    const result = await pushLibraryToWebServer("overwrite", url);
    if (!result.pushed) {
        console.log("[web-relay] 补推歌单失败", result.reason);
        return;
    }
    if (!result.musicAdded) {
        // 本地一首歌都没有，推上去也是空的：别再反复试了
        libraryRestored = true;
        console.log("[web-relay] 本地没有歌，服务端那份也没法补");
        return;
    }
    libraryRestored = true;
    console.log("[web-relay] 服务端歌单库是空的，已补推本地歌单");
}

/** 执行一个任务并把结果回传服务端 */
async function execute(
    url: string,
    token: string,
    task: IRelayTask,
): Promise<void> {
    let result: any = null;
    let error: string | undefined;
    try {
        result = await (PluginManager.callPluginDelegateMethod as any)(
            { platform: task.platform, hash: task.hash },
            task.method,
            ...(task.args ?? []),
        );
    } catch (e: any) {
        error = String(e?.message || e);
    }
    try {
        await postJson(`${url}/api/relay/result`, {
            token,
            id: task.id,
            result,
            error,
        });
    } catch (e) {
        console.log("[web-relay] 回传结果失败", e);
    }
}
