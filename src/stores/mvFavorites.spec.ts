import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MvFavorite, MvInfo, MvReference } from "@shared/types/mv";

import { useMvFavoritesStore } from "./mvFavorites";

const mvApi = {
  listFavorites: vi.fn(),
  addFavorite: vi.fn(),
  removeFavorite: vi.fn(),
};

/** 构造 MV 信息 */
const info = (vid: string, source: MvInfo["source"] = "qqmusic"): MvInfo => ({
  source,
  vid,
  title: `MV-${vid}`,
  artists: [{ name: "歌手" }],
});

/** 构造收藏记录 */
const record = (vid: string, source: MvInfo["source"] = "qqmusic"): MvFavorite => ({
  ...info(vid, source),
  createdAt: 1000,
});

/** 构造收藏引用 */
const ref = (vid: string, source: MvReference["source"] = "qqmusic"): MvReference => ({
  source,
  vid,
});

/** 等待若干微任务，让进入 await 前的同步段先执行 */
const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve());

describe("mvFavorites store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    Object.defineProperty(window, "api", {
      configurable: true,
      value: { mv: { ...mvApi } },
    });
    mvApi.listFavorites.mockReset().mockResolvedValue([]);
    mvApi.addFavorite
      .mockReset()
      .mockImplementation(async (input: MvInfo) => record(input.vid, input.source));
    mvApi.removeFavorite.mockReset().mockResolvedValue(undefined);
  });

  it("并发 load 复用同一请求且成功后填充列表", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1")]);
    const store = useMvFavoritesStore();
    await Promise.all([store.load(), store.load(), store.load()]);
    expect(mvApi.listFavorites).toHaveBeenCalledTimes(1);
    expect(store.initialized).toBe(true);
    expect(store.loading).toBe(false);
    expect(store.favorites.map((item) => item.vid)).toEqual(["v1"]);
  });

  it("load 失败抛出且保持未初始化可重试", async () => {
    mvApi.listFavorites.mockRejectedValueOnce(new Error("ipc down"));
    const store = useMvFavoritesStore();
    await expect(store.load()).rejects.toThrow("ipc down");
    expect(store.initialized).toBe(false);
    mvApi.listFavorites.mockResolvedValue([]);
    await store.load();
    expect(store.initialized).toBe(true);
  });

  it("add 写成功后插入列表头部并置为已收藏", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1")]);
    const store = useMvFavoritesStore();
    await store.load();
    const created = await store.add(info("v2"));
    expect(created?.vid).toBe("v2");
    expect(mvApi.addFavorite).toHaveBeenCalledTimes(1);
    expect(store.favorites.map((item) => item.vid)).toEqual(["v2", "v1"]);
    expect(store.isFavorite(ref("v2"))).toBe(true);
  });

  it("同 vid 不同平台互不去重，各自收藏成功", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1")]);
    const store = useMvFavoritesStore();
    await store.load();
    await store.add(info("v1", "netease"));
    expect(mvApi.addFavorite).toHaveBeenCalledTimes(1);
    expect(store.isFavorite(ref("v1", "qqmusic"))).toBe(true);
    expect(store.isFavorite(ref("v1", "netease"))).toBe(true);
    expect(store.favorites.map((item) => `${item.source}:${item.vid}`)).toEqual([
      "netease:v1",
      "qqmusic:v1",
    ]);
  });

  it("已收藏（同平台同 vid）时 add 不发请求返回 null", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1")]);
    const store = useMvFavoritesStore();
    await store.load();
    const result = await store.add(info("v1"));
    expect(result).toBeNull();
    expect(mvApi.addFavorite).not.toHaveBeenCalled();
  });

  it("未初始化时 add 先等待 load 再按复合键去重", async () => {
    mvApi.listFavorites.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve([record("v1")]), 0)),
    );
    const store = useMvFavoritesStore();
    const [, result] = await Promise.all([store.load(), store.add(info("v1"))]);
    expect(result).toBeNull();
    expect(mvApi.addFavorite).not.toHaveBeenCalled();
    expect(store.favorites.map((item) => item.vid)).toEqual(["v1"]);
  });

  it("remove 按引用写成功后从列表移除；未收藏时不发请求", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1"), record("v2", "kugou")]);
    const store = useMvFavoritesStore();
    await store.load();
    await store.remove(ref("v1"));
    expect(mvApi.removeFavorite).toHaveBeenCalledWith(ref("v1"));
    expect(store.favorites.map((item) => item.vid)).toEqual(["v2"]);
    mvApi.removeFavorite.mockClear();
    await store.remove(ref("v1"));
    expect(mvApi.removeFavorite).not.toHaveBeenCalled();
    // 同 vid 其他平台仍可独立删除
    await store.remove(ref("v2", "kugou"));
    expect(mvApi.removeFavorite).toHaveBeenCalledWith(ref("v2", "kugou"));
    expect(store.favorites).toEqual([]);
  });

  it("remove 不接受仅 vid 字符串，引用才可删除", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1")]);
    const store = useMvFavoritesStore();
    await store.load();
    await store.remove(ref("v1", "netease"));
    expect(mvApi.removeFavorite).not.toHaveBeenCalled();
    expect(store.favorites.map((item) => item.vid)).toEqual(["v1"]);
  });

  it("在途刷新 load 的过期快照不回滚刚完成的写入", async () => {
    mvApi.listFavorites.mockResolvedValueOnce([record("v1")]);
    const store = useMvFavoritesStore();
    await store.load();
    const deferredList = Promise.withResolvers<MvFavorite[]>();
    mvApi.listFavorites.mockImplementation(() => deferredList.promise);
    const refreshing = store.load();
    await flushMicrotasks();
    await store.add(info("v9"));
    deferredList.resolve([record("v1")]);
    await refreshing;
    expect(store.favorites.some((item) => item.vid === "v9")).toBe(true);
    expect(store.isFavorite(ref("v9"))).toBe(true);
  });

  it("remove 失败抛出并保持原列表", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1")]);
    const store = useMvFavoritesStore();
    await store.load();
    mvApi.removeFavorite.mockRejectedValueOnce(new Error("write failed"));
    await expect(store.remove(ref("v1"))).rejects.toThrow("write failed");
    expect(store.favorites.map((item) => item.vid)).toEqual(["v1"]);
    expect(store.isFavorite(ref("v1"))).toBe(true);
  });

  it("isFavorite 仅认引用：同 vid 不同源必为 false", async () => {
    mvApi.listFavorites.mockResolvedValue([record("v1", "migu")]);
    const store = useMvFavoritesStore();
    await store.load();
    expect(store.isFavorite(ref("v1", "migu"))).toBe(true);
    expect(store.isFavorite(ref("v1", "qqmusic"))).toBe(false);
    expect(store.isFavorite(ref("v1", "netease"))).toBe(false);
  });
});
