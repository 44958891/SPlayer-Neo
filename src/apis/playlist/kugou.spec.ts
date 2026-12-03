import { beforeEach, describe, expect, it, vi } from "vitest";
import { kugou } from "@/apis/kugou";
import { fetchKugouPlaylist } from "./kugou";

vi.mock("@/apis/kugou", () => ({ kugou: { playlist: vi.fn() } }));

beforeEach(() => {
  vi.mocked(kugou.playlist).mockReset();
});

describe("酷狗歌单专辑渲染转换", () => {
  it("将主进程返回的真实专辑 ID 和名称传到 Track，不丢失歌曲字段", async () => {
    vi.mocked(kugou.playlist).mockResolvedValue({
      code: 200,
      id: "6018291",
      name: "怀念神仙打架的年代，华语金曲一百首，00-09年代",
      total: 95,
      songs: [
        {
          id: "audio-1",
          hash: "first-hash",
          albumAudioId: 1001,
          name: "2002年的第一场雪",
          artist: "刀郎",
          artists: [{ id: 1, name: "刀郎" }],
          albumId: "100",
          album: "真实专辑",
          duration: 268000,
          interval: 268,
          sizes: { "320k": 2000 },
        },
      ],
    });
    const result = await fetchKugouPlaylist("6018291", "兜底歌单");
    expect(kugou.playlist).toHaveBeenCalledExactlyOnceWith({ id: "6018291" });
    expect(result.playlist.trackCount).toBe(95);
    expect(result.tracks[0]).toMatchObject({
      id: "first-hash",
      extId: "1001",
      source: "kugou",
      title: "2002年的第一场雪",
      artists: [{ id: "1", name: "刀郎" }],
      album: { id: "100", name: "真实专辑" },
      duration: 268000,
      fileSize: 2000,
      quality: { bitRate: 320000 },
    });
  });

  it("主进程仍缺专辑名称时保留未知，不以歌名或文件名替代", async () => {
    vi.mocked(kugou.playlist).mockResolvedValue({
      code: 200,
      songs: [
        {
          id: "1",
          hash: "hash",
          name: "歌曲名",
          artist: "歌手",
          albumId: "100",
          album: "",
          duration: 1000,
        },
      ],
    });
    const result = await fetchKugouPlaylist("123", "歌单");
    expect(result.tracks[0].album).toBeUndefined();
  });
});
