import type { PlaybackContext, PlaybackQueueItem, Track } from "@shared/types/player";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  const ops: { op: string; key: string }[] = [];
  const impl = {
    data,
    ops,
    getItem: vi.fn(async (key: string) => (data.has(key) ? structuredClone(data.get(key)) : null)),
    setItem: vi.fn(async (key: string, value: unknown) => {
      ops.push({ op: "set", key });
      data.set(key, structuredClone(value));
    }),
    removeItem: vi.fn(async (key: string) => {
      ops.push({ op: "remove", key });
      data.delete(key);
    }),
    keys: vi.fn(async () => [...data.keys()]),
  };
  return impl;
});

vi.mock("localforage", () => ({
  default: {
    createInstance: () => storage,
  },
}));

// 固定走逐键回退路径，操作计数断言与 fake 存储的 setItem 调用一一对应
vi.mock("./queueIdbCommit", () => ({
  QUEUE_DB_NAME: "splayer",
  QUEUE_STORE_NAME: "queue",
  commitQueueWrites: async () => false,
}));

import { flushQueuePersistence, resetQueuePersistenceForTests } from "./queuePersistence";
import {
  findTrackIndex,
  getTrack,
  insertManyToQueue,
  insertToQueue,
  moveInQueue,
  queue,
  queueEntries,
  removeFromQueue,
  restoreQueue,
  setQueue,
  updateQueueItem,
  updateQueueTracks,
} from "./queue";

const track = (id: string): Track => ({
  id,
  source: "local",
  title: id,
  artists: [],
  duration: 1_000,
});

const context: PlaybackContext = {
  provider: "netease",
  originId: "456",
  originType: "playlist",
  originName: "测试歌单",
};

const entry = (id: string, playbackContext?: PlaybackContext): PlaybackQueueItem => ({
  track: track(id),
  context: playbackContext,
});

/** 从存储中的清单与 chunk 还原持久化的队列 id 顺序 */
const persistedIds = (): string[] => {
  const manifest = storage.data.get("queue:manifest") as { order: number[] };
  return manifest.order.map((seq) => {
    const chunk = storage.data.get(`queue:chunk:${seq}`) as PlaybackQueueItem;
    return chunk.track.id;
  });
};

describe("queue", () => {
  beforeEach(() => {
    queueEntries.value = [];
    storage.data.clear();
    storage.ops.length = 0;
    resetQueuePersistenceForTests();
  });

  it("替换队列时复制输入", async () => {
    const input = [track("a"), track("b")];

    setQueue(input);
    input.push(track("c"));
    await flushQueuePersistence();

    expect(queue.value.map(({ id }) => id)).toEqual(["a", "b"]);
    expect(storage.setItem).toHaveBeenCalled();
  });

  it("插入位置会限制在队列边界", () => {
    queueEntries.value = [entry("a"), entry("c")];

    insertToQueue(track("b"), 1);
    insertManyToQueue([track("d"), track("e")], 99);

    expect(queue.value.map(({ id }) => id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("删除歌曲时保持其余顺序不变", () => {
    queueEntries.value = [entry("c"), entry("a"), entry("b")];

    removeFromQueue(0);

    expect(queue.value.map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it("移动和更新曲目时保持队列身份操作正确", () => {
    queueEntries.value = [entry("a"), entry("b"), entry("c")];

    moveInQueue(0, 2);
    updateQueueTracks([{ ...track("b"), title: "updated" }]);

    expect(queue.value.map(({ id }) => id)).toEqual(["b", "c", "a"]);
    expect(getTrack(0)?.title).toBe("updated");
    expect(getTrack(99)).toBeNull();
    expect(findTrackIndex("a")).toBe(2);
  });

  it("播放上下文跟随队列项插入和移动", () => {
    setQueue([track("a"), track("b")], context);
    insertToQueue(track("c"), 1, { ...context, originId: "789", originType: "album" });
    moveInQueue(1, 2);

    expect(queueEntries.value.find((item) => item.track.id === "a")?.context).toEqual(context);
    expect(queueEntries.value.find((item) => item.track.id === "b")?.context).toEqual(context);
    expect(queueEntries.value.find((item) => item.track.id === "c")?.context).toEqual({
      ...context,
      originId: "789",
      originType: "album",
    });
  });

  it("队列中已有曲目时可替换播放上下文", () => {
    setQueue([track("a")], context);
    const nextContext: PlaybackContext = {
      provider: "qqmusic",
      originId: "789",
      originType: "album",
    };

    updateQueueItem(0, { ...track("a"), title: "updated" }, nextContext);

    expect(queueEntries.value[0]).toEqual({
      track: { ...track("a"), title: "updated" },
      context: nextContext,
    });
  });

  it("从持久化存储恢复队列", async () => {
    setQueue([track("a"), track("b")]);
    await flushQueuePersistence();
    queueEntries.value = [];

    await restoreQueue();

    expect(queue.value.map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it("恢复时将旧 Track 队列包装为队列项", async () => {
    storage.data.set("playList", [{ ...track("a"), source: "netease" }]);

    await restoreQueue();

    expect(queueEntries.value[0]).toEqual({
      track: { ...track("a"), source: "netease" },
    });
  });

  it("恢复时保留队列项的播放来源名称", async () => {
    storage.data.set("playList", [entry("a", context)]);

    await restoreQueue();

    expect(queueEntries.value[0]?.context).toEqual(context);
  });

  it("操作按 chunk 与清单增量落盘", async () => {
    const setKeys = () => storage.ops.filter((record) => record.op === "set").map(({ key }) => key);

    setQueue([track("a"), track("b"), track("c")]);
    await flushQueuePersistence();
    expect(setKeys()).toHaveLength(4);

    moveInQueue(0, 2);
    await flushQueuePersistence();
    expect(setKeys()).toEqual([
      "queue:chunk:1",
      "queue:chunk:2",
      "queue:chunk:3",
      "queue:manifest",
      "queue:manifest",
    ]);
    expect(persistedIds()).toEqual(["b", "c", "a"]);

    insertToQueue(track("d"), 1);
    await flushQueuePersistence();
    expect(setKeys()).toHaveLength(7);
    expect(persistedIds()).toEqual(["b", "d", "c", "a"]);
  });

  it("重复 ID 的曲目在持久化中保持各自位置", async () => {
    const duplicated = track("dup");

    setQueue([track("x"), duplicated, duplicated]);
    await flushQueuePersistence();

    expect(persistedIds()).toEqual(["x", "dup", "dup"]);
  });
});
