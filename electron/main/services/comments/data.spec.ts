import { describe, expect, it } from "vitest";
import {
  buildCommentSources,
  normalizeBuiltinCommentPage,
  normalizeNeteaseCommentPage,
  normalizeQQMusicCommentPage,
} from "./data";

describe("buildCommentSources", () => {
  it("包含五个内置平台，kuwo/migu 支持 hot/new", () => {
    const sources = buildCommentSources([]);
    const ids = sources.map((source) => source.id);
    expect(ids).toEqual([
      "builtin:netease",
      "builtin:qqmusic",
      "builtin:kugou",
      "builtin:kuwo",
      "builtin:migu",
    ]);
    const byId = Object.fromEntries(sources.map((source) => [source.id, source]));
    expect(byId["builtin:kugou"].tabs).toEqual(["hot"]);
    expect(byId["builtin:kuwo"].tabs).toBeUndefined();
    expect(byId["builtin:migu"].tabs).toBeUndefined();
    expect(byId["builtin:netease"].tabs).toBeUndefined();
    for (const source of sources) {
      expect(source.kind).toBe("builtin");
      expect(source.platform).toBeDefined();
    }
  });

  it("只收既支持搜索又支持评论的启用插件源", () => {
    const sources = buildCommentSources([
      {
        enabled: true,
        manifest: { id: "p1", name: "Plugin One" },
        status: {
          state: "ready",
          sources: {
            wy: { name: "网抑云", actions: ["musicSearch", "musicComment"] },
            tx: { name: "缺评论", actions: ["musicSearch"] },
          },
        },
      },
      {
        enabled: false,
        manifest: { id: "p2", name: "Disabled" },
        status: {
          state: "ready",
          sources: { kg: { name: "KG", actions: ["musicSearch", "musicComment"] } },
        },
      },
    ] as Parameters<typeof buildCommentSources>[0]);
    expect(sources.filter((source) => source.kind === "plugin")).toEqual([
      {
        id: "plugin:p1:wy",
        name: "网抑云",
        kind: "plugin",
        pluginId: "p1",
        pluginSource: "wy",
      },
    ]);
  });
});

describe("normalizeBuiltinCommentPage", () => {
  const item = { id: "c1", userName: "u", text: "好歌" };

  it("透传合法分页与扩展字段", () => {
    const page = normalizeBuiltinCommentPage(
      {
        list: [item],
        total: 100,
        page: 2,
        limit: 20,
        nextCursor: "next-1",
        hasMore: true,
        reason: "no_match",
      },
      2,
      20,
    );
    expect(page).toEqual({
      list: [item],
      total: 100,
      page: 2,
      limit: 20,
      nextCursor: "next-1",
      hasMore: true,
      reason: "no_match",
    });
  });

  it("过滤缺 id 或 text 的非法项", () => {
    const page = normalizeBuiltinCommentPage(
      { list: [item, { id: "", text: "x" }, { id: "c2" }, "junk", null] },
      1,
      20,
    );
    expect(page.list).toEqual([item]);
  });

  it("total 未知且有 hasMore 时用 page*limit 下界，不冒充精确总量", () => {
    const page = normalizeBuiltinCommentPage({ list: [item, item], hasMore: true }, 3, 20);
    expect(page.total).toBe(60);
    expect(page.hasMore).toBe(true);
  });

  it("total 未知且末页时用累计数", () => {
    const page = normalizeBuiltinCommentPage({ list: [item], hasMore: false }, 4, 20);
    expect(page.total).toBe(61);
    expect(page.hasMore).toBe(false);
  });

  it("total 未知且无 hasMore 字段时回退累计数", () => {
    const page = normalizeBuiltinCommentPage({ list: [item] }, 1, 20);
    expect(page.total).toBe(1);
  });

  it("非对象返回值回退空页（total 走累计数规则）", () => {
    const page = normalizeBuiltinCommentPage(null, 2, 20);
    expect(page).toEqual({ list: [], total: 20, page: 2, limit: 20 });
  });

  it("非法 page 回退请求页码", () => {
    const page = normalizeBuiltinCommentPage({ list: [], page: 0 }, 5, 20);
    expect(page.page).toBe(5);
  });

  it("后端收紧 limit（MG hot 15 窗口）时返回值优先于请求值", () => {
    const page = normalizeBuiltinCommentPage(
      { list: [item, item], total: 1694, page: 1, limit: 15, hasMore: true },
      1,
      20,
    );
    expect(page.limit).toBe(15);
    expect(page.total).toBe(1694);
    expect(page.hasMore).toBe(true);
  });

  it("后端缺 limit 或非法时回退请求 limit", () => {
    const page = normalizeBuiltinCommentPage({ list: [item], limit: 0 }, 1, 20);
    expect(page.limit).toBe(20);
  });
});

describe("既有归一化 hasMore 透传", () => {
  const rawComment = {
    commentId: "n1",
    content: "赞",
    user: { userId: 1, nickname: "ncm" },
  };

  it("网易 data.hasMore=true 时透传", () => {
    const page = normalizeNeteaseCommentPage(
      { comments: [rawComment], data: { hasMore: true, totalCount: 5 } },
      "new",
      1,
      20,
    );
    expect(page.hasMore).toBe(true);
    expect(page.total).toBe(5);
  });

  it("网易无 hasMore 时不带字段", () => {
    const page = normalizeNeteaseCommentPage({ comments: [rawComment], total: 2 }, "new", 1, 20);
    expect(page.hasMore).toBeUndefined();
  });

  it("QQ 有 hasMore 与 nextCursor 时两者都带", () => {
    const page = normalizeQQMusicCommentPage(
      {
        comments: [{ CmId: "q1", Content: "好" }],
        hasMore: true,
        nextCursor: "cur-2",
        total: 9,
      },
      1,
      20,
    );
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBe("cur-2");
  });

  it("QQ 有 hasMore 无 nextCursor 时仍透传 hasMore", () => {
    const page = normalizeQQMusicCommentPage(
      { comments: [{ CmId: "q1", Content: "好" }], hasMore: true },
      1,
      20,
    );
    expect(page.hasMore).toBe(true);
    expect(page.nextCursor).toBeUndefined();
  });
});
