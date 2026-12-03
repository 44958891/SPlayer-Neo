import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KGSong } from "../core/types";
import { kgGatewayRequest, kgRequest } from "../core/request";
import playlist from "./playlist";

vi.mock("../core/request", () => ({ kgRequest: vi.fn(), kgGatewayRequest: vi.fn() }));
vi.mock("@main/store", () => ({ store: { get: vi.fn() } }));

interface RawSong {
  hash: string;
  filename: string;
  album_id?: string | number;
  album_name?: string;
  album_audio_id?: number;
  duration?: number;
  filesize?: number;
  "320hash"?: string;
  "320filesize"?: number;
}

/**
 * 模拟公开歌单接口，保留真实歌曲列表的专辑字段缺失形态
 * @param songs - 接口返回的歌曲
 */
const mockPlaylist = (songs: RawSong[]): void => {
  vi.mocked(kgRequest).mockImplementation(async (url) =>
    url.includes("/special/info")
      ? {
          data: {
            specialid: 123,
            specialname: "怀念神仙打架的年代，华语金曲一百首，00-09年代",
            songcount: 95,
            imgurl: "http://img.example/{size}/playlist.jpg",
          },
        }
      : { data: { info: songs, total: 95 } },
  );
};

/**
 * 加载模拟歌单并约束返回结构
 * @returns 标准化后的歌单歌曲
 */
const loadPlaylist = async (): Promise<{ total: number; songs: KGSong[] }> =>
  (await playlist({ id: "123" })) as { total: number; songs: KGSong[] };

beforeEach(() => {
  vi.mocked(kgRequest).mockReset();
  vi.mocked(kgGatewayRequest).mockReset();
});

describe("酷狗歌单专辑补全", () => {
  it("按真实专辑 ID 批量补名，保留顺序与歌曲信息", async () => {
    mockPlaylist([
      {
        hash: "first-hash",
        filename: "刀郎 - 2002年的第一场雪",
        album_id: "100",
        album_audio_id: 1001,
        duration: 268,
        filesize: 1000,
        "320hash": "high-hash",
        "320filesize": 2000,
      },
      { hash: "second-hash", filename: "歌手 - 第二首", album_id: 200 },
      { hash: "third-hash", filename: "歌手 - 第三首", album_id: 100 },
      { hash: "known-hash", filename: "歌手 - 已知曲目", album_id: 300, album_name: "原专辑" },
    ]);
    vi.mocked(kgGatewayRequest).mockResolvedValue({
      data: [
        { album_id: 200, album_name: "另一张专辑" },
        { album_id: 100, album_name: "2002年的第一场雪 &amp; 纪念版" },
        { album_id: 300, album_name: "不应覆盖" },
      ],
    });

    const result = await loadPlaylist();
    expect(kgGatewayRequest).toHaveBeenCalledExactlyOnceWith("/kmr/v2/albums", {
      method: "POST",
      data: { data: [{ album_id: "100" }, { album_id: "200" }], fields: "album_id,album_name" },
      headers: { "x-router": "openapi.kugou.com", "kg-tid": "255" },
    });
    expect(result.total).toBe(95);
    expect(result.songs.map((track) => track.hash)).toEqual([
      "first-hash",
      "second-hash",
      "third-hash",
      "known-hash",
    ]);
    expect(result.songs.map((track) => track.album)).toEqual([
      "2002年的第一场雪 & 纪念版",
      "另一张专辑",
      "2002年的第一场雪 & 纪念版",
      "原专辑",
    ]);
    expect(result.songs[0]).toMatchObject({
      name: "2002年的第一场雪",
      albumAudioId: 1001,
      artists: [{ name: "刀郎" }],
      album: "2002年的第一场雪 & 纪念版",
      albumId: "100",
      duration: 268000,
      sizes: { "320k": 2000 },
      hashes: { "320k": "high-hash" },
    });
  });

  it("没有有效专辑 ID 时不补造专辑，也不发详情请求", async () => {
    mockPlaylist([
      { hash: "a", filename: "刀郎 - 2002年的第一场雪" },
      { hash: "b", filename: "歌手 - 第二首", album_id: 0 },
      { hash: "c", filename: "歌手 - 第三首", album_id: "0" },
    ]);
    const result = await loadPlaylist();
    expect(kgGatewayRequest).not.toHaveBeenCalled();
    expect(result.songs.every((track) => track.album === "")).toBe(true);
  });

  it("详情缺字段或返回不匹配的专辑时保持未知，不按响应位置错配", async () => {
    mockPlaylist([
      { hash: "a", filename: "歌手 - 歌曲A", album_id: 100 },
      { hash: "b", filename: "歌手 - 歌曲B", album_id: 200 },
    ]);
    vi.mocked(kgGatewayRequest).mockResolvedValue({
      data: [
        { album_id: 999, album_name: "无关专辑" },
        { album_name: "没有 ID" },
        { album_id: 100 },
        { album_id: 200, album_name: "   " },
      ],
    });
    const result = await loadPlaylist();
    expect(result.songs.every((track) => track.album === "")).toBe(true);
  });

  it("补全失败仍返回原歌单及已有专辑，不使用歌名兜底", async () => {
    mockPlaylist([
      { hash: "a", filename: "刀郎 - 2002年的第一场雪", album_id: 100 },
      { hash: "b", filename: "歌手 - 已知曲目", album_id: 200, album_name: "真实专辑" },
    ]);
    vi.mocked(kgGatewayRequest).mockRejectedValue(new Error("mock gateway unavailable"));
    const result = await loadPlaylist();
    expect(result.songs).toHaveLength(2);
    expect(result.songs[0].album).toBe("");
    expect(result.songs[1]).toMatchObject({ albumId: 200, album: "真实专辑" });
  });

  it("已有完整专辑字段时跳过补全", async () => {
    mockPlaylist([{ hash: "a", filename: "歌手 - 歌曲", album_id: 100, album_name: "真实专辑" }]);
    await playlist({ id: "123" });
    expect(kgGatewayRequest).not.toHaveBeenCalled();
  });

  it("每批不超过50个唯一专辑、最多两批并发，单批失败不影响其他批次", async () => {
    mockPlaylist(
      Array.from({ length: 205 }, (_, i) => ({
        hash: String(i),
        filename: "歌手 - 歌曲" + i,
        album_id: i + 1,
      })),
    );
    let active = 0;
    let peak = 0;
    const batchSizes: number[] = [];
    vi.mocked(kgGatewayRequest).mockImplementation(async (_path, options) => {
      const data = options?.data as { data: Array<{ album_id: string }> };
      batchSizes.push(data.data.length);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active--;
      if (data.data[0].album_id === "51") throw new Error("mock failed batch");
      return { data: data.data.map((item) => ({ ...item, album_name: "专辑" + item.album_id })) };
    });
    const result = (await playlist({ id: "123" })) as { songs: KGSong[] };
    expect(batchSizes).toEqual([50, 50, 50, 50, 5]);
    expect(peak).toBe(2);
    expect(result.songs).toHaveLength(205);
    expect(result.songs[0].album).toBe("专辑1");
    expect(result.songs[50].album).toBe("");
    expect(result.songs[204].album).toBe("专辑205");
  });
});
