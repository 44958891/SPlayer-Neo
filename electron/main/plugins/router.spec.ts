// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "./registry";
import { PluginErrorCodes } from "@shared/defaults/plugin-api";
const state = vi.hoisted(() => ({
  ready: true,
  sendCall: vi.fn(),
  sendCancel: vi.fn(),
  record: vi.fn(),
  rt: null as PluginRuntime | null,
}));
vi.mock("./registry", () => ({ pluginRegistry: { getRuntime: () => state.rt } }));
vi.mock("./host-process", () => ({
  pluginHost: {
    isReady: () => state.ready,
    sendCall: state.sendCall,
    sendCancel: state.sendCancel,
  },
}));
vi.mock("@main/database/pluginUsage", () => ({
  pluginUsageDay: () => "2026-01-01",
  recordPluginUsage: state.record,
}));
vi.mock("@main/utils/logger", () => ({ pluginLog: { warn: vi.fn() } }));
import { resolveUrl, invokeMenu } from "./router";
import { pluginLog } from "@main/utils/logger";

const args = { pluginId: "p", musicInfo: {}, timeoutMs: 1000 } as Parameters<typeof resolveUrl>[0];

/** 获取唯一在途请求，用于模拟 host 结果
 * @returns 在途请求与标识
 */
const pending = () => [...state.rt!.pending.entries()][0];

beforeEach(() => {
  vi.useFakeTimers();
  state.ready = true;
  state.sendCall.mockReset().mockReturnValue(true);
  state.sendCancel.mockReset();
  state.record.mockReset().mockReturnValue(true);
  state.rt = {
    manifest: { id: "p" },
    status: { state: "ready" },
    pending: new Map(),
  } as PluginRuntime;
});
afterEach(() => vi.useRealTimers());

describe("插件取链调用单次结算", () => {
  it.each(["https://audio.invalid/file", "", "   ", undefined])(
    "成功响应按非空URL分类 %s",
    async (url) => {
      const promise = resolveUrl(args);
      expect(state.record).toHaveBeenCalledExactlyOnceWith("p", "2026-01-01", "calls");
      const [, request] = pending();
      request.resolve({ url });
      request.resolve({ url: "late" });
      request.reject(new Error("late"));
      expect(await promise).toEqual({ url });
      expect(state.record.mock.calls).toEqual([
        ["p", "2026-01-01", "calls"],
        ["p", "2026-01-01", url?.trim() ? "success" : "failure"],
      ]);
      expect(state.rt!.pending.size).toBe(0);
    },
  );

  it.each([PluginErrorCodes.WORKER_CRASHED, PluginErrorCodes.UNKNOWN])(
    "hostlost/异常只计一次失败 %s",
    async (code) => {
      const promise = resolveUrl(args);
      const [, request] = pending();
      request.reject(Object.assign(new Error("lost"), { code }));
      request.resolve({ url: "late" });
      await expect(promise).rejects.toMatchObject({ code });
      expect(state.record.mock.calls.map((call) => call[2])).toEqual(["calls", "failure"]);
    },
  );

  it("超时后迟到回包不重计，仍返回原有超时错误", async () => {
    const promise = resolveUrl(args);
    const rejection = expect(promise).rejects.toMatchObject({
      code: PluginErrorCodes.REQUEST_TIMEOUT,
    });
    const [id, request] = pending();
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;
    request.resolve({ url: "late" });
    await Promise.resolve();
    expect(state.sendCancel).toHaveBeenCalledWith("p", id);
    expect(state.record.mock.calls.map((call) => call[2])).toEqual(["calls", "failure"]);
    expect(state.rt!.pending.size).toBe(0);
  });

  it("前置未就绪、投递失败与抛错均不计调用", async () => {
    state.ready = false;
    await expect(resolveUrl(args)).rejects.toMatchObject({ code: PluginErrorCodes.NOT_READY });
    expect(state.sendCall).not.toHaveBeenCalled();
    state.ready = true;
    state.sendCall.mockReturnValueOnce(false);
    await expect(resolveUrl(args)).rejects.toMatchObject({ code: PluginErrorCodes.NOT_READY });
    state.sendCall.mockImplementationOnce(() => {
      throw new Error("post failed");
    });
    await expect(resolveUrl(args)).rejects.toThrow("post failed");
    expect(state.record).not.toHaveBeenCalled();
    expect(state.rt!.pending.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("统计写入失败不影响取链或留下孤立结果计数", async () => {
    state.record.mockReturnValue(false);
    const promise = resolveUrl(args);
    pending()[1].resolve({ url: "audio" });
    await expect(promise).resolves.toEqual({ url: "audio" });
    expect(state.record).toHaveBeenCalledOnce();
  });

  it.each(["success", "empty", "error"])("终态写入失败保留原结果并提示未知 %s", async (kind) => {
    state.record.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const promise = resolveUrl(args);
    const [, request] = pending();
    const error = new Error("original failure");
    if (kind === "error") {
      request.reject(error);
      await expect(promise).rejects.toBe(error);
    } else {
      const value = { url: kind === "success" ? "audio" : "" };
      request.resolve(value);
      await expect(promise).resolves.toEqual(value);
    }
    request.resolve({ url: "late" });
    request.reject(new Error("late"));
    await Promise.resolve();
    const outcome = kind === "success" ? "success" : "failure";
    expect(state.record.mock.calls).toEqual([
      ["p", "2026-01-01", "calls"],
      ["p", "2026-01-01", outcome],
    ]);
    expect(pluginLog.warn).toHaveBeenCalledWith(
      "[plugin-usage] outcome not persisted; count remains unknown",
      "p",
      "2026-01-01",
      outcome,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("多个并发请求各计一次，非musicUrl动作不计数", async () => {
    const promises = Array.from({ length: 8 }, () => resolveUrl(args));
    [...state.rt!.pending.values()].forEach((request) => request.resolve({ url: "audio" }));
    await Promise.all(promises);
    expect(state.record.mock.calls.filter((call) => call[2] === "calls")).toHaveLength(8);
    expect(state.record.mock.calls.filter((call) => call[2] === "success")).toHaveLength(8);
    state.record.mockClear();
    const menu = invokeMenu({
      pluginId: "p",
      menuId: "m",
      track: {} as Parameters<typeof invokeMenu>[0]["track"],
    });
    pending()[1].resolve({});
    await menu;
    expect(state.record).not.toHaveBeenCalled();
  });
});
