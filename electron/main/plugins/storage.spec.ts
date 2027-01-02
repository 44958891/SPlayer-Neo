// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dir: "",
  /** 记录每次落盘的文件路径与载荷，供断言写次数与写顺序 */
  writeCalls: [] as string[],
  writePayloads: [] as string[],
  /** 在途写闸门：非 null 时写盘挂起直到放行，用于构造在途写窗口 */
  gate: null as Promise<void> | null,
  releaseGate: null as null | (() => void),
  /** 下一次写盘注入的失败 */
  failNext: null as Error | null,
  realWrite: null as null | ((p: string, data: string) => Promise<void>),
}));

vi.mock("atomically", async (importOriginal) => {
  const actual = await importOriginal<typeof import("atomically")>();
  state.realWrite = actual.writeFile as (p: string, data: string) => Promise<void>;
  const fakeWrite = (filePath: unknown, data: unknown): Promise<void> => {
    state.writeCalls.push(String(filePath));
    state.writePayloads.push(String(data));
    const run = (): Promise<void> => {
      if (state.failNext) {
        const err = state.failNext;
        state.failNext = null;
        return Promise.reject(err);
      }
      return state.realWrite!(filePath as string, data as string);
    };
    return state.gate ? state.gate.then(run) : run();
  };
  return { ...actual, writeFile: fakeWrite };
});

vi.mock("@main/utils/paths", () => ({
  get pluginsDir() {
    return state.dir;
  },
}));

vi.mock("@main/utils/logger", () => ({
  coreLog: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

import {
  flushAllPluginStorage,
  pluginStorageDrop,
  pluginStorageGet,
  pluginStorageKeys,
  pluginStorageRemove,
  pluginStorageSet,
} from "./storage";

const LIMIT_BYTES = 8 * 1024 * 1024;

let seq = 0;
const nextId = (): string => `spec-plugin-${++seq}`;
const fileOf = (id: string): string => path.join(state.dir, "data", `${id}.json`);
const ensureDataDir = (): void => {
  const dir = path.join(state.dir, "data");
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};
const readSaved = (id: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(fileOf(id), "utf-8")) as Record<string, unknown>;

beforeAll(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-plugin-storage-spec-"));
});

afterAll(() => {
  fs.rmSync(state.dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.useFakeTimers();
  state.writeCalls = [];
  state.writePayloads = [];
  state.gate = null;
  state.releaseGate = null;
  state.failNext = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("插件存储去抖合并落盘", () => {
  it("窗口内多次 set 合并为一次落盘，读取即时生效", async () => {
    const id = nextId();
    const p1 = pluginStorageSet(id, "a", 1);
    const p2 = pluginStorageSet(id, "b", 2);
    const p3 = pluginStorageSet(id, "a", 3);

    expect(pluginStorageGet(id, "a")).toBe(3);
    expect(pluginStorageGet(id, "b")).toBe(2);
    expect(pluginStorageKeys(id)).toEqual(["a", "b"]);
    expect(state.writeCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(150);
    await Promise.all([p1, p2, p3]);

    expect(state.writeCalls).toHaveLength(1);
    expect(readSaved(id)).toEqual({ a: 3, b: 2 });
  });

  it("写盘失败原样传播，且后续写入不被坏链卡死", async () => {
    const id = nextId();
    state.failNext = new Error("disk full");
    const p = pluginStorageSet(id, "a", 1);
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).rejects.toThrow("disk full");
    expect(fs.existsSync(fileOf(id))).toBe(false);

    const p2 = pluginStorageSet(id, "a", 2);
    await vi.advanceTimersByTimeAsync(150);
    await p2;
    expect(readSaved(id)).toEqual({ a: 2 });
  });

  it("remove 落盘删除键，缺键立即 resolve 不触发写盘", async () => {
    const id = nextId();
    const pSet = pluginStorageSet(id, "k", "v");
    await vi.advanceTimersByTimeAsync(150);
    await pSet;
    expect(state.writeCalls).toHaveLength(1);

    const pRm = pluginStorageRemove(id, "k");
    await vi.advanceTimersByTimeAsync(150);
    await pRm;
    expect(state.writeCalls).toHaveLength(2);
    expect(readSaved(id)).toEqual({});

    const pMissing = pluginStorageRemove(id, "missing");
    await pMissing;
    expect(vi.getTimerCount()).toBe(0);
    expect(state.writeCalls).toHaveLength(2);
  });

  it("并发 set/remove 终态一致", async () => {
    const id = nextId();
    const ops = [
      pluginStorageSet(id, "k", 1),
      pluginStorageSet(id, "k2", "x"),
      pluginStorageRemove(id, "k"),
      pluginStorageSet(id, "k", 3),
      pluginStorageRemove(id, "gone"),
    ];
    await vi.advanceTimersByTimeAsync(150);
    await Promise.all(ops);
    expect(readSaved(id)).toEqual({ k: 3, k2: "x" });
  });

  it("突发大量 set 合并为一次落盘且全部兑现", async () => {
    const id = nextId();
    const ops = Array.from({ length: 500 }, (_, i) => pluginStorageSet(id, `k${i % 10}`, i));
    expect(pluginStorageGet(id, "k3")).toBe(493);

    await vi.advanceTimersByTimeAsync(150);
    await Promise.all(ops);
    expect(state.writeCalls).toHaveLength(1);
    expect(readSaved(id).k3).toBe(493);
    expect(readSaved(id).k9).toBe(499);
  });

  it("序列化失败的值拒绝落盘并回传错误，不影响写链", async () => {
    const id = nextId();
    const p = pluginStorageSet(id, "bad", 1n);
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).rejects.toThrow();
    expect(state.writeCalls).toHaveLength(0);
    // 披露语义：不可序列化值已进内存缓存（读取可见），但磁盘保持原样
    expect(pluginStorageGet(id, "bad")).toBe(1n);

    const p2 = pluginStorageSet(id, "ok", 1);
    await vi.advanceTimersByTimeAsync(150);
    await expect(p2).rejects.toThrow();
    expect(state.writeCalls).toHaveLength(0);

    const pRm = pluginStorageRemove(id, "bad");
    await vi.advanceTimersByTimeAsync(150);
    await pRm;
    expect(readSaved(id)).toEqual({ ok: 1 });
  });

  it("跨窗口写串行保序", async () => {
    const id = nextId();
    state.gate = new Promise<void>((resolve) => {
      state.releaseGate = resolve;
    });
    const p1 = pluginStorageSet(id, "k", 1);
    await vi.advanceTimersByTimeAsync(150);
    expect(state.writeCalls).toHaveLength(1);

    const p2 = pluginStorageSet(id, "k", 2);
    await vi.advanceTimersByTimeAsync(150);
    // 第二窗口排在第一写在同一串行链上，尚未执行
    expect(state.writeCalls).toHaveLength(1);

    state.releaseGate!();
    await Promise.all([p1, p2]);
    expect(state.writePayloads.map((p) => JSON.parse(p).k)).toEqual([1, 2]);
    expect(readSaved(id)).toEqual({ k: 2 });
  });
});

describe("插件存储 drop", () => {
  it("drop 取消待写盘：pending set 被拒绝且文件不复活", async () => {
    const id = nextId();
    const p = pluginStorageSet(id, "a", 1);

    const dropPromise = pluginStorageDrop(id);
    await expect(p).rejects.toThrow("dropped before flush");
    await dropPromise;

    expect(state.writeCalls).toHaveLength(0);
    expect(fs.existsSync(fileOf(id))).toBe(false);
    expect(pluginStorageGet(id, "a")).toBeNull();

    await vi.advanceTimersByTimeAsync(300);
    expect(state.writeCalls).toHaveLength(0);
    expect(fs.existsSync(fileOf(id))).toBe(false);
  });

  it("drop 等在途写结束后再删文件", async () => {
    const id = nextId();
    state.gate = new Promise<void>((resolve) => {
      state.releaseGate = resolve;
    });
    const p = pluginStorageSet(id, "a", 1);
    await vi.advanceTimersByTimeAsync(150);
    expect(state.writeCalls).toHaveLength(1);

    let dropDone = false;
    const dropPromise = pluginStorageDrop(id).then(() => {
      dropDone = true;
    });
    await Promise.resolve();
    expect(dropDone).toBe(false);

    state.releaseGate!();
    await p;
    await dropPromise;
    expect(fs.existsSync(fileOf(id))).toBe(false);
  });

  it("drop 后同 ID 重新写入走全新生命周期", async () => {
    const id = nextId();
    await pluginStorageDrop(id);
    const p = pluginStorageSet(id, "a", 1);
    await vi.advanceTimersByTimeAsync(150);
    await p;
    expect(readSaved(id)).toEqual({ a: 1 });
  });
});

describe("插件存储退出排水", () => {
  it("flushAllPluginStorage 不等防抖立即落盘全部插件并清掉定时器", async () => {
    // 排掉其它用例可能遗留的待写（正常路径不遗留），建立干净基线
    await flushAllPluginStorage();
    state.writeCalls = [];
    state.writePayloads = [];

    const id1 = nextId();
    const id2 = nextId();
    const p1 = pluginStorageSet(id1, "a", 1);
    const p2 = pluginStorageSet(id1, "b", 2);
    const p3 = pluginStorageSet(id2, "c", 3);

    await flushAllPluginStorage();
    await Promise.all([p1, p2, p3]);

    expect(state.writeCalls).toHaveLength(2);
    expect(readSaved(id1)).toEqual({ a: 1, b: 2 });
    expect(readSaved(id2)).toEqual({ c: 3 });
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(300);
    expect(state.writeCalls).toHaveLength(2);
  });

  it("退出排水遇写盘失败如实抛错，恢复后再次排水成功", async () => {
    const id = nextId();
    const p = pluginStorageSet(id, "a", 1);
    state.failNext = new Error("disk full");

    await expect(flushAllPluginStorage()).rejects.toThrow("disk full");
    await expect(p).rejects.toThrow("disk full");
    expect(fs.existsSync(fileOf(id))).toBe(false);

    const p2 = pluginStorageSet(id, "a", 2);
    await flushAllPluginStorage();
    await p2;
    expect(readSaved(id)).toEqual({ a: 2 });
  });
});

describe("插件存储大小上限", () => {
  it("超限拒绝落盘，移除大键后恢复且小数据不受影响", async () => {
    const id = nextId();
    const pBig = pluginStorageSet(id, "big", "x".repeat(LIMIT_BYTES + 1));
    const pSmall = pluginStorageSet(id, "small", 1);
    await vi.advanceTimersByTimeAsync(150);
    await expect(pBig).rejects.toThrow("exceeds limit");
    await expect(pSmall).rejects.toThrow("exceeds limit");
    expect(fs.existsSync(fileOf(id))).toBe(false);
    // 披露语义：超限批次已进内存缓存（读取可见），仅拒绝落盘
    expect(pluginStorageGet(id, "big")).toBe("x".repeat(LIMIT_BYTES + 1));
    expect(pluginStorageGet(id, "small")).toBe(1);

    const pRm = pluginStorageRemove(id, "big");
    await vi.advanceTimersByTimeAsync(150);
    await pRm;
    expect(readSaved(id)).toEqual({ small: 1 });
  });

  it("磁盘上已存在的超限文件可读取，再次落盘被拒直到数据缩减", async () => {
    const id = nextId();
    ensureDataDir();
    fs.writeFileSync(fileOf(id), JSON.stringify({ big: "x".repeat(LIMIT_BYTES + 1) }), "utf-8");
    expect(pluginStorageGet(id, "big")).toBe("x".repeat(LIMIT_BYTES + 1));

    const p = pluginStorageSet(id, "small", 1);
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).rejects.toThrow("exceeds limit");

    const pRm = pluginStorageRemove(id, "big");
    await vi.advanceTimersByTimeAsync(150);
    await pRm;
    expect(readSaved(id)).toEqual({ small: 1 });
  });
});
