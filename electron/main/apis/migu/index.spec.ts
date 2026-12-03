// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  mvUrl: vi.fn(),
  mvComments: vi.fn(),
  mvSearch: vi.fn(),
}));

vi.mock("./modules", () => ({
  modules: {
    mv_url: state.mvUrl,
    mv_comments: state.mvComments,
    mv_search: state.mvSearch,
  },
}));

import { callMigu, clearMiguCache } from "./index";

beforeEach(() => {
  clearMiguCache();
  state.mvUrl.mockReset().mockResolvedValue({ source: "migu", vid: "1", streams: [] });
  state.mvComments
    .mockReset()
    .mockResolvedValue({ list: [], total: 0, page: 1, limit: 20, hasMore: false });
  state.mvSearch.mockReset().mockResolvedValue([]);
});

describe("callMigu MV 模块缓存策略", () => {
  it("mv_url 不走缓存：取链必须实时", async () => {
    await callMigu("mv_url", { vid: "1" });
    await callMigu("mv_url", { vid: "1" });
    expect(state.mvUrl).toHaveBeenCalledTimes(2);
  });

  it("mv_comments 不走缓存：评论刷新不回旧页", async () => {
    await callMigu("mv_comments", { vid: "1" });
    await callMigu("mv_comments", { vid: "1" });
    expect(state.mvComments).toHaveBeenCalledTimes(2);
  });

  it("mv_search 相同参数命中 2 分钟缓存只调用一次", async () => {
    await callMigu("mv_search", { keywords: "周杰伦" });
    await callMigu("mv_search", { keywords: "周杰伦" });
    expect(state.mvSearch).toHaveBeenCalledTimes(1);
  });

  it("未注册模块名抛真实错误", async () => {
    await expect(callMigu("mv_info2")).rejects.toThrow("unknown migu api");
  });
});
