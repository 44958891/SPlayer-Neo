// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  fetch: vi.fn().mockResolvedValue(new Response("image")),
  handle: vi.fn(),
  register: vi.fn(),
  partitionHandle: vi.fn(),
}));
vi.mock("electron", () => ({
  net: { fetch: mocks.fetch },
  protocol: { handle: mocks.handle, registerSchemesAsPrivileged: mocks.register },
  session: { fromPartition: () => ({ protocol: { handle: mocks.partitionHandle } }) },
}));
vi.mock("./config", () => ({
  getAppCacheDir: () => "D:/test/cache",
  getArtistAvatarDir: () => "D:/test/data/artist-avatars",
}));
import {
  artistAvatarHandler,
  registerCacheScheme,
  handleCacheProtocol,
  handleCacheProtocolOnPartition,
} from "./protocol";

beforeEach(() => vi.clearAllMocks());
it("默认和主分区都注册独立头像协议", () => {
  registerCacheScheme();
  expect(mocks.register.mock.calls[0][0]).toEqual(
    expect.arrayContaining([expect.objectContaining({ scheme: "artist-avatar" })]),
  );
  handleCacheProtocol();
  handleCacheProtocolOnPartition("persist:main");
  expect(mocks.handle).toHaveBeenCalledWith("artist-avatar", artistAvatarHandler);
  expect(mocks.partitionHandle).toHaveBeenCalledWith("artist-avatar", artistAvatarHandler);
});
it("QQ 身份大小写位于路径，完整保留，且读取独立持久目录", async () => {
  await artistAvatarHandler(
    new Request("artist-avatar://image/qqmusic-0025NhlN2yWrP4-0123456789abcdef.jpg"),
  );
  expect(mocks.fetch).toHaveBeenCalledWith(
    expect.stringContaining("/artist-avatars/qqmusic-0025NhlN2yWrP4-0123456789abcdef.jpg"),
  );
});
it.each([
  "artist-avatar://other/netease-1-0123456789abcdef.jpg",
  "artist-avatar://image/%2e%2e%2fsettings.json",
  "artist-avatar://image/%ZZ",
  "artist-avatar://image/qqmusic-abc-0123456789abcdef.jpg/extra",
  "artist-avatar://image/../../settings.json",
])("非法图片路径不读取任何文件 %s", async (url) => {
  const response = await artistAvatarHandler(new Request(url));
  expect(response.status).toBeGreaterThanOrEqual(400);
  expect(mocks.fetch).not.toHaveBeenCalled();
});
