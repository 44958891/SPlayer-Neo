// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../core/request", () => ({ kgGatewayRequest: mocks.request }));
vi.mock("../core/crypto", () => ({ signParamsKey: () => "test" }));
vi.mock("../core/config", () => ({
  decodeName: (value: string) => value,
  fillCover: (value?: string) => value ?? "",
}));
import artist from "./artist";

beforeEach(() => {
  mocks.request
    .mockReset()
    .mockImplementation(async (url: string, options: { data?: { page?: number } }) => {
      if (url === "/kmr/v3/author")
        return { data: { author_id: "12345", author_name: "Artist", album_count: 51 } };
      const page = options.data?.page ?? 1;
      if (url.includes("audio_group"))
        return {
          total: 51,
          data: Array.from({ length: page === 1 ? 50 : 1 }, (_, i) => ({
            audio_id: (page - 1) * 50 + i + 1,
            audio_name: "Song",
            hash: `hash-${page}-${i}`,
            timelength: 200000,
          })),
        };
      return {
        total: 51,
        data: Array.from({ length: page === 1 ? 50 : 1 }, (_, i) => ({
          album_id: (page - 1) * 50 + i + 1,
          album_name: "Album",
        })),
      };
    });
});

describe("酷狗歌手分页", () => {
  it("第二页透传页码并停止多余详情请求，真实末页关闭续载", async () => {
    const first = (await artist({ id: "12345" })) as {
      songs: unknown[];
      songsMore: boolean;
      albumsMore: boolean;
    };
    expect(first.songs).toHaveLength(50);
    expect(first.songsMore).toBe(true);
    const second = (await artist({ id: "12345", page: 2 })) as {
      songs: unknown[];
      albums: unknown[];
      songsMore: boolean;
      albumsMore: boolean;
    };
    expect(second.songs).toHaveLength(1);
    expect(second.albums).toHaveLength(1);
    expect(second.songsMore).toBe(false);
    expect(second.albumsMore).toBe(false);
    expect(mocks.request.mock.calls.filter(([url]) => url === "/kmr/v3/author")).toHaveLength(1);
    expect(mocks.request.mock.calls.filter(([, opts]) => opts.data?.page === 2)).toHaveLength(2);
  });
  it("超出页数上限明确失败，不能反复请求最后一页", async () => {
    await expect(artist({ id: "12345", page: 201 })).rejects.toThrow("page limit");
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
