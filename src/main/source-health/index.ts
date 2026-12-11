/**
 * 音源健康探测编排（主进程）。
 *
 * 启动时与每 5 分钟探测各取链上游的可用性，结果供插件与 UI 读取。
 * 探测走主进程 axios，会经过 proxy-config 的域名分流拦截器（国内域名直连）。
 *
 * 判据与探针曲目（2026-12-11 修正）：
 *  - 探针必须验证「能拿到可播直链」，而不是只看元数据接口有 url 字段；
 *  - 固定曲目 ID 会随时间下线 / 转付费，酷我改为每次探测前动态取可播 rid，
 *    静态列表仅作搜索接口故障时的兜底；
 *  - 每个源最多尝试 2~3 个目标，任一成功即视为健康。
 */
import axios from "axios";
import logger from "@shared/logger/main";
import {
    createSourceHealth,
    healthSnapshot,
    isHealthyResponse,
    pickPlayableKuwoRids,
    rankSources,
    recordProbe,
    type SourceId,
    type ISourceHealth,
} from "./pure.ts";

/** 探测间隔：5 分钟 */
const PROBE_INTERVAL_MS = 5 * 60 * 1000;
/** 单次探测超时 */
const PROBE_TIMEOUT_MS = 8000;

const USER_AGENT =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36";

const KUWO_HOST = "https://www.kuwo.cn";
const KUWO_SEARCH_API = `${KUWO_HOST}/openapi/v1/www/search/searchMusicBykeyWord`;
const KUWO_PLAY_API = `${KUWO_HOST}/openapi/v1/www/music/playUrl`;

/** 组装酷我取链探测 URL */
function kuwoPlayUrl(rid: string): string {
    return `${KUWO_PLAY_API}?mid=${rid}&type=music&httpsStatus=1`;
}

/** 探测目标定义 */
const PROBES: Record<SourceId, string[]> = {
    // 2026-12-03 实测：003MknNc2PYMcn 已无可用音源（各档均 110000）；
    // 004Z8Ihr0JIu5s（七里香）q4/q6/q8 均返回有效直链，用它作探针。
    vkeys: [
        "https://api.vkeys.cn/music/tencent/song/link?mid=004Z8Ihr0JIu5s&quality=4",
    ],
    // 这两个 rid 是 2026-12-11 实测可播的静态兜底；正常路径走动态搜索。
    // 原来的 181394（已下线）/ 1318744（付费内容）会把健康网关误判为失效。
    "kuwo-openapi": ["350122583", "661044811"].map(kuwoPlayUrl),
    // Meting 的 type=song 只列元数据（数组里恒有 url 字段，是假阳性）；
    // 真正决定能否播放的是 type=url。netease 平台 302 到真实 mp3，
    // tencent 平台当前返回空，两条任一给出直链即算健康。
    meting: [
        "https://api.injahow.cn/meting/?server=netease&type=url&id=417859631",
        "https://api.injahow.cn/meting/?server=tencent&type=url&id=004Z8Ihr0JIu5s",
    ],
};

/** 各源状态 */
const states: Record<SourceId, ISourceHealth> = {
    vkeys: createSourceHealth("vkeys"),
    "kuwo-openapi": createSourceHealth("kuwo-openapi"),
    meting: createSourceHealth("meting"),
};

/** 定时器句柄 */
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * 动态取当前可播的酷我 rid 作为探针曲目。
 * 搜索接口不可用时回退静态列表，避免探测本身失败被误记成「音源失效」。
 */
async function resolveKuwoProbeUrls(): Promise<string[]> {
    try {
        const res = await axios.get(KUWO_SEARCH_API, {
            params: { key: "流行", pn: 1, rn: 10 },
            timeout: PROBE_TIMEOUT_MS,
            headers: { "user-agent": USER_AGENT, referer: `${KUWO_HOST}/` },
            proxy: false,
        });
        const rids = pickPlayableKuwoRids(res.data, 3);
        if (rids.length) {
            return rids.map(kuwoPlayUrl);
        }
    } catch (e) {
        logger.logInfo("[source-health] 酷我动态探针曲目获取失败，回退静态兜底", {
            error: (e as Error)?.message,
        });
    }
    return PROBES["kuwo-openapi"];
}

/** 探测单个源（返回是否成功） */
async function probeSource(id: SourceId): Promise<{ ok: boolean; error?: string }> {
    const urls = id === "kuwo-openapi" ? await resolveKuwoProbeUrls() : PROBES[id];
    const isMeting = id === "meting";
    let lastError = "无探测目标";

    for (const url of urls) {
        try {
            const res = await axios.get(url, {
                timeout: PROBE_TIMEOUT_MS,
                headers: {
                    "user-agent": USER_AGENT,
                    referer: id === "kuwo-openapi" ? `${KUWO_HOST}/` : "https://y.qq.com/",
                },
                proxy: false, // 探测目标均为国内域名，强制直连
                // Meting 的取链以 302 给出直链；不跟随重定向，直接取 Location，
                // 既省下音频下载，也能明确区分「有直链」与「空响应」。
                ...(isMeting
                    ? {
                        maxRedirects: 0,
                        validateStatus: (status: number) => status >= 200 && status < 400,
                    }
                    : {}),
            });
            const payload =
                isMeting && res.status >= 300 && res.status < 400
                    ? res.headers?.location
                    : res.data;
            if (isHealthyResponse(id, payload)) {
                return { ok: true };
            }
            const d = payload as { code?: number; message?: string; msg?: string } | null;
            lastError =
                d?.message ||
                d?.msg ||
                (typeof payload === "string" && !payload.trim()
                    ? "取链结果为空"
                    : `响应不可用 (code=${d?.code})`);
        } catch (e) {
            lastError = (e as Error)?.message || "请求异常";
        }
    }
    return { ok: false, error: lastError };
}

/** 执行一次完整探测 */
export async function runHealthProbe(): Promise<void> {
    const now = Date.now();
    await Promise.all(
        (Object.keys(states) as SourceId[]).map(async (id) => {
            const result = await probeSource(id);
            states[id] = recordProbe(states[id], result.ok, now, result.error);
            logger.logInfo("[source-health] 探测完成", {
                source: id,
                healthy: result.ok,
                error: result.error,
            });
        }),
    );
}

/** 启动定时探测（立即探测一次） */
export function startHealthProbe(): void {
    void runHealthProbe();
    if (!timer) {
        timer = setInterval(() => void runHealthProbe(), PROBE_INTERVAL_MS);
    }
}

/** 停止定时探测 */
export function stopHealthProbe(): void {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

/** 当前健康快照 */
export function getSourceHealth() {
    return healthSnapshot(states);
}

/** 按健康度排序的取链源顺序（供插件使用） */
export function getRankedSources(): SourceId[] {
    return rankSources(states);
}
