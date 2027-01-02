import type { PlaybackContext, PlaybackQueueItem, Track } from "@shared/types/player";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  const failures = new Map<string, number>();
  const ops: { op: string; key: string; bytes: number; txn: boolean }[] = [];
  let commitFails = false;
  const failureId = (method: string, key: string) => `${method}:${key}`;
  const takeFailure = (method: string, key: string): boolean => {
    const left = failures.get(failureId(method, key)) ?? 0;
    if (left <= 0) return false;
    if (left === 1) failures.delete(failureId(method, key));
    else failures.set(failureId(method, key), left - 1);
    return true;
  };
  const bytesOf = (value: unknown) => JSON.stringify(value)?.length ?? 0;
  return {
    data,
    ops,
    fail: (method: string, key: string, times: number) => {
      failures.set(failureId(method, key), times);
    },
    clearFailures: () => failures.clear(),
    armCommitFailure: (on: boolean) => {
      commitFails = on;
    },
    reset: () => {
      data.clear();
      failures.clear();
      ops.length = 0;
      commitFails = false;
    },
    getItem: async (key: string) => {
      ops.push({ op: "get", key, bytes: 0, txn: false });
      if (takeFailure("getItem", key)) throw new Error("simulated getItem failure");
      return data.has(key) ? structuredClone(data.get(key)) : null;
    },
    setItem: async (key: string, value: unknown) => {
      if (takeFailure("setItem", key)) throw new Error("simulated setItem failure");
      ops.push({ op: "set", key, bytes: bytesOf(value), txn: false });
      data.set(key, structuredClone(value));
    },
    removeItem: async (key: string) => {
      if (takeFailure("removeItem", key)) throw new Error("simulated removeItem failure");
      ops.push({ op: "remove", key, bytes: 0, txn: false });
      data.delete(key);
    },
    keys: async () => [...data.keys()],
    commit: async (transaction: { puts: { key: string; value: unknown }[]; deletes: string[] }) => {
      if (commitFails) return false;
      transaction.puts.forEach(({ key, value }) => {
        ops.push({ op: "set", key, bytes: bytesOf(value), txn: true });
        data.set(key, structuredClone(value));
      });
      transaction.deletes.forEach((key) => {
        ops.push({ op: "remove", key, bytes: 0, txn: true });
        data.delete(key);
      });
      return true;
    },
  };
});

vi.mock("localforage", () => ({
  default: { createInstance: () => storage },
}));

vi.mock("./queueIdbCommit", () => ({
  QUEUE_DB_NAME: "splayer",
  QUEUE_STORE_NAME: "queue",
  commitQueueWrites: (transaction: {
    puts: { key: string; value: unknown }[];
    deletes: string[];
  }) => storage.commit(transaction),
}));

import {
  flushQueuePersistence,
  getQueuePersistError,
  resetQueuePersistenceForTests,
  restoreQueueSnapshot,
  saveQueueSnapshot,
} from "./queuePersistence";
import { getQueueItem, getTrack, queueEntries, restoreQueue, setQueue } from "./queue";

const track = (id: string): Track => ({
  id,
  source: "local",
  title: id,
  artists: [],
  duration: 1_000,
});

const tracks = (count: number): Track[] =>
  Array.from({ length: count }, (_, index) => track(`t-${index}`));

const itemsOf = (list: Track[]): PlaybackQueueItem[] => list.map((item) => ({ track: item }));

const context = (originId: string): PlaybackContext => ({
  provider: "netease",
  originId,
  originType: "playlist",
  originName: `歌单-${originId}`,
});

const entriesWithCtx = (count: number): PlaybackQueueItem[] =>
  tracks(count).map((item, index) => ({ track: item, context: context(String(index % 7)) }));

const idsOf = (items: PlaybackQueueItem[]): string[] => items.map(({ track }) => track.id);

const setOps = () => storage.ops.filter((record) => record.op === "set");
const removeOps = () => storage.ops.filter((record) => record.op === "remove");
const getOps = () => storage.ops.filter((record) => record.op === "get");
const setOpsFor = (key: string) => setOps().filter((record) => record.key === key);
const setBytes = () => setOps().reduce((sum, record) => sum + record.bytes, 0);

const manifestOf = () =>
  storage.data.get("queue:manifest") as { v: number; seq: number; order: number[] } | undefined;

const persistedIds = (): string[] =>
  (manifestOf()?.order ?? []).map((seq) => {
    const chunk = storage.data.get(`queue:chunk:${seq}`) as PlaybackQueueItem;
    return chunk.track.id;
  });

describe("queuePersistence", () => {
  beforeEach(() => {
    storage.reset();
    resetQueuePersistenceForTests();
    queueEntries.value = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("1650 条首存按清单与 chunk 增量落盘，整体重排仅重写清单", async () => {
    const entries = entriesWithCtx(1650);

    saveQueueSnapshot(entries);
    await flushQueuePersistence();

    expect(setOps()).toHaveLength(1651);
    expect(removeOps()).toHaveLength(0);
    const manifestBytes = setOpsFor("queue:manifest")[0]?.bytes ?? 0;
    expect(manifestBytes).toBeGreaterThan(0);
    expect(manifestBytes).toBeLessThan(20000);
    expect(persistedIds()).toEqual(idsOf(entries));
    expect((storage.data.get("queue:chunk:1") as PlaybackQueueItem).context).toEqual(context("0"));

    const initialBytes = setBytes();
    saveQueueSnapshot([...entries].reverse());
    await flushQueuePersistence();

    expect(setOps()).toHaveLength(1652);
    const reorderBytes = setBytes() - initialBytes;
    expect(reorderBytes).toBeLessThan(initialBytes / 10);
    expect(persistedIds()).toEqual(idsOf(entries).reverse());

    resetQueuePersistenceForTests();
    const restored = await restoreQueueSnapshot();
    expect(restored?.map(({ track }) => track.id)).toEqual(idsOf(entries).reverse());
    expect(restored?.[0]?.context).toEqual(context("4"));
    expect(getOps()).toHaveLength(1653);
    expect(setOps()).toHaveLength(1652);
  });

  it("重载后的增删移动与更新保持增量写", async () => {
    const entries = entriesWithCtx(1650);
    saveQueueSnapshot(entries);
    await flushQueuePersistence();
    resetQueuePersistenceForTests();
    const restored = (await restoreQueueSnapshot()) as PlaybackQueueItem[];

    let base = storage.ops.length;
    const delta = (count: number) => {
      expect(storage.ops.length - base).toBe(count);
      base = storage.ops.length;
    };

    const added = Array.from({ length: 10 }, (_, index) => ({
      track: track(`add-${index}`),
      context: context("new"),
    }));
    let current = [...added, ...restored];
    saveQueueSnapshot(current);
    await flushQueuePersistence();
    delta(11);

    current = current.filter((_, index) => index !== 2);
    saveQueueSnapshot(current);
    await flushQueuePersistence();
    delta(2);
    expect(removeOps()).toHaveLength(1);

    const moved = [...current];
    const [head] = moved.splice(0, 1);
    moved.push(head);
    saveQueueSnapshot(moved);
    await flushQueuePersistence();
    delta(1);
    expect(persistedIds()).toEqual(idsOf(moved));

    const renamed = { ...moved[0], track: { ...moved[0].track, title: "renamed" } };
    const next = [renamed, ...moved.slice(1)];
    saveQueueSnapshot(next);
    await flushQueuePersistence();
    delta(3);
    expect(persistedIds()).toEqual(idsOf(next));
    const chunk = storage.data.get(`queue:chunk:${manifestOf()?.order[0]}`) as PlaybackQueueItem;
    expect(chunk.track.title).toBe("renamed");
  });

  it("重复 ID 保持逐项身份与顺序", async () => {
    const same = track("same");
    const entries = [
      { track: track("dup") },
      { track: track("dup") },
      { track: track("dup") },
      { track: same },
      { track: same },
      { track: same, context: context("x") },
    ];

    saveQueueSnapshot(entries);
    await flushQueuePersistence();

    expect(setOps()).toHaveLength(6);
    expect(persistedIds()).toEqual(["dup", "dup", "dup", "same", "same", "same"]);

    resetQueuePersistenceForTests();
    const restored = await restoreQueueSnapshot();
    expect(restored?.map(({ track }) => track.id)).toEqual([
      "dup",
      "dup",
      "dup",
      "same",
      "same",
      "same",
    ]);
    expect(restored?.[5]?.context).toEqual(context("x"));
    expect(restored?.[4]?.context).toBeUndefined();
  });

  it("迁移旧版数组在单事务内原子生效", async () => {
    storage.data.set("playList", [track("a"), { track: track("b"), context: context("p1") }]);

    const restored = await restoreQueueSnapshot();

    expect(restored?.map(({ track }) => track.id)).toEqual(["a", "b"]);
    expect(restored?.[1]?.context).toEqual(context("p1"));
    expect(storage.data.has("queue:manifest")).toBe(true);
    expect(storage.data.has("playList")).toBe(false);
    expect(storage.ops.some((record) => record.txn && record.key === "queue:manifest")).toBe(true);
    expect(
      storage.ops.some(
        (record) => record.txn && record.op === "remove" && record.key === "playList",
      ),
    ).toBe(true);

    const mark = storage.ops.length;
    resetQueuePersistenceForTests();
    const again = await restoreQueueSnapshot();
    expect(again?.map(({ track }) => track.id)).toEqual(["a", "b"]);
    expect(storage.ops.slice(mark).some((record) => record.op === "remove")).toBe(false);
  });

  it("迁移事务失败保留旧键并报错，重试后完成迁移", async () => {
    storage.data.set("playList", [track("a"), track("b")]);
    storage.armCommitFailure(true);
    storage.fail("setItem", "queue:manifest", 99);

    const restored = await restoreQueueSnapshot();

    expect(restored?.map(({ track }) => track.id)).toEqual(["a", "b"]);
    expect(storage.data.has("queue:manifest")).toBe(false);
    expect(storage.data.has("playList")).toBe(true);
    expect(storage.data.has("queue:chunk:1")).toBe(true);
    expect(getQueuePersistError()).not.toBeNull();

    storage.armCommitFailure(false);
    storage.clearFailures();
    const retried = await restoreQueueSnapshot();

    expect(retried?.map(({ track }) => track.id)).toEqual(["a", "b"]);
    expect(storage.data.has("queue:manifest")).toBe(true);
    expect(storage.data.has("playList")).toBe(false);
    expect(getQueuePersistError()).toBeNull();
    const manifestIndex = storage.ops.findIndex(
      (record) => record.op === "set" && record.key === "queue:manifest",
    );
    const legacyIndex = storage.ops.findIndex(
      (record) => record.op === "remove" && record.key === "playList",
    );
    expect(manifestIndex).toBeGreaterThanOrEqual(0);
    expect(legacyIndex).toBeGreaterThan(manifestIndex);
  });

  it("清单损坏回退旧版数组并完成迁移", async () => {
    storage.data.set("queue:manifest", { v: 1, broken: true });
    storage.data.set("playList", [track("c")]);

    const restored = await restoreQueueSnapshot();

    expect(restored?.map(({ track }) => track.id)).toEqual(["c"]);
    expect(persistedIds()).toEqual(["c"]);
    expect(getQueuePersistError()).toBeNull();
  });

  it("清单引用的 chunk 缺失回退旧版数据", async () => {
    saveQueueSnapshot(itemsOf([track("a"), track("b"), track("c")]));
    await flushQueuePersistence();
    storage.data.delete("queue:chunk:2");

    resetQueuePersistenceForTests();
    expect(await restoreQueueSnapshot()).toBeNull();
    expect(getQueuePersistError()).not.toBeNull();

    resetQueuePersistenceForTests();
    storage.data.set("playList", [track("z")]);
    const restored = await restoreQueueSnapshot();
    expect(restored?.map(({ track }) => track.id)).toEqual(["z"]);
    expect(persistedIds()).toEqual(["z"]);
  });

  it("并发保存合并为一次落盘且最终状态正确", async () => {
    const entries = entriesWithCtx(1650);

    saveQueueSnapshot(entries);
    saveQueueSnapshot([...entries].reverse());
    await flushQueuePersistence();

    expect(setOps()).toHaveLength(1651);
    expect(persistedIds()).toEqual(idsOf(entries).reverse());
  });

  it("存储抖动按上限重试成功且不记错误", async () => {
    storage.armCommitFailure(true);
    storage.fail("setItem", "queue:chunk:2", 1);

    saveQueueSnapshot(itemsOf([track("a"), track("b"), track("c")]));
    await flushQueuePersistence();

    expect(setOpsFor("queue:chunk:2")).toHaveLength(1);
    expect(storage.data.has("queue:manifest")).toBe(true);
    expect(getQueuePersistError()).toBeNull();
  });

  it("清单连续失败记录错误且不阻塞后续写入", async () => {
    storage.armCommitFailure(true);
    storage.fail("setItem", "queue:manifest", 99);

    saveQueueSnapshot(itemsOf([track("a"), track("b")]));
    await flushQueuePersistence();

    expect(getQueuePersistError()).not.toBeNull();
    expect(storage.data.has("queue:manifest")).toBe(false);

    storage.clearFailures();
    saveQueueSnapshot(itemsOf([track("a"), track("b"), track("c")]));
    await flushQueuePersistence();

    expect(storage.data.has("queue:manifest")).toBe(true);
    expect(persistedIds()).toEqual(["a", "b", "c"]);
    expect(getQueuePersistError()).toBeNull();
  });

  it("提交失败时旧清单继续生效且后续写入恢复", async () => {
    saveQueueSnapshot(itemsOf([track("a"), track("b")]));
    await flushQueuePersistence();

    storage.armCommitFailure(true);
    storage.fail("setItem", "queue:manifest", 99);
    saveQueueSnapshot(itemsOf([track("x"), track("y")]));
    await flushQueuePersistence();

    resetQueuePersistenceForTests();
    const recovered = await restoreQueueSnapshot();
    expect(recovered?.map(({ track }) => track.id)).toEqual(["a", "b"]);

    storage.clearFailures();
    storage.armCommitFailure(false);
    saveQueueSnapshot(itemsOf([track("x"), track("y")]));
    await flushQueuePersistence();
    resetQueuePersistenceForTests();
    const latest = await restoreQueueSnapshot();
    expect(latest?.map(({ track }) => track.id)).toEqual(["x", "y"]);
  });

  it("清空队列写空清单并回收全部 chunk", async () => {
    saveQueueSnapshot(itemsOf(tracks(5)));
    await flushQueuePersistence();

    saveQueueSnapshot([]);
    await flushQueuePersistence();

    expect(manifestOf()?.order).toEqual([]);
    expect(removeOps()).toHaveLength(5);
    expect(persistedIds()).toEqual([]);

    resetQueuePersistenceForTests();
    expect(await restoreQueueSnapshot()).toEqual([]);
  });

  it("孤儿 chunk 在恢复时清扫", async () => {
    saveQueueSnapshot(itemsOf([track("a"), track("b")]));
    await flushQueuePersistence();
    storage.data.set("queue:chunk:9", { track: track("orphan") });

    resetQueuePersistenceForTests();
    const restored = await restoreQueueSnapshot();

    expect(restored?.map(({ track }) => track.id)).toEqual(["a", "b"]);
    expect(storage.data.has("queue:chunk:9")).toBe(false);
    expect(persistedIds()).toEqual(["a", "b"]);
  });

  it("恢复后索引引用与恢复前一致", async () => {
    setQueue(tracks(1650), context("root"));
    await flushQueuePersistence();
    expect(getTrack(42)?.id).toBe("t-42");

    resetQueuePersistenceForTests();
    queueEntries.value = [];
    await restoreQueue();

    expect(queueEntries.value).toHaveLength(1650);
    expect(getTrack(42)?.id).toBe("t-42");
    expect(getTrack(1649)?.id).toBe("t-1649");
    expect(getQueueItem(42)?.context).toEqual(context("root"));
  });

  it("内容未变时不产生写操作", async () => {
    const entries = itemsOf([track("a"), track("b")]);
    saveQueueSnapshot(entries);
    await flushQueuePersistence();

    const mark = storage.ops.length;
    saveQueueSnapshot(entries);
    await flushQueuePersistence();

    expect(storage.ops.length).toBe(mark);
  });
});
