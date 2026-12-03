// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestResponse } from "../core/request";
import {
  mv_comments,
  mv_info,
  mv_search,
  mv_url,
  parsePublishTime,
  transformMvPlayback,
} from "./mv";
import type { NeteaseMvUrlData } from "./mv";

/** 注入的伪请求层：按预设回包响应并记录调用 */
const request = vi.fn();

const ok = (body: Record<string, unknown>): RequestResponse => ({ status: 200, body, cookie: [] });

beforeEach(() => {
  request.mockReset();
});

/** 2026-12 实测详情回包脱敏样本（vid 5344234） */
const SAMPLE_DETAIL = {
  code: 200,
  data: {
    id: 5344234,
    name: "超级面对面 第119期 周杰伦：想让歌迷听一辈子",
    artists: [
      { id: 6452, name: "周杰伦" },
      { id: 37576510, name: "超级面对面" },
    ],
    cover: "http://p4.music.126.net/6FgH/18565253836700763.jpg",
    duration: 646290,
    publishTime: "2016-07-28",
    playCount: 4045751,
    commentCount: 11864,
    desc: "本期超级面对面请到周杰伦",
    brs: { 240: "http://x/240", 480: "http://x/480", 720: "http://x/720", 1080: "http://x/1080" },
  },
};

describe("transformMvInfo / mv_info", () => {
  it("详情回包转标准 MvInfo：publishTime 字符串解析为毫秒、封面升级 https、评论支持显式 true", async () => {
    request.mockResolvedValue(ok(SAMPLE_DETAIL));
    const res = await mv_info({ vid: "5344234" }, request);
    expect(request).toHaveBeenCalledWith(
      "/api/mv/detail",
      { id: 5344234 },
      expect.objectContaining({ crypto: "weapi" }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      source: "netease",
      vid: "5344234",
      title: "超级面对面 第119期 周杰伦：想让歌迷听一辈子",
      artists: [
        { id: "6452", name: "周杰伦" },
        { id: "37576510", name: "超级面对面" },
      ],
      cover: "https://p4.music.126.net/6FgH/18565253836700763.jpg",
      description: "本期超级面对面请到周杰伦",
      durationMs: 646290,
      publishTime: new Date("2016-07-28T00:00:00+08:00").getTime(),
      playCount: 4045751,
      commentsSupported: true,
    });
  });

  it("不存在或已下架（data 为空）时抛错", async () => {
    request.mockResolvedValue(ok({ code: 200, data: null }));
    await expect(mv_info({ vid: "1" }, request)).rejects.toThrow("MV 不存在或已下架");
  });

  it("缺 vid 参数返回 400 且不发请求", async () => {
    const res = await mv_info({}, request);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 400, message: "vid required" });
    expect(request).not.toHaveBeenCalled();
  });

  it("搜索条目 duration 为毫秒且无 publishTime 字段时不臆造时间", () => {
    request.mockResolvedValue(
      ok({
        code: 200,
        result: {
          mvs: [
            {
              id: 14268338,
              name: "《说好不哭》—弹唱（兔轩）",
              artists: [{ id: 47000982, name: "兔轩" }],
              cover: "http://p4.music.126.net/x.jpg",
              duration: 181000,
              playCount: 33099,
            },
          ],
        },
      }),
    );
    return mv_search({ keywords: "说好不哭" }, request).then((res) => {
      expect(res.body).toEqual([
        {
          source: "netease",
          vid: "14268338",
          title: "《说好不哭》—弹唱（兔轩）",
          artists: [{ id: "47000982", name: "兔轩" }],
          cover: "https://p4.music.126.net/x.jpg",
          durationMs: 181000,
          playCount: 33099,
          commentsSupported: true,
        },
      ]);
    });
  });

  it("搜索条目只有 artistName 无 artists 数组时回退单歌手（不拆分名字），同曲 matcher 不拒", async () => {
    request.mockResolvedValue(
      ok({
        code: 200,
        result: {
          mvs: [
            {
              id: 5436056,
              name: "说好不哭 (with 五月天阿信)",
              artistName: "周杰伦/五月天 阿信",
              duration: 231000,
            },
          ],
        },
      }),
    );
    const res = await mv_search({ keywords: "说好不哭" }, request);
    expect(res.body).toEqual([
      {
        source: "netease",
        vid: "5436056",
        title: "说好不哭 (with 五月天阿信)",
        artists: [{ name: "周杰伦/五月天 阿信" }],
        durationMs: 231000,
        commentsSupported: true,
      },
    ]);
  });
});

describe("transformMvPlayback / mv_url", () => {
  it("按回包 r 去重（服务端降档后多档请求可能返回同一档），空 url 丢弃", () => {
    const playback = transformMvPlayback("5344234", [
      { r: 1080, url: "http://x/1080", size: 217135373 },
      { r: 720, url: "http://x/720" },
      { r: 480, url: "" },
      { r: 480, url: "http://x/480-2" },
      undefined,
    ]);
    expect(playback).toEqual({
      source: "netease",
      vid: "5344234",
      streams: [
        { id: "1080", label: "1080P", url: "https://x/1080", format: "mp4", sizeBytes: 217135373 },
        { id: "720", label: "720P", url: "https://x/720", format: "mp4" },
        // 空 url 的档位不占用回执 r：后续同档有效回包仍可入选
        { id: "480", label: "480P", url: "https://x/480-2", format: "mp4" },
      ],
    });
  });

  it("mv_url 四档并发请求，仅有效档位进入 streams", async () => {
    // 仅 480 的 MV：请求 1080/720/480 均被服务端降档回 r=480，240 正常
    request.mockImplementation(async (_uri, data) =>
      ok({
        code: 200,
        data:
          (data.r as number) > 240
            ? ({ r: 480, url: "http://x/480.mp4", size: 1 } satisfies NeteaseMvUrlData)
            : ({ r: 240, url: "http://x/240.mp4" } satisfies NeteaseMvUrlData),
      }),
    );
    const res = await mv_url({ vid: "4909" }, request);
    expect(request).toHaveBeenCalledTimes(4);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      source: "netease",
      vid: "4909",
      streams: [
        { id: "480", label: "480P", url: "https://x/480.mp4", format: "mp4", sizeBytes: 1 },
        { id: "240", label: "240P", url: "https://x/240.mp4", format: "mp4" },
      ],
    });
  });

  it("全档失败时返回空 streams 而非抛错", async () => {
    request.mockRejectedValue(new Error("netease 40004"));
    const res = await mv_url({ vid: "1" }, request);
    expect(res.body).toEqual({ source: "netease", vid: "1", streams: [] });
  });

  it("缺 vid 参数返回 400 且不发请求", async () => {
    const res = await mv_url({}, request);
    expect(res.status).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("mv_comments", () => {
  it("hot 取 hotComments 段且请求 R_MV_5 资源路径", async () => {
    request.mockResolvedValue(
      ok({
        code: 200,
        total: 437,
        more: true,
        hotComments: [
          {
            commentId: 1933567001,
            content: "因为看了MV才喜欢这歌",
            likedCount: 829,
            time: 1464146336654,
            user: { userId: 1, nickname: "测试用户", avatarUrl: "http://p1.music.126.net/a.jpg" },
          },
        ],
        comments: [],
      }),
    );
    const res = await mv_comments({ vid: "5344234", type: "hot", page: 1, limit: 20 }, request);
    expect(request).toHaveBeenCalledWith(
      "/api/v1/resource/comments/R_MV_5_5344234",
      { limit: 20, offset: 0, beforeTime: 0 },
      expect.objectContaining({ crypto: "weapi" }),
    );
    // hotComments 是固定热评段：total 取热评实际长度（437 是全部评论数，不适用），恒单页
    expect(res.body).toEqual({
      list: [
        {
          id: "1933567001",
          userId: "1",
          userName: "测试用户",
          text: "因为看了MV才喜欢这歌",
          avatar: "http://p1.music.126.net/a.jpg",
          likedCount: 829,
          time: 1464146336654,
        },
      ],
      total: 1,
      page: 1,
      limit: 1,
      hasMore: false,
    });
  });

  it("hot 回归：回包 total 千级且 more=true 也不翻页，15 条热评 total=15 且 hasMore=false", async () => {
    const hotComments = Array.from({ length: 15 }, (_, i) => ({
      commentId: i + 1,
      content: `热评${i}`,
      user: { userId: i + 1, nickname: `用户${i}` },
    }));
    request.mockResolvedValue(
      ok({ code: 200, total: 1187, more: true, hotComments, comments: [] }),
    );
    const res = await mv_comments({ vid: "5344234", type: "hot", page: 2, limit: 20 }, request);
    // 热评无翻页语义：即使调用方传 page=2，offset 恒 0，返回恒为第一页
    expect(request).toHaveBeenCalledWith(
      "/api/v1/resource/comments/R_MV_5_5344234",
      { limit: 20, offset: 0, beforeTime: 0 },
      expect.anything(),
    );
    expect(res.body).toMatchObject({
      total: 15,
      page: 1,
      limit: 15,
      hasMore: false,
    });
    expect((res.body as { list: unknown[] }).list).toHaveLength(15);
  });

  it("new 按页码计算 offset 且取 comments 段，more=false 保留 hasMore=false", async () => {
    request.mockResolvedValue(ok({ code: 200, total: 437, more: false, comments: [] }));
    const res = await mv_comments(
      { vid: "5344234", type: "new", page: 3, limit: 10, cursor: "ignored" },
      request,
    );
    expect(request).toHaveBeenCalledWith(
      "/api/v1/resource/comments/R_MV_5_5344234",
      { limit: 10, offset: 20, beforeTime: 0 },
      expect.anything(),
    );
    expect(res.body).toEqual({
      list: [],
      total: 437,
      page: 3,
      limit: 10,
      hasMore: false,
    });
  });

  it("new 末页边界：more=true 保留 hasMore=true 供翻页", async () => {
    request.mockResolvedValue(ok({ code: 200, total: 437, more: true, comments: [] }));
    const res = await mv_comments({ vid: "5344234", type: "new", page: 1, limit: 20 }, request);
    expect(res.body).toMatchObject({ total: 437, page: 1, limit: 20, hasMore: true });
  });

  it("缺 vid 参数返回 400 且不发请求", async () => {
    const res = await mv_comments({ type: "hot" }, request);
    expect(res.status).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("parsePublishTime", () => {
  it("仅接受 YYYY-MM-DD 并按北京时间解析为毫秒", () => {
    expect(parsePublishTime("2016-07-28")).toBe(new Date("2016-07-28T00:00:00+08:00").getTime());
    expect(parsePublishTime("2016/07/28")).toBeUndefined();
    expect(parsePublishTime("")).toBeUndefined();
    expect(parsePublishTime(undefined)).toBeUndefined();
  });
});
