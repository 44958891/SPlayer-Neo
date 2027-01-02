import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

/** localforage 替身、内存存储与网络请求替身（vi.mock 工厂提升前初始化） */
const m = vi.hoisted(() => {
  const storage = new Map<string, unknown>();
  const storageDb = {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: unknown) => {
      storage.set(key, value);
    }),
    storage,
  };
  return {
    storageDb,
    storage,
    fetchDailySongs: vi.fn(),
    profile: null as { userId: number } | null,
  };
});

const { storageDb, storage } = m;

vi.mock("localforage", () => ({ default: { createInstance: () => m.storageDb } }));

vi.mock("@/apis/recommend/netease", () => ({
  fetchDailySongs: (...args: unknown[]) => m.fetchDailySongs(...args),
}));

vi.mock("@/stores/user", () => ({
  useUserStore: () => ({
    get profile() {
      return m.profile;
    },
  }),
}));

import { useDataStore, type DailyRecommendEntry } from "./data";

/** 构造最小 Track 替身 */
const track = (id: string): Track =>
  ({ id, source: "netease", title: `歌-${id}`, artists: [], duration: 1000 }) as Track;

/** 等待若干微任务，让已启动任务推进到网络等待段 */
const flushMicrotasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** 当前逻辑日 key（与 store 内 6:00 界一致） */
const todayKey = (): string => new Date(Date.now() - 6 * 3600 * 1000).toDateString();

beforeEach(() => {
  setActivePinia(createPinia());
  storage.clear();
  storageDb.getItem.mockClear();
  storageDb.setItem.mockClear();
  m.fetchDailySongs.mockReset();
  m.profile = { userId: 1 };
});

describe("data store 每日推荐", () => {
  it("未登录返回空数组且不发起请求", async () => {
    m.profile = null;
    const store = useDataStore();
    const result = await store.ensureDailyRecommend();
    expect(result).toEqual([]);
    expect(m.fetchDailySongs).not.toHaveBeenCalled();
    expect(storageDb.getItem).not.toHaveBeenCalled();
  });

  it("同账号并发调用复用同一单飞请求", async () => {
    let resolve!: (tracks: Track[]) => void;
    m.fetchDailySongs.mockImplementationOnce(
      () =>
        new Promise<Track[]>((res) => {
          resolve = res;
        }),
    );
    const store = useDataStore();
    const first = store.ensureDailyRecommend();
    const second = store.ensureDailyRecommend();
    await flushMicrotasks();
    expect(m.fetchDailySongs).toHaveBeenCalledTimes(1);
    resolve([track("a")]);
    const [a, b] = await Promise.all([first, second]);
    expect(a.map((t) => t.id)).toEqual(["a"]);
    expect(b.map((t) => t.id)).toEqual(["a"]);
    expect(store.dailyRecommend.map((t) => t.id)).toEqual(["a"]);
  });

  it("当天归档命中时直接返回缓存，不发网络请求", async () => {
    storage.set("daily-recommend-archive:1", [
      { date: todayKey(), tracks: [track("cached")] } satisfies DailyRecommendEntry,
    ]);
    const store = useDataStore();
    const result = await store.ensureDailyRecommend();
    expect(result.map((t) => t.id)).toEqual(["cached"]);
    expect(store.dailyHistory).toEqual([]);
    expect(m.fetchDailySongs).not.toHaveBeenCalled();
  });

  it("缓存按 uid 分键：切换账号后读取各自的归档", async () => {
    storage.set("daily-recommend-archive:1", [
      { date: todayKey(), tracks: [track("u1")] } satisfies DailyRecommendEntry,
    ]);
    storage.set("daily-recommend-archive:2", [
      { date: todayKey(), tracks: [track("u2")] } satisfies DailyRecommendEntry,
    ]);
    const store = useDataStore();
    expect((await store.ensureDailyRecommend()).map((t) => t.id)).toEqual(["u1"]);
    m.profile = { userId: 2 };
    expect((await store.ensureDailyRecommend()).map((t) => t.id)).toEqual(["u2"]);
    expect(m.fetchDailySongs).not.toHaveBeenCalled();
  });

  it("拉取期间切换账号：旧请求不复用且迟到结果不污染新账号展示", async () => {
    let resolveOld!: (tracks: Track[]) => void;
    m.fetchDailySongs.mockImplementationOnce(
      () =>
        new Promise<Track[]>((res) => {
          resolveOld = res;
        }),
    );
    const store = useDataStore();
    const oldCall = store.ensureDailyRecommend();
    await flushMicrotasks();
    expect(resolveOld).toBeTypeOf("function");
    // 切换到账号 2，旧单飞必须作废并重新发起独立请求
    m.profile = { userId: 2 };
    m.fetchDailySongs.mockResolvedValueOnce([track("u2-new")]);
    const newResult = await store.ensureDailyRecommend();
    expect(newResult.map((t) => t.id)).toEqual(["u2-new"]);
    expect(m.fetchDailySongs).toHaveBeenCalledTimes(2);
    // 旧账号迟到的推荐不写回共享展示状态与归档缓存
    resolveOld([track("u1-late")]);
    await oldCall;
    expect(store.dailyRecommend.map((t) => t.id)).toEqual(["u2-new"]);
    expect(store.dailyHistory).toEqual([]);
    expect(storage.has("daily-recommend-archive:1")).toBe(false);
  });

  it("切换账号后旧账号的网络结果迟到，不写入其归档缓存键", async () => {
    let resolveOld!: (tracks: Track[]) => void;
    m.fetchDailySongs.mockImplementationOnce(
      () =>
        new Promise<Track[]>((res) => {
          resolveOld = res;
        }),
    );
    const store = useDataStore();
    void store.ensureDailyRecommend();
    await flushMicrotasks();
    m.profile = { userId: 2 };
    m.fetchDailySongs.mockResolvedValueOnce([]);
    await store.ensureDailyRecommend();
    resolveOld([track("u1-late")]);
    await flushMicrotasks();
    expect(m.fetchDailySongs).toHaveBeenCalledTimes(2);
    expect(storageDb.setItem).not.toHaveBeenCalledWith(
      "daily-recommend-archive:1",
      expect.anything(),
    );
  });
});
