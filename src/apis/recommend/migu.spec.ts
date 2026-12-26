import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMiguDiscoverPlaylists } from "./migu";

const mocks = vi.hoisted(() => ({ discover: vi.fn() }));
vi.mock("@/apis/migu", () => ({ migu: { playlist_discover: mocks.discover } }));

beforeEach(() => vi.resetAllMocks());

describe("咪咕发现归一化响应", () => {
  it("消费主进程 list/total 响应，无业务 code 字段也正常渲染真实来源", async () => {
    mocks.discover.mockResolvedValue({
      list: [
        { id: "real-id", title: "编辑精选", cover: "cover", section: "编辑推荐", subtitle: "" },
      ],
      total: 1,
    });
    const items = await fetchMiguDiscoverPlaylists({ topic: "华语", limit: 30, page: 1 });
    expect(items).toEqual([
      expect.objectContaining({ id: "real-id", title: "编辑精选", source: "migu" }),
    ]);
    expect(mocks.discover).toHaveBeenCalledWith({});
  });

  it("未知响应格式明确失败，空的合法列表保持为空", async () => {
    mocks.discover.mockResolvedValueOnce({ code: "403" });
    await expect(fetchMiguDiscoverPlaylists()).rejects.toThrow("返回格式无效");
    mocks.discover.mockResolvedValueOnce({ list: [], total: 0 });
    await expect(fetchMiguDiscoverPlaylists()).resolves.toEqual([]);
  });

  it("strict 模式无匹配返回空而不回退全池，避免无关歌单冒充", async () => {
    mocks.discover.mockResolvedValue({
      list: [
        { id: "a", title: "华语民谣，诗酒如歌", cover: "c", section: "编辑推荐", subtitle: "" },
        { id: "b", title: "深夜助眠", cover: "c", section: "场景歌单", subtitle: "" },
      ],
      total: 2,
    });
    await expect(
      fetchMiguDiscoverPlaylists({ topic: "摇滚", limit: 30, page: 1, strict: true }),
    ).resolves.toEqual([]);
    // 非严格模式保持原回退全池行为
    const fallback = await fetchMiguDiscoverPlaylists({ topic: "摇滚", limit: 30, page: 1 });
    expect(fallback).toHaveLength(2);
  });

  it("strict 模式标题或区块命中时正常返回命中子集", async () => {
    mocks.discover.mockResolvedValue({
      list: [
        { id: "a", title: "华语民谣，诗酒如歌", cover: "c", section: "编辑推荐", subtitle: "" },
        { id: "b", title: "深夜助眠", cover: "c", section: "场景歌单", subtitle: "" },
        { id: "c", title: "轻弹一首别离", cover: "c", section: "国风流行", subtitle: "" },
      ],
      total: 3,
    });
    const items = await fetchMiguDiscoverPlaylists({
      topic: "民谣",
      limit: 30,
      page: 1,
      strict: true,
    });
    expect(items.map((item) => item.id)).toEqual(["a"]);
    const popItems = await fetchMiguDiscoverPlaylists({
      topic: "流行",
      limit: 30,
      page: 1,
      strict: true,
    });
    expect(popItems.map((item) => item.id)).toEqual(["c"]);
  });
});
