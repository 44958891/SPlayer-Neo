import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearMatchCache } from "./matchCache";
import { getCommentSources, getMusicComments } from "./index";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  callNetease: vi.fn(),
  callQQMusic: vi.fn(),
  callKugou: vi.fn(),
  callKuwo: vi.fn(),
  callMigu: vi.fn(),
  listInfo: vi.fn<() => unknown[]>(() => []),
}));

vi.mock("@main/apis/netease", () => ({ callNetease: mocks.callNetease }));
vi.mock("@main/apis/qqmusic", () => ({ callQQMusic: mocks.callQQMusic }));
vi.mock("@main/apis/kugou", () => ({ callKugou: mocks.callKugou }));
vi.mock("@main/apis/kuwo", () => ({ callKuwo: mocks.callKuwo }));
vi.mock("@main/apis/migu", () => ({ callMigu: mocks.callMigu }));
vi.mock("@main/utils/logger", () => ({
  pluginLog: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/plugins/registry", () => ({
  pluginRegistry: { listInfo: mocks.listInfo, getRuntime: vi.fn(() => null) },
}));
vi.mock("@main/plugins/router", () => ({
  callMusicComment: vi.fn(),
  callMusicSearch: vi.fn(),
}));

const kwSearchBody = {
  code: 200,
  total: 1,
  songs: [{ id: "kw1", name: "Test Song", artist: "Singer", album: "Album", duration: 200000 }],
};
const mgSearchBody = {
  code: "000000",
  songResultData: {
    result: [
      {
        id: "mg1",
        name: "Test Song",
        singers: [{ name: "Singer" }],
        albums: [{ name: "Album" }],
      },
    ],
  },
};

/** 构造最小 Track 夹具 */
const makeTrack = (overrides: Partial<Track> = {}): Track =>
  ({
    id: "local-1",
    source: "local",
    title: "Test Song",
    artists: [{ name: "Singer" }],
    album: { name: "Album" },
    duration: 200000,
    ...overrides,
  }) as Track;

const kwCallCount = (name: string): number =>
  mocks.callKuwo.mock.calls.filter(([api]) => api === name).length;

beforeEach(() => {
  clearMatchCache();
  for (const fn of [
    mocks.callNetease,
    mocks.callQQMusic,
    mocks.callKugou,
    mocks.callKuwo,
    mocks.callMigu,
  ]) {
    fn.mockReset();
  }
  mocks.listInfo.mockReset();
  mocks.listInfo.mockReturnValue([]);
});

describe("builtin:kuwo 评论路由", () => {
  it("搜索匹配后请求 comment 并归一化返回", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) =>
      name === "search"
        ? kwSearchBody
        : { list: [{ id: "c1", userName: "u", text: "好" }], total: 1, page: 1, limit: 20 },
    );
    const page = await getMusicComments({
      sourceId: "builtin:kuwo",
      track: makeTrack(),
      type: "new",
      page: 1,
      limit: 20,
    });
    expect(mocks.callKuwo).toHaveBeenNthCalledWith(1, "search", {
      keywords: "Test Song Singer",
      type: 0,
      page: 1,
      limit: 20,
    });
    expect(mocks.callKuwo).toHaveBeenNthCalledWith(2, "comment", {
      id: "kw1",
      page: 1,
      limit: 20,
      type: "new",
    });
    expect(page.list).toHaveLength(1);
    expect(page.list[0].id).toBe("c1");
    expect(page.reason).toBeUndefined();
  });

  it("翻页复用匹配缓存，不重复搜索", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) =>
      name === "search"
        ? kwSearchBody
        : { list: [{ id: "c1", userName: "u", text: "好" }], total: 30, page: 1, limit: 20 },
    );
    const args = { sourceId: "builtin:kuwo", track: makeTrack(), type: "new" as const, limit: 20 };
    await getMusicComments({ ...args, page: 1 });
    await getMusicComments({ ...args, page: 2 });
    expect(kwCallCount("search")).toBe(1);
    expect(kwCallCount("comment")).toBe(2);
    expect(mocks.callKuwo).toHaveBeenLastCalledWith("comment", {
      id: "kw1",
      page: 2,
      limit: 20,
      type: "new",
    });
  });

  it("无匹配返回 reason no_match，且空结果同样进缓存", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) =>
      name === "search" ? { code: 200, total: 0, songs: [] } : {},
    );
    const args = {
      sourceId: "builtin:kuwo",
      track: makeTrack(),
      type: "new" as const,
      page: 1,
      limit: 20,
    };
    const page = await getMusicComments(args);
    expect(page.list).toEqual([]);
    expect(page.reason).toBe("no_match");
    expect(kwCallCount("comment")).toBe(0);
    await getMusicComments(args);
    expect(kwCallCount("search")).toBe(1);
  });

  it("kuwo 本源曲目直接用 track.id，不做搜索", async () => {
    mocks.callKuwo.mockImplementation(async () => ({ list: [], total: 0, page: 1, limit: 20 }));
    await getMusicComments({
      sourceId: "builtin:kuwo",
      track: makeTrack({ id: "kw9", source: "kuwo" }),
      type: "new",
      page: 1,
      limit: 20,
    });
    expect(kwCallCount("search")).toBe(0);
    expect(mocks.callKuwo).toHaveBeenCalledWith("comment", {
      id: "kw9",
      page: 1,
      limit: 20,
      type: "new",
    });
  });

  it("limit 超上限收窄到 50", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) =>
      name === "search" ? kwSearchBody : { list: [], total: 0, page: 1 },
    );
    await getMusicComments({
      sourceId: "builtin:kuwo",
      track: makeTrack(),
      type: "new",
      page: 1,
      limit: 999,
    });
    expect(mocks.callKuwo).toHaveBeenNthCalledWith(
      2,
      "comment",
      expect.objectContaining({ limit: 50 }),
    );
  });

  it("query.cursor 透传给 comment 调用", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) =>
      name === "search"
        ? kwSearchBody
        : { list: [{ id: "c2", userName: "u", text: "赞" }], total: 30, page: 2, limit: 20 },
    );
    await getMusicComments({
      sourceId: "builtin:kuwo",
      track: makeTrack(),
      type: "new",
      page: 2,
      limit: 20,
      cursor: "cur-from-page1",
    });
    expect(mocks.callKuwo).toHaveBeenNthCalledWith(2, "comment", {
      id: "kw1",
      page: 2,
      limit: 20,
      type: "new",
      cursor: "cur-from-page1",
    });
  });

  it("后端返回 limit=15 时 service 透传而非用请求 limit 覆盖", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) =>
      name === "search"
        ? kwSearchBody
        : {
            list: [{ id: "c1", userName: "u", text: "好" }],
            total: 1694,
            page: 1,
            limit: 15,
            hasMore: true,
          },
    );
    const page = await getMusicComments({
      sourceId: "builtin:kuwo",
      track: makeTrack(),
      type: "hot",
      page: 1,
      limit: 20,
    });
    expect(page.limit).toBe(15);
    expect(page.total).toBe(1694);
    expect(page.hasMore).toBe(true);
  });

  it("上游异常脱敏：不透出 URL 等技术长尾", async () => {
    mocks.callKuwo.mockImplementation(async (name: string) => {
      if (name === "search") return kwSearchBody;
      throw new Error(
        "timeout of 3000ms exceeded GET https://ncomment.kuwo.cn/v2/comment/list?sid=228908&sig=abcdef at Object.request",
      );
    });
    const err = (await getMusicComments({
      sourceId: "builtin:kuwo",
      track: makeTrack(),
      type: "new",
      page: 1,
      limit: 20,
    }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("timeout of 3000ms exceeded");
    expect(err.message).not.toContain("https://");
    expect(err.message).not.toContain("at Object");
  });
});

describe("builtin:migu 评论路由", () => {
  it("搜索匹配后请求 comment，total 未知时以 page*limit 为下界", async () => {
    mocks.callMigu.mockImplementation(async (name: string) =>
      name === "search"
        ? mgSearchBody
        : { list: [{ id: "mc1", userName: "m", text: "赞" }], hasMore: true },
    );
    const page = await getMusicComments({
      sourceId: "builtin:migu",
      track: makeTrack(),
      type: "new",
      page: 2,
      limit: 20,
    });
    expect(mocks.callMigu).toHaveBeenNthCalledWith(1, "search", {
      keywords: "Test Song Singer",
      type: "song",
      page: 1,
      limit: 20,
    });
    expect(mocks.callMigu).toHaveBeenNthCalledWith(2, "comment", {
      id: "mg1",
      page: 2,
      limit: 20,
      type: "new",
    });
    expect(page.list).toHaveLength(1);
    expect(page.total).toBe(40);
    expect(page.hasMore).toBe(true);
  });

  it("migu 本源曲目直接用 track.id，不做搜索", async () => {
    mocks.callMigu.mockImplementation(async () => ({ list: [], total: 0, page: 1, limit: 20 }));
    await getMusicComments({
      sourceId: "builtin:migu",
      track: makeTrack({ id: "mg-native", source: "migu" }),
      type: "new",
      page: 1,
      limit: 20,
    });
    expect(mocks.callMigu.mock.calls.filter(([api]) => api === "search")).toHaveLength(0);
    expect(mocks.callMigu).toHaveBeenCalledWith("comment", {
      id: "mg-native",
      page: 1,
      limit: 20,
      type: "new",
    });
  });
});

describe("来源与未知路由", () => {
  it("未知来源抛错", async () => {
    await expect(
      getMusicComments({
        sourceId: "builtin:xyz",
        track: makeTrack(),
        type: "hot",
        page: 1,
        limit: 20,
      }),
    ).rejects.toThrow("unknown comment source: builtin:xyz");
  });

  it("getCommentSources 组合内置与插件源", () => {
    mocks.listInfo.mockReturnValue([
      {
        enabled: true,
        manifest: { id: "p1", name: "P" },
        status: {
          state: "ready",
          sources: {
            kw: { name: "KW 插件", actions: ["musicSearch", "musicComment"] },
          },
        },
      },
    ]);
    const sources = getCommentSources();
    expect(sources.map((source) => source.id)).toContain("builtin:kuwo");
    expect(sources.map((source) => source.id)).toContain("builtin:migu");
    expect(sources.filter((source) => source.kind === "plugin").map((source) => source.id)).toEqual(
      ["plugin:p1:kw"],
    );
  });
});
