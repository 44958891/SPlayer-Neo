// @vitest-environment node
import net from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enabled: true,
  port: 0,
}));

vi.mock("@main/store", () => ({
  store: {
    get: (key: string) => {
      if (key === "mcp.enabled") return mocks.enabled;
      if (key === "mcp.port") return mocks.port;
      return "test-key";
    },
    set: vi.fn(),
  },
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/utils/logger", () => ({
  serverLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// 复用真实端点传输层，仅把注册完整工具的重型 McpServer 换成空实现
vi.mock("./server", async () => {
  const { createMcpEndpoint } = await import("./endpoint");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  return {
    createMcpEndpoint: () =>
      createMcpEndpoint(() => new McpServer({ name: "splayer-test", version: "0.0.0" })),
  };
});

/** 探测一个当前空闲端口，供本次运行使用 */
const findFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** 竞速超时，超时分支同样清理定时器避免悬挂句柄 */
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> => {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), ms);
    }),
  ]).then((result) => {
    clearTimeout(timer);
    return result;
  });
};

/** 发送 keep-alive 请求并等待完整 HTTP 响应返回（按响应头长度收齐），之后保持连接打开 */
const sendKeepAliveRequest = (socket: net.Socket): Promise<void> =>
  new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString("latin1");
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const match = /content-length: (\d+)/i.exec(buffer);
      const bodyLength = match ? Number(match[1]) : 0;
      if (Buffer.byteLength(buffer, "latin1") >= headerEnd + 4 + bodyLength) {
        socket.off("data", onData);
        resolve();
      }
    };
    socket.once("error", reject);
    socket.on("data", onData);
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\ncontent-type: application/json\r\naccept: application/json\r\nx-mcp-key: test-key\r\ncontent-length: 2\r\n\r\n{}`,
      (error) => {
        if (error) reject(error);
      },
    );
  });

/** 读 SSE 流直到结束或出错，验证流确实被终止而不是仍挂着 */
const drainSse = async (reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> => {
  try {
    for (;;) {
      const { done } = await reader.read();
      if (done) return "ended";
    }
  } catch {
    return "errored";
  }
};

describe("MCP 服务真实 HTTP 关闭", () => {
  beforeEach(() => {
    vi.resetModules();
    mocks.enabled = true;
    mocks.port = 0;
  });

  it("存在挂起 SSE 流与空闲 keep-alive 连接时，停止快速完成并断开两者", async () => {
    mocks.port = await findFreePort();
    const service = await import("./http");
    expect((await service.startMcpServer()).listening).toBe(true);

    // 初始化 MCP 会话
    const initResponse = await fetch(`http://127.0.0.1:${mocks.port}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-mcp-key": "test-key",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "vitest", version: "0.0.0" },
        },
      }),
    });
    expect(initResponse.status).toBe(200);
    const sessionId = initResponse.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();

    // 打开挂起的独立 SSE 流
    const sseResponse = await fetch(`http://127.0.0.1:${mocks.port}/mcp`, {
      headers: {
        accept: "text/event-stream",
        "x-mcp-key": "test-key",
        "mcp-session-id": sessionId!,
      },
    });
    expect(sseResponse.status).toBe(200);
    const reader = sseResponse.body!.getReader();

    // 空闲 keep-alive 连接：完整收到响应后 socket 保持打开
    const idle = net.connect(mocks.port, "127.0.0.1");
    const idleClosed = new Promise<void>((resolve) => idle.once("close", resolve));
    try {
      await sendKeepAliveRequest(idle);

      // server.keepAliveTimeout 默认 5s，未主动断开时停止会拖满超时
      const start = Date.now();
      await service.stopMcpServer();
      const elapsed = Date.now() - start;
      expect(elapsed).toBeLessThan(2500);
      expect(service.getMcpStatus().listening).toBe(false);

      // SSE 流终止（读到结束或流错误，而不是一直挂着）
      expect(await withTimeout(drainSse(reader), 2000)).not.toBe("timeout");

      // 空闲 keep-alive 连接被服务端断开
      expect(await withTimeout(idleClosed, 2000)).not.toBe("timeout");
    } finally {
      await reader.cancel().catch(() => {});
      idle.destroy();
      await service.stopMcpServer();
    }
  });

  it("端口占用时返回错误状态且不残留监听", async () => {
    mocks.port = await findFreePort();
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(mocks.port, "127.0.0.1", resolve));
    try {
      const service = await import("./http");
      const status = await service.startMcpServer();
      expect(status.listening).toBe(false);
      expect(status.error?.code).toBe("EADDRINUSE");
      expect(service.getMcpStatus().listening).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
