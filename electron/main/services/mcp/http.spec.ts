import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: false,
  createEndpoint: vi.fn(),
  closeEndpoint: vi.fn(),
  serve: vi.fn(),
  closeServer: vi.fn(),
  closeAllConnections: vi.fn(),
  serverLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@main/store", () => ({
  store: {
    get: (key: string) => {
      if (key === "mcp.enabled") return mocks.enabled;
      if (key === "mcp.port") return 8123;
      return "test-key";
    },
    set: vi.fn(),
  },
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/utils/logger", () => ({ serverLog: mocks.serverLog }));
vi.mock("@hono/node-server", () => ({ serve: mocks.serve }));
vi.mock("./server", () => ({ createMcpEndpoint: mocks.createEndpoint }));

describe("MCP 服务启停", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.enabled = false;
    mocks.closeEndpoint.mockResolvedValue(undefined);
    mocks.createEndpoint.mockReturnValue({ close: mocks.closeEndpoint, handle: vi.fn() });
    mocks.closeServer.mockImplementation((callback: (error?: Error | null) => void) =>
      callback(null),
    );
    mocks.serve.mockImplementation(() => {
      const server = Object.assign(new EventEmitter(), {
        close: mocks.closeServer,
        closeAllConnections: mocks.closeAllConnections,
      });
      queueMicrotask(() => server.emit("listening"));
      return server;
    });
  });

  it("功能关闭时启动直接返回未监听状态，不创建端点", async () => {
    const service = await import("./http");
    expect((await service.startMcpServer()).listening).toBe(false);
    expect(mocks.createEndpoint).not.toHaveBeenCalled();
    expect(mocks.serve).not.toHaveBeenCalled();
  });

  it("停止时先关闭端点，端点关闭后才关闭服务并立即断开 keep-alive 连接", async () => {
    const service = await import("./http");
    mocks.enabled = true;
    await service.startMcpServer();
    let releaseEndpoint!: () => void;
    mocks.closeEndpoint.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEndpoint = resolve;
        }),
    );
    const stopped = service.stopMcpServer();
    expect(mocks.closeEndpoint).toHaveBeenCalledOnce();
    expect(mocks.closeServer).not.toHaveBeenCalled();
    releaseEndpoint();
    await stopped;
    expect(mocks.closeServer).toHaveBeenCalledOnce();
    expect(mocks.closeAllConnections).toHaveBeenCalledOnce();
    expect(service.getMcpStatus().listening).toBe(false);
  });

  it("server.close 等待回调期间已断开全部 keep-alive 连接，回调到达后停止完成", async () => {
    const service = await import("./http");
    mocks.enabled = true;
    await service.startMcpServer();
    let closeCallback!: (error?: Error | null) => void;
    mocks.closeServer.mockImplementationOnce((callback: (error?: Error | null) => void) => {
      closeCallback = callback;
    });
    const stopped = service.stopMcpServer();
    await vi.waitFor(() => expect(mocks.closeServer).toHaveBeenCalledOnce());
    // 回调尚未到达，停止仍在等待；keep-alive 连接已在 server.close 发起后立即断开
    expect(mocks.closeAllConnections).toHaveBeenCalledOnce();
    expect(service.getMcpStatus().listening).toBe(false);
    closeCallback(null);
    await stopped;
    expect(mocks.serverLog.info).toHaveBeenCalledWith("MCP 服务已关闭");
    expect(service.getMcpStatus().listening).toBe(false);
  });

  it("server.close 回调报错时仍完成停止", async () => {
    const service = await import("./http");
    mocks.enabled = true;
    await service.startMcpServer();
    mocks.closeServer.mockImplementationOnce((callback: (error?: Error | null) => void) =>
      callback(new Error("close failed")),
    );
    await service.stopMcpServer();
    expect(mocks.serverLog.warn).toHaveBeenCalledWith("MCP 服务关闭异常:", expect.any(Error));
    expect(service.getMcpStatus().listening).toBe(false);
  });

  it("服务未运行时停止是空操作", async () => {
    const service = await import("./http");
    await service.stopMcpServer();
    expect(mocks.closeServer).not.toHaveBeenCalled();
    expect(mocks.closeEndpoint).not.toHaveBeenCalled();
  });

  it("重复停止只关闭一次", async () => {
    const service = await import("./http");
    mocks.enabled = true;
    await service.startMcpServer();
    await service.stopMcpServer();
    await service.stopMcpServer();
    expect(mocks.closeServer).toHaveBeenCalledOnce();
    expect(mocks.closeEndpoint).toHaveBeenCalledOnce();
  });

  it("停止后可重新启动服务", async () => {
    const service = await import("./http");
    mocks.enabled = true;
    expect((await service.startMcpServer()).listening).toBe(true);
    await service.stopMcpServer();
    expect((await service.startMcpServer()).listening).toBe(true);
    expect(mocks.serve).toHaveBeenCalledTimes(2);
    expect(mocks.createEndpoint).toHaveBeenCalledTimes(2);
    await service.stopMcpServer();
  });

  it("监听失败时关闭端点并返回错误状态", async () => {
    const service = await import("./http");
    mocks.enabled = true;
    const starting = service.startMcpServer();
    const server = mocks.serve.mock.results[0]?.value as EventEmitter;
    server.emit("error", Object.assign(new Error("listen EACCES"), { code: "EACCES" }));
    const status = await starting;
    expect(status.listening).toBe(false);
    expect(status.error?.code).toBe("EACCES");
    expect(mocks.closeEndpoint).toHaveBeenCalledOnce();
    expect(service.getMcpStatus().listening).toBe(false);
  });
});
