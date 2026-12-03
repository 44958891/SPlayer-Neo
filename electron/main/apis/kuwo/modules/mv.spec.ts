// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
}));

vi.mock("../core/request", () => ({ kwRequest: state.request }));

import { mv_comments, mv_info, mv_search, mv_url, transformKwMvSearchItem } from "./mv";

beforeEach(() => {
  state.request.mockReset();
});

/** 2026-12 实测搜索回包脱敏样本：说好不哭（ft=video 条目，字段为歌曲口径） */
const SAMPLE_ITEM = {
  MUSICRID: "MUSIC_226555044",
  SONGNAME: "说好不哭&nbsp;(with&nbsp;五月天阿信)",
  ARTIST: "周杰伦",
  ARTISTID: "336",
  DURATION: "222",
  PLAYCNT: "264045",
  MVFLAG: "1",
  MVPIC: "324/23/81/3787890269.jpg",
  hts_MVPIC: "https://img4.kuwo.cn/wmvpic/324/23/81/3787890269.jpg",
  MVQUALITY: "MP4;MP4L",
  mvpayinfo: { down: "1", download: "1", play: "1", vid: "7979910" },
};

describe("transformKwMvSearchItem", () => {
  it("搜索条目转 MvInfo：封面取 hts_MVPIC、评论能力显式 false", () => {
    const info = transformKwMvSearchItem(SAMPLE_ITEM);
    expect(info).toMatchObject({
      source: "kuwo",
      vid: "7979910",
      title: "说好不哭 (with 五月天阿信)",
      cover: SAMPLE_ITEM.hts_MVPIC,
      commentsSupported: false,
    });
    expect(info?.artists).toEqual([{ id: "周杰伦", name: "周杰伦" }]);
  });

  it("歌曲口径的 DURATION/PLAYCNT 是歌曲时长与播放量，不得冒充 MV 元数据输出", () => {
    const info = transformKwMvSearchItem(SAMPLE_ITEM);
    expect(info).not.toHaveProperty("durationMs");
    expect(info).not.toHaveProperty("playCount");
  });

  it("vid 为 0（翻唱等无 MV）或缺失返回 null", () => {
    expect(transformKwMvSearchItem({ ...SAMPLE_ITEM, mvpayinfo: { vid: "0" } })).toBeNull();
    expect(transformKwMvSearchItem({ ...SAMPLE_ITEM, mvpayinfo: undefined })).toBeNull();
    expect(transformKwMvSearchItem(undefined)).toBeNull();
  });
});

describe("mv_search", () => {
  it("走 r.s ft=video 通道，过滤无 MV 条目并按 limit 截断", async () => {
    state.request.mockResolvedValue({
      TOTAL: "3",
      abslist: [
        SAMPLE_ITEM,
        { ...SAMPLE_ITEM, mvpayinfo: { vid: "0" }, SONGNAME: "翻唱版" },
        { ...SAMPLE_ITEM, mvpayinfo: { vid: "7979876" }, SONGNAME: "现场版" },
      ],
    });
    const list = await mv_search({ keywords: "说好不哭", limit: 1 });
    expect(state.request).toHaveBeenCalledWith(expect.stringContaining("ft=video"));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ vid: "7979910", commentsSupported: false });
  });

  it("空 keywords 不发请求", async () => {
    expect(await mv_search({ keywords: "" })).toEqual([]);
    expect(state.request).not.toHaveBeenCalled();
  });
});

describe("匿名不可用的模块", () => {
  it("mv_info/mv_url/mv_comments 抛带实测原因的明确错误", async () => {
    await expect(mv_info({ vid: "7979910" })).rejects.toThrow("kw_token");
    await expect(mv_url({ vid: "7979910" })).rejects.toThrow("匿名不可用");
    await expect(mv_comments({ vid: "7979910" })).rejects.toThrow("com.s");
    // 不触发任何网络请求
    expect(state.request).not.toHaveBeenCalled();
  });

  it("缺 vid 直接拒绝", async () => {
    await expect(mv_info({})).rejects.toThrow("vid required");
    await expect(mv_url({})).rejects.toThrow("vid required");
    await expect(mv_comments({})).rejects.toThrow("vid required");
  });
});
