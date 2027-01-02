// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  sendHostResult: vi.fn(),
  storageGet: vi.fn(),
  storageSet: vi.fn(),
  storageRemove: vi.fn(),
  storageKeys: vi.fn(() => [] as string[]),
}));

vi.mock("./host-process", () => ({
  pluginHost: { sendHostResult: state.sendHostResult },
}));
vi.mock("./net", () => ({ hostRequest: vi.fn() }));
vi.mock("./storage", () => ({
  pluginStorageGet: state.storageGet,
  pluginStorageSet: state.storageSet,
  pluginStorageRemove: state.storageRemove,
  pluginStorageKeys: state.storageKeys,
}));
vi.mock("@main/utils/logger", () => ({
  coreLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/services/playerControl", () => ({
  playerControl: {
    play: vi.fn(),
    pause: vi.fn(),
    next: vi.fn(),
    prev: vi.fn(),
    seek: vi.fn(),
    setVolume: vi.fn(),
    getPosition: vi.fn(() => 0),
  },
}));

import { dispatchHostCall } from "./host";

describe("host 存储调用等待落盘语义", () => {
  it("storage.set 等待落盘完成后才回包", async () => {
    let resolveSet!: () => void;
    state.storageSet.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveSet = resolve;
        }),
    );

    const done = dispatchHostCall("p1", [], "c1", "storage.set", ["k", 1]);
    expect(state.storageSet).toHaveBeenCalledWith("p1", "k", 1);
    await Promise.resolve();
    expect(state.sendHostResult).not.toHaveBeenCalled();

    resolveSet();
    await done;
    expect(state.sendHostResult).toHaveBeenCalledWith("p1", "c1", true, undefined);
  });

  it("storage.set 落盘失败原样回传插件", async () => {
    state.storageSet.mockRejectedValueOnce(new Error("disk full"));

    await dispatchHostCall("p1", [], "c2", "storage.set", ["k", 1]);

    expect(state.sendHostResult).toHaveBeenCalledWith("p1", "c2", false, undefined, {
      code: "PLUGIN_UNKNOWN",
      message: "disk full",
    });
  });

  it("storage.remove 等待落盘且失败回传", async () => {
    state.storageRemove.mockRejectedValueOnce(new Error("dropped before flush"));

    await dispatchHostCall("p1", [], "c3", "storage.remove", ["k"]);

    expect(state.storageRemove).toHaveBeenCalledWith("p1", "k");
    expect(state.sendHostResult).toHaveBeenCalledWith("p1", "c3", false, undefined, {
      code: "PLUGIN_UNKNOWN",
      message: "dropped before flush",
    });
  });

  it("storage.get / storage.keys 同步透传结果", async () => {
    state.storageGet.mockReturnValueOnce("v");
    await dispatchHostCall("p1", [], "c4", "storage.get", ["k"]);
    expect(state.storageGet).toHaveBeenCalledWith("p1", "k");
    expect(state.sendHostResult).toHaveBeenCalledWith("p1", "c4", true, "v");

    state.storageKeys.mockReturnValueOnce(["a", "b"]);
    await dispatchHostCall("p1", [], "c5", "storage.keys", []);
    expect(state.sendHostResult).toHaveBeenCalledWith("p1", "c5", true, ["a", "b"]);
  });
});
