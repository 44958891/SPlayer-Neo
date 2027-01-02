import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { reactive, watch } from "vue";
import type { Track } from "@shared/types/player";
import type { ArtistAvatarRecord } from "@shared/types/artistAvatar";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  queue: vi.fn(),
  cancel: vi.fn(),
  resolveOne: vi.fn(),
  refresh: vi.fn(),
  apply: vi.fn(),
  onResolved: vi.fn(),
}));

const userState = vi.hoisted(() => ({ artists: [] as { id?: string; name: string }[] }));

vi.mock("localforage", () => ({
  default: { createInstance: () => ({ setItem: vi.fn(), getItem: vi.fn() }) },
}));
vi.mock("@/stores/user", () => ({
  useUserStore: () => ({ artists: userState.artists }),
}));

import { useLibraryStore } from "@/stores/library";
import {
  applyCandidate,
  cancelQueue,
  enqueueMissing,
  getQueueState,
  lookupRecords,
  onQueueError,
  onResolved,
  prioritizeVisible,
  resetForTest,
  refreshRecord,
  resolveSingle,
  startBatch,
} from "./artistAvatarResolver";

/** 构造主进程推送的头像记录 */
const record = (overrides: Partial<ArtistAvatarRecord> & { key: string }): ArtistAvatarRecord => ({
  name: overrides.key,
  status: "ready",
  locked: false,
  updatedAt: 1,
  revision: 1,
  ...overrides,
});

/** 构造本地曲目 */
const track = (title: string, artist: string, album: string, duration: number): Track =>
  ({
    id: title,
    source: "local",
    title,
    artists: [{ name: artist }],
    album: { name: album },
    duration,
  }) as Track;

/** 让 queue mock 的 IPC 立即成功 */
const queueOk = (): void => {
  mocks.queue.mockImplementation(() => Promise.resolve({ success: true, data: null }));
};

let emitResolved: (record: ArtistAvatarRecord) => void = () => {};

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  userState.artists = [];
  resetForTest();
  emitResolved = () => {};
  queueOk();
  mocks.lookup.mockResolvedValue({ success: true, data: {} });
  mocks.cancel.mockResolvedValue({ success: true, data: null });
  mocks.resolveOne.mockResolvedValue({ success: true, data: null });
  mocks.refresh.mockResolvedValue({ success: true, data: null });
  mocks.onResolved.mockImplementation((cb: (record: ArtistAvatarRecord) => void) => {
    emitResolved = cb;
    return () => {};
  });
  Object.assign(window, {
    api: {
      library: {
        artistAvatarLookup: mocks.lookup,
        artistAvatarQueue: mocks.queue,
        artistAvatarCancelQueue: mocks.cancel,
        artistAvatarResolve: mocks.resolveOne,
        artistAvatarRefresh: mocks.refresh,
        artistAvatarApplyCandidate: mocks.apply,
        onArtistAvatarResolved: mocks.onResolved,
      },
    },
  });
});

/** 等待微任务清空（pump 的 promise 链） */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("歌手头像解析编排", () => {
  it("点击响应式候选时 IPC 仅接收可克隆的普通身份对象", async () => {
    const candidate = reactive({
      platform: "kuwo" as const,
      id: "119",
      name: "Tank吕建忠",
      avatar: "https://img3.kuwo.cn/tank.jpg",
    });
    expect(() => structuredClone(candidate)).toThrow();
    mocks.apply.mockImplementation(async (_name, identity) => {
      expect(structuredClone(identity)).toEqual({
        platform: "kuwo",
        id: "119",
        name: "Tank吕建忠",
      });
      return { success: true, data: record({ key: "tank", locked: true }) };
    });
    await applyCandidate("Tank", candidate);
    expect(mocks.apply).toHaveBeenCalledOnce();
  });
  it("只入队缺失项：ready 与手动锁定记录不产生请求", async () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(record({ key: "ready", status: "ready", revision: 2 }));
    store.applyArtistAvatarRecord(record({ key: "locked", locked: true, revision: 3 }));

    enqueueMissing(["ready", "locked", "fresh"]);
    await flush();

    expect(mocks.queue).toHaveBeenCalledTimes(1);
    expect(mocks.queue.mock.calls[0][0][0].name).toBe("fresh");
    expect(getQueueState()).toEqual({ pending: 0, outstanding: 1 });
  });

  it("可见优先：可见项插到 pending 队首，后入队项仍在队尾", async () => {
    startBatch(["a", "b", "c", "d", "e"]);
    // 队列 cap 4：a/b/c/d 在途，e 留 pending
    await flush();
    expect(getQueueState()).toEqual({ pending: 1, outstanding: 4 });

    prioritizeVisible(["e", "a"]);
    // a 在途单飞跳过，e 出队补位
    emitResolved(record({ key: "a", revision: 2 }));
    await flush();
    const sentNames = mocks.queue.mock.calls.map((call) => (call[0] as { name: string }[])[0].name);
    expect(sentNames.filter((name) => name === "e")).toHaveLength(1);
    // e 先于最后补位的位置发出：outstanding 重新占满
    expect(getQueueState().outstanding).toBe(4);
  });

  it("事件泵：每个终态立即入库并补位，outstanding 不超过 4", async () => {
    const store = useLibraryStore();
    const names = Array.from({ length: 10 }, (_, index) => `artist-${index}`);
    startBatch(names);
    await flush();
    expect(getQueueState()).toEqual({ pending: 6, outstanding: 4 });

    for (let round = 0; round < 10; round += 1) {
      emitResolved(record({ key: `artist-${round}`, revision: round + 2 }));
      expect(getQueueState().outstanding).toBeLessThanOrEqual(4);
    }
    await flush();
    // 全部终态后队列清空且记录已入库
    expect(getQueueState()).toEqual({ pending: 0, outstanding: 0 });
    expect(store.getArtistAvatarRecord("artist-9")?.revision).toBe(11);
  });

  it("86 项批量中缓存更新和 pending lookup 不会静默丢失终态", async () => {
    const store = useLibraryStore();
    const names = Array.from({ length: 86 }, (_, index) => `batch-${index}`);
    const settled = new Set<string>();
    onResolved((rec) => settled.add(rec.key));
    startBatch(names);
    // 四项在途时，其余记录被并行 lookup 更新
    store.applyArtistAvatarRecord(record({ key: names[4], status: "ready" }));
    store.applyArtistAvatarRecord(record({ key: names[5], status: "pending" }));
    for (const key of names) {
      if (key !== names[4]) emitResolved(record({ key, status: "missing", revision: 2 }));
    }
    await flush();
    const sent = mocks.queue.mock.calls.map((call) => call[0][0].name);
    expect(sent).toContain(names[5]);
    expect(sent).not.toContain(names[4]);
    expect(settled.size).toBe(86);
    expect(getQueueState()).toEqual({ pending: 0, outstanding: 0 });
  });

  it("缺图终态引发可见列表重算时不循环入队，手动批量仍可重试", async () => {
    enqueueMissing(["a"]);
    emitResolved(record({ key: "a", status: "missing" }));
    for (let index = 0; index < 20; index += 1) enqueueMissing(["a"]);
    await flush();
    expect(mocks.queue).toHaveBeenCalledTimes(1);
    startBatch(["a"]);
    await flush();
    expect(mocks.queue).toHaveBeenCalledTimes(2);
  });

  it("终态事件按 key 结算，fan-out 给订阅者", async () => {
    const seen: string[] = [];
    onResolved((rec) => seen.push(rec.key));
    enqueueMissing(["x"]);
    await flush();
    emitResolved(record({ key: "x", status: "missing", revision: 2 }));
    expect(seen).toEqual(["x"]);
  });

  it("手动锁定后迟到的旧代次自动结果不覆盖；更高代次可解锁生效", () => {
    const store = useLibraryStore();
    // 手动锁定写入 revision 5
    store.applyArtistAvatarRecord(
      record({ key: "a", locked: true, revision: 5, avatar: "artist-avatar://manual.jpg" }),
    );
    // 在途自动完成迟到（revision 4）→ 拒绝
    store.applyArtistAvatarRecord(
      record({ key: "a", revision: 4, avatar: "artist-avatar://auto.jpg" }),
    );
    expect(store.getArtistAvatarRecord("a")?.avatar).toBe("artist-avatar://manual.jpg");
    // 更高代次的解锁结果（backend 权威）必须生效
    store.applyArtistAvatarRecord(
      record({ key: "a", revision: 6, avatar: "artist-avatar://new.jpg" }),
    );
    expect(store.getArtistAvatarRecord("a")?.avatar).toBe("artist-avatar://new.jpg");
    expect(store.getArtistAvatarRecord("a")?.locked).toBe(false);
  });

  it("同代次 pending 事件不把 ready 记录回退成等待态", () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(record({ key: "a", status: "ready", revision: 3 }));
    store.applyArtistAvatarRecord(record({ key: "a", status: "pending", revision: 3 }));
    expect(store.getArtistAvatarRecord("a")?.status).toBe("ready");
    // 更高代次的终态 missing 正常覆盖
    store.applyArtistAvatarRecord(record({ key: "a", status: "missing", revision: 4 }));
    expect(store.getArtistAvatarRecord("a")?.status).toBe("missing");
  });

  it("取消：清空记账并调用主进程停队；迟到旧事件只入库不影响新记账", async () => {
    const store = useLibraryStore();
    enqueueMissing(["a", "b", "c", "d", "e"]);
    await flush();
    expect(getQueueState().outstanding).toBe(4);

    await cancelQueue();
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
    expect(getQueueState()).toEqual({ pending: 0, outstanding: 0 });

    // 离页后在途项完成：记录仍保存（不回错页），记账保持干净
    emitResolved(record({ key: "a", revision: 2 }));
    expect(store.getArtistAvatarRecord("a")?.revision).toBe(2);
    expect(getQueueState().outstanding).toBe(0);
  });

  it("IPC 失败是显式终态：key 出账、管道前进、错误可订阅", async () => {
    const errors: string[] = [];
    onQueueError((key) => errors.push(key));
    mocks.queue.mockImplementation((_reqs: unknown, ..._rest: unknown[]) =>
      Promise.resolve({ success: false }),
    );

    enqueueMissing(["a", "b"]);
    await flush();
    expect(errors).toEqual(["a", "b"]);
    expect(getQueueState()).toEqual({ pending: 0, outstanding: 0 });

    // 恢复后可重新入队（不自动循环重试）
    queueOk();
    enqueueMissing(["a"]);
    await flush();
    expect(getQueueState().outstanding).toBe(1);
  });

  it("同名单飞：在途项不重复入队", async () => {
    enqueueMissing(["dup"]);
    await flush();
    enqueueMissing(["dup"]);
    await flush();
    expect(mocks.queue).toHaveBeenCalledTimes(1);
  });

  it("请求携带代表曲/专辑（一次扫描索引）与严格同名的网易已知身份", async () => {
    const store = useLibraryStore();
    store.tracks = [
      track("短曲", "歌手甲", "专辑一", 1000),
      track("长曲", "歌手甲", "专辑一", 300000),
      track("中曲", "歌手甲", "专辑二", 120000),
      track("其余", "歌手乙", "专辑三", 200000),
    ];
    userState.artists = [
      { id: "8811", name: "歌手甲" },
      { id: "9922", name: "毫不相关的歌手" },
    ];

    enqueueMissing(["歌手甲", "歌手乙"]);
    await flush();

    expect(mocks.queue).toHaveBeenCalledTimes(2);
    const [first] = mocks.queue.mock.calls[0][0] as {
      name: string;
      preferred?: { platform: string; id: string };
      representativeTracks?: { name: string; album?: string; duration?: number }[];
      representativeAlbums?: string[];
    }[];
    expect(first.name).toBe("歌手甲");
    expect(first.preferred).toEqual({ platform: "netease", id: "8811" });
    expect(first.representativeTracks?.map((item) => item.name)).toEqual(["长曲", "中曲", "短曲"]);
    expect(first.representativeAlbums).toEqual(["专辑一", "专辑二"]);

    const second = (mocks.queue.mock.calls[1][0] as (typeof first)[])[0];
    expect(second.name).toBe("歌手乙");
    // 名称严格匹配才携带已知身份，不整包下发
    expect(second.preferred).toBeUndefined();
    expect(second.representativeTracks).toEqual([
      { name: "其余", album: "专辑三", duration: 200000 },
    ]);
  });

  it("刷新 Tank 时传入本地代表歌曲，避免丢失同名身份核对证据", async () => {
    useLibraryStore().tracks = [track("三国恋", "Tank", "Fighting！生存之道", 246174)];
    await refreshRecord("Tank");
    expect(mocks.refresh).toHaveBeenCalledWith(
      "Tank",
      expect.objectContaining({
        representativeTracks: [{ name: "三国恋", album: "Fighting！生存之道", duration: 246174 }],
      }),
    );
  });

  it("合并大小写歌手后同曲仅提供一条代表歌曲证据", async () => {
    const song = track("同一首", "BY2", "专辑", 240000);
    song.artists.push({ name: "By2" });
    useLibraryStore().tracks = [song, track("另一首", "By2", "专辑", 200000)];
    enqueueMissing(["BY2"]);
    await flush();
    expect(
      mocks.queue.mock.calls[0][0][0].representativeTracks.map(
        (item: { name: string }) => item.name,
      ),
    ).toEqual(["同一首", "另一首"]);
  });

  it("stale 可见刷新：未锁定 stale 走可见入队与歌手页解析，批量补齐口径不含 stale", async () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(
      record({
        key: "过期",
        name: "过期",
        status: "stale",
        avatar: "artist-avatar://old.jpg",
        revision: 2,
      }),
    );
    store.applyArtistAvatarRecord(
      record({
        key: "过期锁定",
        name: "过期锁定",
        status: "stale",
        locked: true,
        avatar: "artist-avatar://locked.jpg",
        revision: 2,
      }),
    );

    // 可见调度：stale 未锁定入队（backend 旧图 serve + revalidate 事件），locked stale 不入队
    enqueueMissing(["过期", "过期锁定", "fresh"]);
    await flush();
    const queued = mocks.queue.mock.calls.map((call) => (call[0] as { name: string }[])[0].name);
    expect(queued).toEqual(["过期", "fresh"]);

    // 批量补齐口径不变：stale 不进缺失目标，不产生请求
    mocks.queue.mockClear();
    startBatch(["过期", "过期锁定"]);
    await flush();
    expect(mocks.queue).not.toHaveBeenCalled();

    // 歌手页：stale 未锁定触发单条解析触发 revalidate
    mocks.resolveOne.mockResolvedValueOnce({
      success: true,
      data: record({ key: "过期", name: "过期", status: "stale", revision: 3 }),
    });
    const result = await resolveSingle("过期");
    expect(mocks.resolveOne).toHaveBeenCalledTimes(1);
    expect(result?.revision).toBe(3);
    // 同代次不回退的守卫不适用于更高代次：revalidate 后 store 更新
    expect(store.getArtistAvatarRecord("过期")?.revision).toBe(3);
  });

  it("lookupRecords 批量入库一次替换并返回映射，单条终态事件仍逐条生效", async () => {
    const store = useLibraryStore();
    const data = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`r-${i}`, record({ key: `r-${i}`, revision: 1 })]),
    );
    mocks.lookup.mockResolvedValue({ success: true, data });
    let triggers = 0;
    watch(
      () => store.artistAvatarRecords,
      () => {
        triggers += 1;
      },
      { flush: "sync" },
    );
    const out = await lookupRecords(Array.from({ length: 30 }, (_, i) => `r-${i}`));
    expect(out).toEqual(data);
    expect(triggers).toBe(1);
    expect(Object.keys(store.artistAvatarRecords)).toHaveLength(30);

    // 终态事件路径不受批量改造影响
    emitResolved(record({ key: "r-0", revision: 2 }));
    expect(store.getArtistAvatarRecord("r-0")?.revision).toBe(2);
  });

  it("lookupRecords 批量不回退事件迟到的新记录", async () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(
      record({ key: "a", locked: true, revision: 5, avatar: "artist-avatar://manual.jpg" }),
    );
    mocks.lookup.mockResolvedValue({
      success: true,
      data: { a: record({ key: "a", revision: 4, avatar: "artist-avatar://auto.jpg" }) },
    });
    const out = await lookupRecords(["a"]);
    expect(out.a.revision).toBe(4);
    expect(store.getArtistAvatarRecord("a")?.avatar).toBe("artist-avatar://manual.jpg");
    expect(store.getArtistAvatarRecord("a")?.locked).toBe(true);
  });
});
