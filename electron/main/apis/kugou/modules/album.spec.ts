import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KGSong } from "../core/types";
import { kgGatewayRequest, kgRequest } from "../core/request";
import album from "./album";

vi.mock("../core/request", () => ({ kgRequest: vi.fn(), kgGatewayRequest: vi.fn() }));
vi.mock("@main/store", () => ({ store: { get: vi.fn() } }));

/**
 * 模拟专辑网关接口：详情与歌曲分两次调用
 * @param songs - 专辑歌曲原始条目
 */
const mockAlbum = (songs: unknown[]): void => {
  vi.mocked(kgGatewayRequest).mockImplementation(async (url) =>
    url.includes("/kmr/v2/albums")
      ? {
          data: [{ album_id: 456, album_name: "精选辑", publish_date: "2013-06-24", songcount: 2 }],
        }
      : { data: { songs, total: songs.length } },
  );
};

beforeEach(() => {
  vi.mocked(kgRequest).mockReset();
  vi.mocked(kgGatewayRequest).mockReset();
});

describe("酷狗专辑脏标识别", () => {
  it("专辑歌曲透传 explicit 并清理歌名，保留碟号/音轨/年份", async () => {
    mockAlbum([
      {
        base: { audio_id: 1, audio_name: "Lose Yourself", album_id: 456, album_audio_id: 11 },
        audio_info: { hash: "hash-a", hash_128: "hash-a", duration_320: 320000 },
        extend: { disc: 2, cdcd: 20 },
        trans_param: { songname_suffix: "(Explicit)" },
      },
      {
        base: { audio_id: 2, audio_name: "Everywhere (Live)", album_id: 456, album_audio_id: 12 },
        audio_info: { hash: "hash-b", hash_128: "hash-b", duration_320: 300000 },
        extend: { disc: 2, cdcd: 20 },
      },
    ]);

    const result = (await album({ id: "456" })) as { songs: KGSong[] };
    expect(result.songs[0]).toMatchObject({
      name: "Lose Yourself",
      explicit: true,
      disc: 2,
      track: 1,
      year: 2013,
    });
    expect(result.songs[1]).toMatchObject({
      name: "Everywhere (Live)",
      disc: 2,
      track: 2,
      year: 2013,
    });
    expect(result.songs[1].explicit).toBeUndefined();
  });
});
