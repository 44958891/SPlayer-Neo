// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { readFileMock, writeFileMock, mkdirMock } = vi.hoisted(() => ({
  readFileMock: vi.fn(),
  writeFileMock: vi.fn(),
  mkdirMock: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  default: { readFile: readFileMock, writeFile: writeFileMock, mkdir: mkdirMock },
  readFile: readFileMock,
  writeFile: writeFileMock,
  mkdir: mkdirMock,
}));
vi.mock("node:os", () => ({
  default: { homedir: () => "/home/tester" },
  homedir: () => "/home/tester",
}));
vi.mock("electron", () => ({ app: { getPath: () => "/fake-appdata" } }));
vi.mock("@main/utils/config", () => ({ isLinux: false, isMac: false, isWin: true }));
vi.mock("@main/utils/logger", () => ({
  nativeLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { injectMcpAgentConfig } from "./injector";

/** 主进程权威连接参数 */
const params = { port: 14559, accessKey: "deadbeef" };

/** 最近一次写入的配置文本 */
const lastWrite = (): string => writeFileMock.mock.calls.at(-1)?.[1] as string;

beforeEach(() => {
  readFileMock.mockReset();
  writeFileMock.mockReset().mockResolvedValue(undefined);
  mkdirMock.mockReset().mockResolvedValue(undefined);
  readFileMock.mockRejectedValue(Object.assign(new Error("missing"), { code: "ENOENT" }));
});

describe("MCP 配置注入", () => {
  it("TOML agent 写入主进程权威端口与密钥", async () => {
    await expect(injectMcpAgentConfig("codex", params)).resolves.toBe(true);
    const content = lastWrite();
    expect(content).toContain("[mcp_servers.splayer-next]");
    expect(content).toContain('url = "http://127.0.0.1:14559/mcp"');
    expect(content).toContain('"deadbeef"');
    expect(mkdirMock).toHaveBeenCalledOnce();
    expect(writeFileMock).toHaveBeenCalledOnce();
  });

  it("TOML 已配置时直接返回，不重复写盘", async () => {
    readFileMock.mockResolvedValue("[mcp_servers.splayer-next]\n");
    await expect(injectMcpAgentConfig("codex", params)).resolves.toBe(true);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("JSON agent 合并写入，保留其他 server 配置", async () => {
    readFileMock.mockResolvedValue(
      JSON.stringify({ mcpServers: { other: { type: "http", url: "http://x" } } }),
    );
    await expect(injectMcpAgentConfig("claudecode", params)).resolves.toBe(true);
    const written = JSON.parse(lastWrite());
    expect(written.mcpServers.other).toEqual({ type: "http", url: "http://x" });
    expect(written.mcpServers["splayer-next"]).toEqual({
      type: "http",
      url: "http://127.0.0.1:14559/mcp",
      headers: { "X-MCP-Key": "deadbeef" },
    });
  });

  it("antigravity 格式写入 serverUrl 形态", async () => {
    await expect(injectMcpAgentConfig("antigravity", params)).resolves.toBe(true);
    const written = JSON.parse(lastWrite());
    expect(written.mcpServers["splayer-next"]).toEqual({
      serverUrl: "http://127.0.0.1:14559/mcp",
      headers: { "X-MCP-Key": "deadbeef" },
    });
  });

  it("端口不是 1–65535 的整数时拒绝写盘", async () => {
    for (const port of [0, -1, 70000, 1.5, Number.NaN, "14559"] as unknown as number[]) {
      await expect(injectMcpAgentConfig("codex", { ...params, port })).rejects.toThrow(
        /Invalid MCP port/,
      );
    }
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("空密钥拒绝写盘", async () => {
    await expect(injectMcpAgentConfig("codex", { ...params, accessKey: "" })).rejects.toThrow(
      /Invalid MCP access key/,
    );
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("未知 Agent 与不可注入 Agent 直接拒绝", async () => {
    await expect(injectMcpAgentConfig("unknown-agent", params)).rejects.toThrow(
      "Unsupported agent: unknown-agent",
    );
    await expect(injectMcpAgentConfig("claudedesktop", params)).rejects.toThrow(/not supported/);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("配置文件损坏时抛解析错误，不覆盖原文件", async () => {
    readFileMock.mockResolvedValue("{ not-json");
    await expect(injectMcpAgentConfig("claudecode", params)).rejects.toThrow(
      /Failed to parse agent config/,
    );
    expect(writeFileMock).not.toHaveBeenCalled();
  });
});
