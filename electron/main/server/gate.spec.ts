// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const mocks = vi.hoisted(() => ({
  enabled: true,
  wsEnabled: true,
  allowLan: false,
}));

vi.mock("@main/store", () => ({
  store: {
    get: (key: string) => {
      if (key === "externalApi.enabled") return mocks.enabled;
      if (key === "externalApi.wsEnabled") return mocks.wsEnabled;
      if (key === "externalApi.allowLan") return mocks.allowLan;
      return undefined;
    },
  },
}));

import { externalControlGate, originHostGate, wsGate } from "./gate";

/** 与 server/index.ts 相同的门禁链路，附加探测路由 */
const buildApp = (): Hono => {
  const app = new Hono();
  app.use("/api/*", externalControlGate, originHostGate);
  app.get("/api/status", (c) => c.json({ ok: true }));
  app.get("/ws", externalControlGate, originHostGate, wsGate, (c) => c.text("ws"));
  return app;
};

/**
 * 以显式 Host/Origin 头发起请求
 * @param path - 请求路径
 * @param headers - 附加请求头
 * @returns 响应
 */
const request = (path: string, headers: Record<string, string> = {}) =>
  buildApp().request(path, { headers });

describe("外部 API 门禁", () => {
  beforeEach(() => {
    mocks.enabled = true;
    mocks.wsEnabled = true;
    mocks.allowLan = false;
  });

  it("总开关关闭时 REST 与 WS 一律 403", async () => {
    mocks.enabled = false;
    expect((await request("/api/status", { host: "127.0.0.1:14558" })).status).toBe(403);
    expect((await request("/ws", { host: "127.0.0.1:14558" })).status).toBe(403);
  });

  it("WS 子开关只影响 /ws，REST 不受限", async () => {
    mocks.wsEnabled = false;
    expect((await request("/ws", { host: "127.0.0.1:14558" })).status).toBe(403);
    expect((await request("/api/status", { host: "127.0.0.1:14558" })).status).toBe(200);
  });

  it("本机回环直连（无 Origin）放行", async () => {
    expect((await request("/api/status", { host: "127.0.0.1:14558" })).status).toBe(200);
    expect((await request("/api/status", { host: "localhost:14558" })).status).toBe(200);
    expect((await request("/api/status", { host: "[::1]:14558" })).status).toBe(200);
  });

  it("浏览器跨站请求（非本机 Origin）被 403", async () => {
    const res = await request("/api/status", {
      host: "127.0.0.1:14558",
      origin: "https://evil.example",
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("cross-origin request blocked");
  });

  it("DNS rebinding 域名 Host 被拒绝", async () => {
    const res = await request("/api/status", { host: "attacker.example:14558" });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("invalid Host");
  });

  it("Origin 为 null 与不可解析值按跨站处理", async () => {
    expect((await request("/api/status", { host: "127.0.0.1:14558", origin: "null" })).status).toBe(
      403,
    );
    expect((await request("/api/status", { host: "127.0.0.1:14558", origin: "::::" })).status).toBe(
      403,
    );
  });

  it("本机页面来源（回环 Origin）放行", async () => {
    const res = await request("/api/status", {
      host: "127.0.0.1:14558",
      origin: "http://localhost:5173",
    });
    expect(res.status).toBe(200);
  });

  describe("开放局域网", () => {
    beforeEach(() => {
      mocks.allowLan = true;
    });

    it("局域网 IP 直连放行，携带局域网 IP Origin 也放行", async () => {
      expect((await request("/api/status", { host: "192.168.1.20:14558" })).status).toBe(200);
      expect(
        (await request("/api/status", { host: "192.168.1.20:14558", origin: "http://10.0.0.8:80" }))
          .status,
      ).toBe(200);
    });

    it("互联网站点的跨站请求仍被 403", async () => {
      expect(
        (
          await request("/api/status", {
            host: "192.168.1.20:14558",
            origin: "https://evil.example",
          })
        ).status,
      ).toBe(403);
    });

    it("域名 Host 仍被拒绝，IP 直连不受影响", async () => {
      expect((await request("/api/status", { host: "nas.local:14558" })).status).toBe(403);
      expect((await request("/api/status", { host: "10.0.0.8:14558" })).status).toBe(200);
    });
  });
});
