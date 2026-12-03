// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  changed: null as (() => void) | null,
  snapshot: vi.fn(),
  broadcast: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      state.handlers.set(channel, handler),
  },
  dialog: {},
}));
vi.mock("@main/plugins/registry", () => ({ pluginRegistry: { on: vi.fn() } }));
vi.mock("@main/plugins/router", () => ({ resolveUrl: vi.fn(), invokeMenu: vi.fn() }));
vi.mock("@main/plugins/probe", () => ({ probeAudioUrl: vi.fn() }));
vi.mock("@main/plugins/sourceCheck", () => ({ checkSourcePoint: vi.fn() }));
vi.mock("@main/plugins/health", () => ({
  healthSnapshot: vi.fn(),
  healthLookup: vi.fn(),
  healthReport: vi.fn(),
  healthClear: vi.fn(),
}));
vi.mock("@main/plugins/metadata", () => ({ matchLyric: vi.fn(), matchCover: vi.fn() }));
vi.mock("@main/plugins/search", () => ({ searchPluginTracks: vi.fn() }));
vi.mock("@main/plugins/net", () => ({ fetchScript: vi.fn(), fetchMarket: vi.fn() }));
vi.mock("@main/utils/logger", () => ({ coreLog: { warn: vi.fn() } }));
vi.mock("@main/utils/broadcast", () => ({ broadcast: state.broadcast }));
vi.mock("@main/database/pluginUsage", () => ({
  pluginUsageSnapshot: state.snapshot,
  onPluginUsageChanged: (callback: () => void) => {
    state.changed = callback;
  },
}));
import { registerPluginIpc } from "./plugin";

beforeEach(() => {
  state.handlers.clear();
  state.snapshot.mockReset();
  state.broadcast.mockReset();
  registerPluginIpc();
});

describe("插件独立统计IPC", () => {
  it("批量快照不依附plugin:list，未知或畸形参数不查询", () => {
    const handler = state.handlers.get("plugin:usageSnapshot")!;
    for (const value of [undefined, "p", {}, ["p", 1]]) expect(handler({}, value)).toBeNull();
    expect(state.snapshot).not.toHaveBeenCalled();
    const snapshot = { day: "2026-01-01", entries: {} };
    state.snapshot.mockReturnValue(snapshot);
    expect(handler({}, ["p", "q"])).toBe(snapshot);
    expect(state.snapshot).toHaveBeenCalledExactlyOnceWith(["p", "q"]);
  });
  it("仅转发合并失效通知到可见窗口，不推送逐请求内容", () => {
    state.changed!();
    expect(state.broadcast).toHaveBeenCalledExactlyOnceWith("plugin:usageChanged", undefined, true);
  });
  it("数据库读取失败保留null结果", () => {
    state.snapshot.mockReturnValue(null);
    expect(state.handlers.get("plugin:usageSnapshot")!({}, ["p"])).toBeNull();
  });
});
