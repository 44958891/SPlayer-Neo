import { createPinia, setActivePinia } from "pinia";
import { nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginInfo, PluginUsageSnapshot } from "@shared/types/plugin";
import { usePluginsStore } from "./plugins";

const snapshot = vi.fn();
let changed: () => void;
let status: (info: PluginInfo) => void;
const off = vi.fn();
let store: ReturnType<typeof usePluginsStore>;

/** 构造聚合统计响应
 * @param count - 调用次数
 * @param day - 本地调用日
 * @returns 批量快照
 */
const usage = (count: number, day = "2026-01-01"): PluginUsageSnapshot => ({
  day,
  entries: {
    p: {
      today: { calls: count, success: count, failure: 0 },
      total: { calls: count, success: count, failure: 0 },
    },
  },
});
/** 等待统计请求和 Vue 观察器完成 */
const flush = async (): Promise<void> => {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 1, 23, 59, 59));
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  setActivePinia(createPinia());
  snapshot.mockReset().mockResolvedValue(usage(0));
  off.mockReset();
  Object.assign(window, {
    api: {
      plugins: {
        usageSnapshot: snapshot,
        onUsageChanged: (callback: () => void) => {
          changed = callback;
          return off;
        },
        list: vi.fn().mockResolvedValue([{ manifest: { id: "p" }, status: { state: "ready" } }]),
        onStatus: (callback: (info: PluginInfo) => void) => {
          status = callback;
          return () => {};
        },
        uninstall: vi.fn().mockResolvedValue({ ok: true }),
      },
    },
  });
  store = usePluginsStore();
  store.list = [{ manifest: { id: "p" } }] as PluginInfo[];
});
afterEach(() => {
  store.dispose();
  store.$dispose();
  vi.useRealTimers();
});

describe("插件统计可见性与快照时序", () => {
  it("隐藏不轮询，显示一次批量读取，午夜刷新，离开清理", async () => {
    await flush();
    expect(snapshot).not.toHaveBeenCalled();
    store.setUsageActive(true);
    await flush();
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(["p"]);
    expect(vi.getTimerCount()).toBe(1);
    snapshot.mockResolvedValue(usage(0, "2026-01-02"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(store.usage?.day).toBe("2026-01-02");
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    changed();
    await vi.advanceTimersByTimeAsync(120000);
    expect(snapshot).toHaveBeenCalledTimes(2);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(snapshot).toHaveBeenCalledTimes(3);
    store.setUsageActive(false);
    expect(off).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    changed();
    expect(snapshot).toHaveBeenCalledTimes(3);
  });

  it("旧请求晚回包、页面离开或跨日结果不覆盖", async () => {
    await flush();
    let oldResolve!: (value: PluginUsageSnapshot) => void;
    snapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          oldResolve = resolve;
        }),
    );
    store.setUsageActive(true);
    snapshot.mockResolvedValue(usage(9));
    changed();
    await flush();
    oldResolve(usage(1));
    await flush();
    expect(store.usage?.entries.p.total.calls).toBe(9);
    snapshot.mockResolvedValue(usage(4, "2025-12-31"));
    await store.refreshUsage();
    expect(store.usage?.entries.p.total.calls).toBe(9);
    snapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          oldResolve = resolve;
        }),
    );
    changed();
    store.setUsageActive(false);
    oldResolve(usage(2));
    await flush();
    expect(store.usage?.entries.p.total.calls).toBe(9);
  });

  it("状态刷新保留独立统计，插件列表改变旧请求失效", async () => {
    await store.load();
    await flush();
    snapshot.mockResolvedValue(usage(7));
    store.setUsageActive(true);
    await flush();
    status({ manifest: { id: "p" }, status: { state: "loading" } } as PluginInfo);
    await flush();
    expect(store.usage?.entries.p.total.calls).toBe(7);
    let resolve!: (value: PluginUsageSnapshot) => void;
    snapshot.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    changed();
    await store.uninstall("p");
    await flush();
    resolve(usage(99));
    await flush();
    expect(store.usage?.entries.p.total.calls).toBe(7);
  });

  it("跨午夜读取失败不把昨天计数显示为今天", async () => {
    snapshot.mockResolvedValue(usage(5));
    store.setUsageActive(true);
    await flush();
    expect(store.usage?.entries.p.today.calls).toBe(5);
    snapshot.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.usage).toBeNull();
  });

  it("读取失败不覆盖上一份成功数据且不抛错", async () => {
    snapshot.mockResolvedValue(usage(3));
    store.setUsageActive(true);
    await flush();
    snapshot.mockRejectedValue(new Error("ipc failed"));
    await expect(store.refreshUsage()).resolves.toBeUndefined();
    expect(store.usage?.entries.p.total.calls).toBe(3);
  });
});
