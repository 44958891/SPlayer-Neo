import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  version: "1.2.0-beta.10",
  saved: {} as unknown,
  write: vi.fn(),
}));
vi.mock("electron", () => ({ app: { getVersion: () => mocks.version, on: vi.fn() } }));
vi.mock("node:fs", () => ({
  default: {
    readFileSync: () => JSON.stringify(mocks.saved),
    existsSync: () => true,
  },
}));
vi.mock("atomically", () => ({ writeFileSync: mocks.write }));
vi.mock("@main/utils/paths", () => ({ configDir: "/mock-config" }));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  mocks.saved = {};
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe.each([
  ["1.2.0-beta.10", "beta"],
  ["1.2.0", "stable"],
] as const)("更新通道迁移（%s）", (version, fallback) => {
  beforeEach(() => {
    mocks.version = version;
  });

  it.each(["alpha", "nightly", "invalid", undefined])(
    "启动时迁移旧通道 %s 并原子持久化",
    async (channel) => {
      mocks.saved = { update: { channel, autoCheck: false } };
      const { store } = await import("./index");
      expect(store.get("update")).toEqual({ channel: fallback, autoCheck: false });
      expect(JSON.parse(mocks.write.mock.lastCall![1]).update).toEqual({
        channel: fallback,
        autoCheck: false,
      });
    },
  );

  it.each(["stable", "beta"])("启动和导入保留显式通道 %s", async (channel) => {
    mocks.saved = { update: { channel } };
    const { store } = await import("./index");
    expect(store.get("update.channel")).toBe(channel);
    store.replaceAll({ update: { channel } });
    expect(store.get("update.channel")).toBe(channel);
  });

  it.each(["alpha", "nightly"])("导入和写入迁移旧通道 %s", async (channel) => {
    const { store } = await import("./index");
    store.replaceAll({ update: { channel, autoCheck: false }, system: { uiZoom: 125 } });
    expect(store.get("update.channel")).toBe(fallback);
    expect(store.get("update.autoCheck")).toBe(false);
    expect(store.get("system.uiZoom")).toBe(125);
    expect(JSON.parse(mocks.write.mock.lastCall![1]).update.channel).toBe(fallback);
    store.set("update.channel", channel);
    expect(store.get("update.channel")).toBe(fallback);
    store.set("update", { channel, autoCheck: true });
    expect(store.get("update.channel")).toBe(fallback);
    vi.runAllTimers();
    expect(JSON.parse(mocks.write.mock.lastCall![1]).update.channel).toBe(fallback);
  });

  it("首次启动、缺失字段导入和重置使用当前版本通道", async () => {
    const { store } = await import("./index");
    expect(store.get("update.channel")).toBe(fallback);
    store.replaceAll({});
    expect(store.get("update.channel")).toBe(fallback);
    store.set("update.channel", fallback === "beta" ? "stable" : "beta");
    store.clear();
    expect(store.get("update.channel")).toBe(fallback);
  });
});
