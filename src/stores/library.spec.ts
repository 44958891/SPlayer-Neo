import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { watch } from "vue";
import { ErrorCode } from "@shared/types/errors";
import type { ArtistAvatarRecord } from "@shared/types/artistAvatar";

const mocks = vi.hoisted(() => ({
  addScanDir: vi.fn(),
  removeScanDir: vi.fn(),
  getArtists: vi.fn(),
  lookup: vi.fn(),
  setItem: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("localforage", () => ({
  default: { createInstance: () => ({ setItem: mocks.setItem }) },
}));
import { useLibraryStore } from "./library";

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  Object.assign(window, {
    api: {
      library: {
        addScanDir: mocks.addScanDir,
        removeScanDir: mocks.removeScanDir,
        getArtists: mocks.getArtists,
        artistAvatarLookup: mocks.lookup,
      },
    },
  });
});

describe("曲库扫描目录", () => {
  it("添加成功时同步到本地列表且不触发移除", async () => {
    mocks.addScanDir.mockResolvedValue({ success: true, data: "C:/music" });
    const store = useLibraryStore();
    const res = await store.addScanDir();
    expect(res.success).toBe(true);
    expect(store.scanDirs).toContain("C:/music");
    expect(mocks.removeScanDir).not.toHaveBeenCalled();
  });

  it("嵌套目录被主进程拒绝时列表不变且不调用移除", async () => {
    mocks.addScanDir.mockResolvedValue({
      success: false,
      error: ErrorCode.SCAN_DIR_NESTED,
    });
    const store = useLibraryStore();
    store.scanDirs = ["C:/music"];
    const res = await store.addScanDir();
    expect(res.success).toBe(false);
    expect(res.error).toBe(ErrorCode.SCAN_DIR_NESTED);
    expect(store.scanDirs).toEqual(["C:/music"]);
    expect(mocks.removeScanDir).not.toHaveBeenCalled();
  });
});

describe("头像记录批量应用", () => {
  /** 构造主进程推送的头像记录 */
  const avatarRecord = (
    overrides: Partial<ArtistAvatarRecord> & { key: string },
  ): ArtistAvatarRecord => ({
    name: overrides.key,
    status: "ready",
    locked: false,
    updatedAt: 1,
    revision: 1,
    ...overrides,
  });

  /** 统计 shallowRef 替换次数（同步 watch 逐次计数） */
  const countReplacements = (store: ReturnType<typeof useLibraryStore>): { count(): number } => {
    let triggers = 0;
    watch(
      () => store.artistAvatarRecords,
      () => {
        triggers += 1;
      },
      { flush: "sync" },
    );
    return { count: () => triggers };
  };

  it("批量写入一次替换 shallowRef，全部记录落库", () => {
    const store = useLibraryStore();
    const counter = countReplacements(store);
    store.applyArtistAvatarRecords(
      Array.from({ length: 50 }, (_, i) => avatarRecord({ key: `a-${i}` })),
    );
    expect(counter.count()).toBe(1);
    expect(Object.keys(store.artistAvatarRecords)).toHaveLength(50);
    expect(store.getArtistAvatarRecord("a-7")?.revision).toBe(1);
  });

  it("空批量与全部被拒不触发替换", () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(avatarRecord({ key: "a", revision: 3 }));
    const counter = countReplacements(store);
    store.applyArtistAvatarRecords([]);
    store.applyArtistAvatarRecords({});
    store.applyArtistAvatarRecords({ a: avatarRecord({ key: "a", revision: 2 }) });
    expect(counter.count()).toBe(0);
    expect(store.getArtistAvatarRecord("a")?.revision).toBe(3);
  });

  it("批量逐 key 裁决与单条一致：旧代次与同代次 ready→pending 被拒", () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(avatarRecord({ key: "a", status: "ready", revision: 3 }));
    const counter = countReplacements(store);
    store.applyArtistAvatarRecords([
      avatarRecord({ key: "a", status: "pending", revision: 3 }),
      avatarRecord({ key: "a", revision: 2 }),
      avatarRecord({ key: "a", revision: 4, avatar: "artist-avatar://new.jpg" }),
    ]);
    const final = store.getArtistAvatarRecord("a");
    expect(final?.revision).toBe(4);
    expect(final?.status).toBe("ready");
    expect(final?.avatar).toBe("artist-avatar://new.jpg");
    expect(counter.count()).toBe(1);
  });

  it("批量不回退事件迟到的新记录，更高代次仍权威覆盖", () => {
    const store = useLibraryStore();
    store.applyArtistAvatarRecord(
      avatarRecord({ key: "a", locked: true, revision: 5, avatar: "artist-avatar://manual.jpg" }),
    );
    // lookup 旧快照不得覆盖迟到的手动结果
    store.applyArtistAvatarRecords({
      a: avatarRecord({ key: "a", revision: 4, avatar: "artist-avatar://auto.jpg" }),
    });
    expect(store.getArtistAvatarRecord("a")?.avatar).toBe("artist-avatar://manual.jpg");
    expect(store.getArtistAvatarRecord("a")?.locked).toBe(true);
    // backend 更高代次照常生效
    store.applyArtistAvatarRecords({
      a: avatarRecord({ key: "a", revision: 6, avatar: "artist-avatar://next.jpg" }),
    });
    expect(store.getArtistAvatarRecord("a")?.avatar).toBe("artist-avatar://next.jpg");
    expect(store.getArtistAvatarRecord("a")?.locked).toBe(false);
  });

  it("lookupArtistAvatars 走批量路径一次替换", async () => {
    const names = ["陈林", "王五", "赵六"];
    mocks.getArtists.mockResolvedValue({
      success: true,
      data: names.map((name) => ({ name, trackCount: 1 })),
    });
    mocks.lookup.mockResolvedValue({
      success: true,
      data: Object.fromEntries(
        names.map((name, i) => [
          name.trim().toLowerCase(),
          avatarRecord({
            key: name.trim().toLowerCase(),
            revision: i + 1,
            avatar: `artist-avatar://${name}.jpg`,
          }),
        ]),
      ),
    });
    const store = useLibraryStore();
    const counter = countReplacements(store);
    await store.lookupArtistAvatars();
    expect(counter.count()).toBe(1);
    expect(Object.keys(store.artistAvatarRecords)).toHaveLength(3);
    expect(store.getArtistAvatar("陈林")).toBeDefined();
  });
});
