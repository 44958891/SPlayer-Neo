import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchDiscoveryPlaylistPool, fetchNeteaseCategoryPlaylists } from "./netease";
import { netease } from "@/apis/netease";

vi.mock("@/apis/netease", () => ({
  netease: { personalized: vi.fn(), top_playlist: vi.fn() },
}));

vi.mock("@/utils/format/netease", () => ({
  songsToTracks: vi.fn(),
  withPicSize: (url?: string) => url,
  toPlaylist: vi.fn(),
  toArtist: vi.fn(),
}));

vi.mock("@/utils/format/coverItem", () => ({
  playlistToCoverItem: vi.fn(),
  artistToCoverItem: vi.fn(),
}));

const personalizedMock = vi.mocked(netease.personalized);
const topPlaylistMock = vi.mocked(netease.top_playlist);

beforeEach(() => {
  personalizedMock.mockReset();
  topPlaylistMock.mockReset();
});

describe("fetchDiscoveryPlaylistPool", () => {
  it("默认拉取 60 条候选并映射为封面卡片", async () => {
    personalizedMock.mockResolvedValue({
      result: [
        {
          id: 1,
          name: "华语流行精选",
          picUrl: "http://p/1",
          copywriter: "编辑推荐",
          trackCount: 20,
        },
        { id: 2, name: "深夜睡眠", picUrl: "http://p/2", trackCount: 30 },
      ],
    } as never);
    const pool = await fetchDiscoveryPlaylistPool();
    expect(personalizedMock).toHaveBeenCalledWith({ limit: 60 });
    expect(pool).toEqual([
      { id: "1", title: "华语流行精选", cover: "http://p/1", subtitle: "编辑推荐", trackCount: 20 },
      { id: "2", title: "深夜睡眠", cover: "http://p/2", subtitle: undefined, trackCount: 30 },
    ]);
  });

  it("支持自定义拉取数量", async () => {
    personalizedMock.mockResolvedValue({ result: [] } as never);
    await fetchDiscoveryPlaylistPool(30);
    expect(personalizedMock).toHaveBeenCalledWith({ limit: 30 });
  });

  it("过滤雷达类个性化歌单", async () => {
    personalizedMock.mockResolvedValue({
      result: [
        { id: 1, name: "私人雷达", picUrl: "http://p/r", trackCount: 1 },
        { id: 2, name: "经典老歌", picUrl: "http://p/2", trackCount: 2 },
      ],
    } as never);
    const pool = await fetchDiscoveryPlaylistPool();
    expect(pool.map((item) => item.id)).toEqual(["2"]);
  });

  it("接口返回空结果时得到空池", async () => {
    personalizedMock.mockResolvedValue({} as never);
    expect(await fetchDiscoveryPlaylistPool()).toEqual([]);
  });

  it("接口失败时错误向上传播", async () => {
    personalizedMock.mockRejectedValue(new Error("network"));
    await expect(fetchDiscoveryPlaylistPool()).rejects.toThrow("network");
  });
});

describe("fetchNeteaseCategoryPlaylists", () => {
  it("按 cat / offset 请求官方分类页并映射为封面卡片", async () => {
    topPlaylistMock.mockResolvedValue({
      playlists: [
        {
          id: 11,
          name: "华语摇滚编年史",
          coverImgUrl: "http://p/11",
          trackCount: 80,
          creator: { nickname: "摇滚编辑部" },
        },
        { id: 12, name: "欧美摇滚精选", coverImgUrl: "http://p/12", trackCount: 60 },
      ],
      total: 2005,
    } as never);
    const { items, total } = await fetchNeteaseCategoryPlaylists("摇滚", 30, 30);
    expect(topPlaylistMock).toHaveBeenCalledWith({
      cat: "摇滚",
      order: "hot",
      limit: 30,
      offset: 30,
    });
    expect(total).toBe(2005);
    expect(items).toEqual([
      {
        id: "11",
        title: "华语摇滚编年史",
        cover: "http://p/11",
        subtitle: "摇滚编辑部",
        trackCount: 80,
      },
      {
        id: "12",
        title: "欧美摇滚精选",
        cover: "http://p/12",
        subtitle: undefined,
        trackCount: 60,
      },
    ]);
  });

  it("空响应得到空列表且 total 未定义", async () => {
    topPlaylistMock.mockResolvedValue({} as never);
    const { items, total } = await fetchNeteaseCategoryPlaylists("爵士", 30, 0);
    expect(items).toEqual([]);
    expect(total).toBeUndefined();
  });

  it("接口失败时错误向上传播", async () => {
    topPlaylistMock.mockRejectedValue(new Error("network"));
    await expect(fetchNeteaseCategoryPlaylists("古典", 30, 0)).rejects.toThrow("network");
  });
});
