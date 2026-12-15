import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  setItem: vi.fn().mockResolvedValue(undefined),
  deleteTracks: vi.fn(),
}));
vi.mock("localforage", () => ({
  default: { createInstance: () => ({ setItem: mocks.setItem }) },
}));
import { useLibraryStore } from "./library";

/** 构造删除状态测试曲目，不操作真实磁盘 */
const track = (id: string): Track => ({
  id,
  path: `C:/music/${id}.flac`,
  source: "local",
  title: id,
  artists: [],
  duration: 1000,
});

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  Object.assign(window, { api: { library: { deleteTracks: mocks.deleteTracks } } });
});

describe("音乐库删除结果一致性", () => {
  it("仅清理确认成功的文件，保留失败曲目和喜欢状态", async () => {
    const store = useLibraryStore();
    store.tracks = [track("ok"), track("locked")];
    store.toggleLike("ok");
    store.toggleLike("locked");
    mocks.deleteTracks.mockResolvedValue({
      success: true,
      data: {
        deleted: 1,
        failed: 1,
        deletedPaths: [track("ok").path],
        failedPaths: [track("locked").path],
      },
    });
    await store.deleteTracks([track("ok").path!, track("locked").path!]);
    expect(store.tracks.map((item) => item.id)).toEqual(["locked"]);
    expect(store.isLiked("locked")).toBe(true);
    expect(store.isLiked("ok")).toBe(false);
  });

  it("接口失败或未提供成功路径时不猜测删除结果", async () => {
    const store = useLibraryStore();
    store.tracks = [track("keep")];
    store.toggleLike("keep");
    mocks.deleteTracks.mockResolvedValue({ success: false });
    await store.deleteTracks([track("keep").path!]);
    expect(store.tracks).toHaveLength(1);
    expect(store.isLiked("keep")).toBe(true);
    mocks.deleteTracks.mockResolvedValue({ success: true, data: { deleted: 1, failed: 0 } });
    await store.deleteTracks([track("keep").path!]);
    expect(store.tracks).toHaveLength(1);
    expect(store.isLiked("keep")).toBe(true);
  });
});
