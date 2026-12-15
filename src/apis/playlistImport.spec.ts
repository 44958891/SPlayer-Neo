import { describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ migu: vi.fn() }));
vi.mock("./playlist/netease", () => ({}));
vi.mock("./playlist/qqmusic", () => ({}));
vi.mock("./playlist/kugou", () => ({}));
vi.mock("./playlist/kuwo", () => ({}));
vi.mock("./playlist/migu", () => ({ fetchMiguPlaylist: mocks.migu }));
import { parsePlaylistLink, fetchRemotePlaylist } from "./playlistImport";
import { getCollectionShareUrl } from "@/utils/format/shareUrl";

describe("歌单导入平台兼容", () => {
  it("QQ 自己生成的分享链接和旧链接均可解析", () => {
    const url = getCollectionShareUrl({
      id: "123456",
      source: "qqmusic",
      type: "playlist",
      title: "test",
      tracks: [],
    });
    expect(parsePlaylistLink(url!, "netease")).toEqual({ platform: "qqmusic", id: "123456" });
    expect(parsePlaylistLink("https://y.qq.com/n/ryqq/playlist/123456", "netease")).toEqual({
      platform: "qqmusic",
      id: "123456",
    });
  });
  it("咪咕纯 ID 导入调用已支持的详情服务并透传失败", async () => {
    const parsed = parsePlaylistLink("123456", "migu")!;
    mocks.migu.mockResolvedValueOnce({ playlist: { id: "123456", name: "test" }, tracks: [] });
    await expect(fetchRemotePlaylist(parsed)).resolves.toMatchObject({
      playlist: { id: "123456" },
    });
    expect(mocks.migu).toHaveBeenCalledWith("123456", "导入的歌单");
    mocks.migu.mockRejectedValueOnce(new Error("incomplete"));
    await expect(fetchRemotePlaylist(parsed)).rejects.toThrow("incomplete");
  });
});
