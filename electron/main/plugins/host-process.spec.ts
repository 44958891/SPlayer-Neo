// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginHostCallbacks } from "./host-process";
const state = vi.hoisted(() => ({
  child: null as
    | (EventEmitter & { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn> })
    | null,
}));
vi.mock("electron", () => ({
  app: { getAppPath: () => "test-app" },
  utilityProcess: { fork: () => state.child },
}));
vi.mock("@main/utils/logger", () => ({
  coreLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
import { pluginHost } from "./host-process";

afterEach(() => {
  pluginHost.shutdown();
  vi.useRealTimers();
});

describe("host投递状态", () => {
  it("未就绪不投递，实际post成功返回true，发送异常返回false", async () => {
    vi.useFakeTimers();
    state.child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
    expect(pluginHost.sendCall("p", "r0", "musicUrl", {})).toBe(false);
    const callbacks = {
      onReady: vi.fn(),
      onResult: vi.fn(),
      onHostLost: vi.fn(),
    } as unknown as PluginHostCallbacks;
    const started = pluginHost.ensureStarted();
    state.child.emit("message", { kind: "hostReady" });
    await started;
    const loaded = pluginHost.loadPlugin(
      { pluginId: "p" } as Parameters<typeof pluginHost.loadPlugin>[0],
      callbacks,
    );
    await Promise.resolve();
    state.child.emit("message", { kind: "ready", pluginId: "p", sources: {} });
    await loaded;
    expect(pluginHost.sendCall("p", "r1", "musicUrl", {})).toBe(true);
    expect(state.child.postMessage).toHaveBeenLastCalledWith({
      kind: "call",
      pluginId: "p",
      requestId: "r1",
      action: "musicUrl",
      params: {},
    });
    state.child.postMessage.mockImplementationOnce(() => {
      throw new Error("channel closed");
    });
    expect(pluginHost.sendCall("p", "r2", "musicUrl", {})).toBe(false);
    pluginHost.unloadPlugin("p");
    expect(pluginHost.sendCall("p", "r3", "musicUrl", {})).toBe(false);
    expect(callbacks.onResult).not.toHaveBeenCalled();
  });
});
