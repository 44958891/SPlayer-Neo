// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  callNetease: vi.fn(),
  callQQMusic: vi.fn(),
  callKugou: vi.fn(),
  callKuwo: vi.fn(),
  callMigu: vi.fn(),
}));

vi.mock("@main/apis/netease", () => ({ callNetease: state.callNetease }));
vi.mock("@main/apis/qqmusic", () => ({ callQQMusic: state.callQQMusic }));
vi.mock("@main/apis/kugou", () => ({ callKugou: state.callKugou }));
vi.mock("@main/apis/kuwo", () => ({ callKuwo: state.callKuwo }));
vi.mock("@main/apis/migu", () => ({ callMigu: state.callMigu }));

import { getMvComments, getMvInfo, getMvPlayback, searchMvs } from "./mvProviders";
import type { MvCommentQuery } from "@shared/types/mv";

beforeEach(() => {
  for (const fn of [
    state.callNetease,
    state.callQQMusic,
    state.callKugou,
    state.callKuwo,
    state.callMigu,
  ]) {
    fn.mockReset();
  }
});

const QQ_REF = { source: "qqmusic" as const, vid: "t0032kwa29w" };

describe("getMvInfo", () => {
  it("qqmusic 路由 callQQMusic('mv_info') 并透传 commentsSupported 布尔", async () => {
    state.callQQMusic.mockResolvedValue({
      source: "qqmusic",
      vid: QQ_REF.vid,
      title: "说好不哭",
      artists: [{ id: "0025NhlN2yWrP4", name: "周杰伦" }],
      cover: "https://y.gtimg.cn/x.jpg",
      durationMs: 231000,
      commentsSupported: true,
    });
    const info = await getMvInfo(QQ_REF);
    expect(state.callQQMusic).toHaveBeenCalledWith("mv_info", { vid: QQ_REF.vid });
    expect(info).toEqual({
      source: "qqmusic",
      vid: QQ_REF.vid,
      title: "说好不哭",
      artists: [{ id: "0025NhlN2yWrP4", name: "周杰伦" }],
      cover: "https://y.gtimg.cn/x.jpg",
      durationMs: 231000,
      commentsSupported: true,
    });
  });

  it("netease 路由 callNetease('mv_info') 并取 res.body", async () => {
    state.callNetease.mockResolvedValue({
      status: 200,
      body: { source: "netease", vid: "m1", title: "MV" },
    });
    const info = await getMvInfo({ source: "netease", vid: "m1" });
    expect(state.callNetease).toHaveBeenCalledWith("mv_info", { vid: "m1" });
    expect(info).toEqual({ source: "netease", vid: "m1", title: "MV", artists: [] });
  });

  it("kugou vid 深链大写 32 位 hex 统一小写后请求与回填", async () => {
    const upper = "9AD22C403A0F68252D4ACB16C36BA0D8";
    const lower = upper.toLowerCase();
    state.callKugou.mockResolvedValue({
      source: "kugou",
      vid: lower,
      title: "KG MV",
    });
    const info = await getMvInfo({ source: "kugou", vid: upper });
    expect(state.callKugou).toHaveBeenCalledWith("mv_info", { vid: lower });
    expect(info).toEqual({ source: "kugou", vid: lower, title: "KG MV", artists: [] });
    state.callKugou.mockReset();
    state.callKugou.mockResolvedValue({
      source: "kugou",
      vid: lower,
      streams: [{ id: "sd", label: "SD", url: "https://a.kgimg.com/v.mp4", format: "mp4" }],
    });
    const playback = await getMvPlayback({ source: "kugou", vid: upper });
    expect(state.callKugou).toHaveBeenCalledWith("mv_url", { vid: lower });
    expect(playback.vid).toBe(lower);
  });

  it("返回缺 source/vid 时按请求规范化补齐", async () => {
    state.callQQMusic.mockResolvedValue({ title: "无身份字段" });
    const info = await getMvInfo(QQ_REF);
    expect(info.source).toBe("qqmusic");
    expect(info.vid).toBe(QQ_REF.vid);
  });

  it("返回 source/vid 与请求错配时拒绝而非回填", async () => {
    state.callQQMusic.mockResolvedValue({ source: "netease", vid: QQ_REF.vid, title: "x" });
    await expect(getMvInfo(QQ_REF)).rejects.toThrow("MV 身份不匹配");
    state.callQQMusic.mockResolvedValue({ source: "qqmusic", vid: "other", title: "x" });
    await expect(getMvInfo(QQ_REF)).rejects.toThrow("MV 身份不匹配");
  });

  it("缺 title / 非对象返回拒绝", async () => {
    state.callQQMusic.mockResolvedValue({ vid: QQ_REF.vid });
    await expect(getMvInfo(QQ_REF)).rejects.toThrow("MV 详情无效");
    state.callQQMusic.mockResolvedValue(null);
    await expect(getMvInfo(QQ_REF)).rejects.toThrow("MV 详情无效");
  });

  it("身份入参非法直接拒绝且不发起调用", async () => {
    await expect(getMvInfo({ source: "bogus", vid: "v" } as never)).rejects.toThrow("MV 身份无效");
    await expect(getMvInfo({ source: "qqmusic", vid: "  " })).rejects.toThrow("MV 身份无效");
    await expect(getMvInfo(undefined as never)).rejects.toThrow("MV 身份无效");
    expect(state.callQQMusic).not.toHaveBeenCalled();
  });

  it("上游错误脱敏：截去 URL 与调用栈长尾", async () => {
    state.callQQMusic.mockRejectedValue(
      new Error("upstream fail https://mv.music.tc.qq.com/41B08DF0/vkey?sign=abc at handler"),
    );
    const err: unknown = await getMvInfo(QQ_REF).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toBe("upstream fail");
    expect(message).not.toContain("https://");
  });

  it("纯 signedURL 错误回退固定文案，绝不回吐原始消息", async () => {
    state.callQQMusic.mockRejectedValue(
      new Error("https://mv.music.tc.qq.com/41B08DF0/vsample.mp4?vkey=SECRET"),
    );
    const err: unknown = await getMvInfo(QQ_REF).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).toBe("MV 请求失败");
    expect(message).not.toContain("vkey");
  });
});

describe("getMvPlayback", () => {
  it("保留合法 mp4/hls 档位并透传 expiresAt", async () => {
    state.callQQMusic.mockResolvedValue({
      source: "qqmusic",
      vid: QQ_REF.vid,
      streams: [
        { id: "10", label: "360P", url: "https://a.qq.com/v.mp4", format: "mp4", sizeBytes: 100 },
        { id: "20", label: "480P", url: "http://a.qq.com/v.mp4", format: "mp4" },
        { id: "30", label: "720P", url: "https://a.qq.com/v.m3u8", format: "hls", height: 720 },
      ],
      expiresAt: 1700000000000,
    });
    const playback = await getMvPlayback(QQ_REF);
    expect(state.callQQMusic).toHaveBeenCalledWith("mv_url", { vid: QQ_REF.vid });
    expect(playback).toEqual({
      source: "qqmusic",
      vid: QQ_REF.vid,
      streams: [
        { id: "10", label: "360P", url: "https://a.qq.com/v.mp4", format: "mp4", sizeBytes: 100 },
        { id: "20", label: "480P", url: "http://a.qq.com/v.mp4", format: "mp4" },
        { id: "30", label: "720P", url: "https://a.qq.com/v.m3u8", format: "hls", height: 720 },
      ],
      expiresAt: 1700000000000,
    });
  });

  it("丢弃非法档位：非 http(s) 地址 / 未知 format / 缺 id（不用伪值补位）", async () => {
    state.callQQMusic.mockResolvedValue({
      streams: [
        { id: "1", label: "x", url: "ftp://a.qq.com/v.mp4", format: "mp4" },
        { id: "2", label: "x", url: "https://a.qq.com/v.mp4", format: "flv" },
        { label: "noid", url: "https://a.qq.com/v.mp4", format: "mp4" },
        { id: "9", url: "https://a.qq.com/v.mp4", format: "mp4" },
      ],
    });
    const playback = await getMvPlayback(QQ_REF);
    expect(playback.streams).toEqual([
      { id: "9", label: "9", url: "https://a.qq.com/v.mp4", format: "mp4" },
    ]);
  });

  it("错配身份拒绝，空 streams 允许返回", async () => {
    state.callQQMusic.mockResolvedValue({ source: "qqmusic", vid: "other", streams: [] });
    await expect(getMvPlayback(QQ_REF)).rejects.toThrow("MV 身份不匹配");
    state.callQQMusic.mockResolvedValue({ streams: [] });
    const playback = await getMvPlayback(QQ_REF);
    expect(playback).toEqual({ source: "qqmusic", vid: QQ_REF.vid, streams: [] });
    state.callQQMusic.mockResolvedValue("not-an-object");
    await expect(getMvPlayback(QQ_REF)).rejects.toThrow("MV 取链无效");
  });
});

describe("searchMvs", () => {
  it("qqmusic 路由 mv_search 并去噪候选", async () => {
    state.callQQMusic.mockResolvedValue([
      { source: "qqmusic", vid: "v1", title: "MV1", artists: [{ name: "A" }] },
      { vid: "v2", title: "MV2" },
      { source: "qqmusic", vid: "v1", title: "重复vid" },
      { source: "qqmusic", vid: "", title: "无vid" },
      { source: "qqmusic", vid: "v3", title: "  " },
      null,
    ]);
    const mvs = await searchMvs("qqmusic", "周杰伦");
    expect(state.callQQMusic).toHaveBeenCalledWith("mv_search", { keywords: "周杰伦" });
    expect(mvs).toEqual([
      { source: "qqmusic", vid: "v1", title: "MV1", artists: [{ name: "A" }] },
      { source: "qqmusic", vid: "v2", title: "MV2", artists: [] },
    ]);
  });

  it("候选 source 与请求平台错配丢弃，缺失才按请求补齐", async () => {
    state.callKugou.mockResolvedValue([
      { source: "kuwo", vid: "v1", title: "别家平台" },
      { vid: "v2", title: "缺source" },
    ]);
    const mvs = await searchMvs("kugou", "test");
    expect(state.callKugou).toHaveBeenCalledWith("mv_search", { keywords: "test" });
    expect(mvs).toEqual([{ source: "kugou", vid: "v2", title: "缺source", artists: [] }]);
  });

  it("非数组返回视为空结果", async () => {
    state.callQQMusic.mockResolvedValue({ code: 400, message: "keywords required" });
    expect(await searchMvs("qqmusic", "x")).toEqual([]);
  });

  it("平台与关键词入参校验", async () => {
    await expect(searchMvs("bogus" as never, "x")).rejects.toThrow("MV 平台无效");
    await expect(searchMvs("qqmusic", "   ")).rejects.toThrow("MV 搜索词无效");
    expect(state.callQQMusic).not.toHaveBeenCalled();
  });
});

describe("getMvComments", () => {
  const makeQuery = (patch: Partial<MvCommentQuery> = {}): MvCommentQuery => ({
    ...QQ_REF,
    type: "hot",
    page: 2,
    limit: 50,
    ...patch,
  });
  const commentPage = {
    list: [{ id: "c1", userName: "u", text: "t" }],
    total: 35,
    page: 3,
    limit: 10,
    hasMore: false,
    nextCursor: "s1",
  };

  it("qqmusic 直连 mv_comments 且 clamp 后透传分页参数", async () => {
    state.callQQMusic.mockResolvedValue(commentPage);
    const page = await getMvComments(makeQuery({ limit: 500, cursor: "s0" }));
    expect(state.callQQMusic).toHaveBeenCalledWith("mv_comments", {
      vid: QQ_REF.vid,
      type: "hot",
      page: 2,
      limit: 50,
      cursor: "s0",
    });
    expect(page).toEqual({ ...commentPage, list: [{ id: "c1", userName: "u", text: "t" }] });
  });

  it("netease 直连 mv_comments（取 res.body）", async () => {
    state.callNetease.mockResolvedValue({ status: 200, body: commentPage });
    const page = await getMvComments({
      source: "netease",
      vid: "m1",
      type: "new",
      page: 1,
      limit: 20,
    });
    expect(state.callNetease).toHaveBeenCalledWith("mv_comments", {
      vid: "m1",
      type: "new",
      page: 1,
      limit: 20,
    });
    expect(page.total).toBe(35);
  });

  it("酷狗 commentsSupported=true 才放行 mv_comments", async () => {
    state.callKugou.mockResolvedValueOnce({
      source: "kugou",
      vid: "kg1",
      title: "KG MV",
      commentsSupported: true,
    });
    state.callKugou.mockResolvedValueOnce(commentPage);
    const page = await getMvComments({
      source: "kugou",
      vid: "kg1",
      type: "hot",
      page: 1,
      limit: 20,
    });
    expect(state.callKugou).toHaveBeenNthCalledWith(1, "mv_info", { vid: "kg1" });
    expect(state.callKugou).toHaveBeenNthCalledWith(2, "mv_comments", {
      vid: "kg1",
      type: "hot",
      page: 1,
      limit: 20,
    });
    expect(page.total).toBe(35);
  });

  it("酷狗 commentsSupported=false/未知显式报错且不调用 mv_comments", async () => {
    state.callKugou.mockResolvedValueOnce({
      source: "kugou",
      vid: "kg1",
      title: "KG MV",
      commentsSupported: false,
    });
    await expect(
      getMvComments({ source: "kugou", vid: "kg1", type: "hot", page: 1, limit: 20 }),
    ).rejects.toThrow("该平台暂不支持 MV 评论");
    state.callKugou.mockReset();
    state.callKugou.mockResolvedValueOnce({ source: "kugou", vid: "kg1", title: "KG MV" });
    await expect(
      getMvComments({ source: "kugou", vid: "kg1", type: "hot", page: 1, limit: 20 }),
    ).rejects.toThrow("该平台暂不支持 MV 评论");
    // 只应发生过 mv_info 调用，绝无歌曲评论兜底
    for (const [name] of state.callKugou.mock.calls) {
      expect(["mv_info", "mv_comments"]).toContain(name);
    }
    expect(state.callKugou).toHaveBeenCalledTimes(1);
  });

  it("评论结构不完整拒绝，page/limit 保留后端真实值", async () => {
    state.callQQMusic.mockResolvedValue({ list: "not-array" });
    await expect(getMvComments(makeQuery())).rejects.toThrow("MV 评论无效");
    state.callQQMusic.mockResolvedValue({
      list: [{ id: "c1", text: "ok" }, { foo: 1 }, { id: "c2" }],
      total: "bad",
      page: 7,
      limit: 13,
      hasMore: false,
    });
    const page = await getMvComments(makeQuery({ page: 100, limit: 999 }));
    expect(page.page).toBe(7);
    expect(page.limit).toBe(13);
    expect(page.total).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.list).toEqual([{ id: "c1", text: "ok" }]);
  });

  it("缺分页字段回退请求值，type 非法回退 hot，空游标不透传", async () => {
    state.callQQMusic.mockResolvedValue({ list: [], total: 0 });
    const page = await getMvComments(
      makeQuery({
        type: "bogus" as unknown as MvCommentQuery["type"],
        page: 0,
        limit: 0,
        cursor: "",
      }),
    );
    expect(state.callQQMusic).toHaveBeenCalledWith("mv_comments", {
      vid: QQ_REF.vid,
      type: "hot",
      page: 1,
      limit: 20,
    });
    expect(page.page).toBe(1);
    expect(page.limit).toBe(20);
    expect(page.hasMore).toBeUndefined();
  });
});
