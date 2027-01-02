/**
 * 外部 API 门禁中间件
 * - externalApi.enabled   总开关：关闭时 /api/* 与 /ws 全部 403
 * - externalApi.wsEnabled 子开关：关闭时 /ws 单独 403，REST 不受影响
 * - originHostGate        来源门禁：阻断浏览器跨站请求与 DNS rebinding
 *
 * 安全边界：服务本身无鉴权，默认仅本机监听；开放局域网是用户显式授权的
 * 无鉴权约束（设置项描述已明示），来源门禁只负责把「互联网侧的浏览器页面」
 * 与「域名解析重绑定」挡在门外，本机与局域网内的直连工具不受影响
 */

import { isIP } from "node:net";
import type { MiddlewareHandler } from "hono";
import { store } from "@main/store";

/** 回环主机名（Host/Origin 均按去端口、去方括号后的形式比较） */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * 提取 Host/Origin 中的主机名：剥离端口，IPv6 去方括号并小写化
 * @param raw - 原始 Host 头或 Origin 的 hostname
 * @returns 规范化后的主机名
 */
const normalizeHost = (raw: string): string => {
  const host = raw.startsWith("[") ? raw.slice(1, raw.indexOf("]")) : raw.split(":")[0];
  return host.toLowerCase();
};

/**
 * 判断主机名是否允许访问：回环始终允许；关闭局域网时仅回环，
 * 开启后放行任意 IP 直连（局域网工具按 IP 访问），域名一律拒绝以防 DNS rebinding
 * @param hostname - 规范化后的主机名
 * @param allowLan - 是否开放局域网
 * @returns 是否允许
 */
const isAllowedHost = (hostname: string, allowLan: boolean): boolean => {
  if (LOOPBACK_HOSTS.has(hostname)) return true;
  if (!allowLan) return false;
  return isIP(hostname) > 0;
};

/** 总开关 */
export const externalControlGate: MiddlewareHandler = async (c, next) => {
  if (!store.get("externalApi.enabled")) {
    return c.json({ error: "external API disabled" }, 403);
  }
  await next();
  return;
};

/**
 * 来源门禁：Host 必须是回环或（开放局域网时）IP 直连，携带的 Origin 同样受限，
 * 非浏览器工具不发送 Origin 不受影响，浏览器跨站请求与重绑定域名直接 403
 */
export const originHostGate: MiddlewareHandler = async (c, next) => {
  const allowLan = store.get("externalApi.allowLan") === true;
  const hostHeader = c.req.header("host");
  if (!hostHeader || !isAllowedHost(normalizeHost(hostHeader), allowLan)) {
    return c.json({ error: "invalid Host" }, 403);
  }
  const origin = c.req.header("origin");
  if (origin) {
    try {
      if (!isAllowedHost(normalizeHost(new URL(origin).hostname), allowLan)) {
        return c.json({ error: "cross-origin request blocked" }, 403);
      }
    } catch {
      return c.json({ error: "invalid Origin" }, 403);
    }
  }
  await next();
  return;
};

/** WS 子开关 */
export const wsGate: MiddlewareHandler = async (c, next) => {
  if (!store.get("externalApi.wsEnabled")) {
    return c.json({ error: "WebSocket disabled" }, 403);
  }
  await next();
  return;
};
