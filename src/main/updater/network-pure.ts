/**
 * 更新通道代理地址解析（纯逻辑，零依赖）。
 *
 * 单独拆出来是为了能脱离 electron 跑单测 —— network.ts 依赖
 * electron-log 与代理发现模块，在 node 测试环境下拉不起来。
 */

/** axios 的 proxy 配置（axios 1.x 用 AxiosProxyConfig 描述） */
export interface IProxyEndpoint {
    host: string;
    port: number;
    protocol: string;
    auth?: { username: string; password: string };
}

/**
 * 把 `host:port` 或 `user:pass@host:port` 拆成 axios 的 proxy 配置。
 *
 * 代理地址来自 `discoverLocalProxy`，格式由 `normalizeProxyAddress` 保证
 * （PAC 的 PROXY 指令只认 host:port，认证信息以 user:pass@ 前缀携带）。
 */
export function parseProxyEndpoint(proxyUrl: string): IProxyEndpoint | null {
    if (!proxyUrl) return null;

    const at = proxyUrl.lastIndexOf("@");
    const authPart = at >= 0 ? proxyUrl.slice(0, at) : "";
    const hostPort = at >= 0 ? proxyUrl.slice(at + 1) : proxyUrl;

    const separator = hostPort.lastIndexOf(":");
    const host = separator > 0 ? hostPort.slice(0, separator) : hostPort;
    const portRaw = separator > 0 ? hostPort.slice(separator + 1) : "";
    if (!host) return null;

    const endpoint: IProxyEndpoint = {
        host,
        port: Number(portRaw) || 80,
        protocol: "http",
    };

    if (authPart) {
        const colon = authPart.indexOf(":");
        endpoint.auth = {
            username: colon >= 0 ? authPart.slice(0, colon) : authPart,
            password: colon >= 0 ? authPart.slice(colon + 1) : "",
        };
    }

    return endpoint;
}
