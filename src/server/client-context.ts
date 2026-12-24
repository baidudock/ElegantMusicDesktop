import { AsyncLocalStorage } from "node:async_hooks";
import type http from "node:http";
import { pickClientIpHeaders } from "./client-context.pure.ts";

/**
 * 请求级客户端 IP 上下文。
 *
 * /api/plugin/call 在处理期间把访问者的 IP 头放进 ALS，
 * 插件执行链（含服务端代理兜底的 fetch）可同步读取，
 * 不会在并发请求之间串味。
 */
const storage = new AsyncLocalStorage<Record<string, string>>();

/** 在给定客户端上下文中执行 fn，并在整个异步链中保持可见 */
export function withClientContext<R>(
    headers: http.IncomingHttpHeaders,
    fn: () => R,
): R {
    return storage.run(pickClientIpHeaders(headers), fn);
}

/** 读取当前请求链捕获的客户端 IP 头（无上下文时返回空对象） */
export function getClientContext(): Record<string, string> {
    return storage.getStore() ?? {};
}
