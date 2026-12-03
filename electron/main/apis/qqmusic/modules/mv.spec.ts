// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  search: vi.fn(),
}));

vi.mock("../core/request", () => ({ qmRequest: state.request }));
vi.mock("@main/utils/logger", () => ({ coreLog: { warn: vi.fn() } }));
vi.mock("./search", () => ({ default: state.search }));

import {
  mv_comments,
  mv_info,
  mv_search,
  mv_url,
  transformMvPlayback,
  type QmMvUrlsEntry,
} from "./mv";

beforeEach(() => {
  state.request.mockReset();
  state.search.mockReset();
});

/** 2026-12 实测回包脱敏样本：t0032kwa29w（说好不哭 with 五月天阿信） */
const SAMPLE_INFO = {
  t0032kwa29w: {
    vid: "t0032kwa29w",
    sid: 1568937,
    name: "说好不哭 (with 五月天阿信)",
    desc: "「说好不哭」是一首关于「成全」与「约定」的情歌",
    cover_pic: "http://y.gtimg.cn/music/photo_new/T015R640x360M103000fHRU11gatzZ.jpg",
    duration: 231,
    pubdate: 1568563200,
    playcnt: 75375147,
    singers: [
      { id: 4558, mid: "0025NhlN2yWrP4", name: "周杰伦" },
      { id: 6617, mid: "0040EhGd2lkffO", name: "五月天 阿信" },
    ],
    type: 0,
    isfav: 0,
    gmid: "014QjV3229S59B",
    video_switch: 1807,
    msg: "",
  },
};

/** 2026-12 实测取链脱敏样本：仅保留三档 code=0 与 VIP/空档占位 */
const SAMPLE_URLS: QmMvUrlsEntry = {
  mp4: [
    { code: 2000, filetype: 0, url: [], freeflow_url: [] },
    {
      code: 0,
      filetype: 10,
      fileSize: 9907393,
      expire: 86400,
      url: ["http://mv6.music.tc.qq.com/", "https://mv.music.tc.qq.com/"],
      freeflow_url: [
        "http://mv.music.tc.qq.com/41B08DF0/vsample.f9814.mp4",
        "https://mv.music.tc.qq.com/41B08DF0/vsample.f9814.mp4",
      ],
    },
    {
      code: 0,
      filetype: 20,
      fileSize: 17474470,
      expire: 86400,
      url: ["https://mv6.music.tc.qq.com/"],
      freeflow_url: ["https://mv.music.tc.qq.com/CAB889BD/vsample.f9824.mp4"],
    },
    { code: 1000, filetype: 40 },
    { code: 1000, filetype: 50 },
  ],
  hls: [{ code: 2000, filetype: 10, url: [], freeflow_url: [], m3u8: "" }],
};

describe("mv_info", () => {
  it("get_video_info_batch 使用实测 required 字段名并转换为 MvInfo", async () => {
    state.request.mockResolvedValue(SAMPLE_INFO);
    const info = await mv_info({ vid: "t0032kwa29w" });
    expect(state.request).toHaveBeenCalledWith(
      "video.VideoDataServer",
      "get_video_info_batch",
      {
        vidlist: ["t0032kwa29w"],
        required: [
          "vid",
          "type",
          "sid",
          "cover_pic",
          "duration",
          "singers",
          "video_switch",
          "msg",
          "name",
          "desc",
          "playcnt",
          "pubdate",
          "isfav",
          "gmid",
        ],
      },
      { session: false },
    );
    expect(info).toEqual({
      source: "qqmusic",
      vid: "t0032kwa29w",
      title: "说好不哭 (with 五月天阿信)",
      commentsSupported: true,
      artists: [
        { id: "0025NhlN2yWrP4", name: "周杰伦" },
        { id: "0040EhGd2lkffO", name: "五月天 阿信" },
      ],
      cover: "https://y.gtimg.cn/music/photo_new/T015R640x360M103000fHRU11gatzZ.jpg",
      description: "「说好不哭」是一首关于「成全」与「约定」的情歌",
      durationMs: 231000,
      publishTime: 1568563200000,
      playCount: 75375147,
    });
  });

  it("不存在或已下架（回包空 map）时抛错且不缓存", async () => {
    state.request.mockResolvedValue({});
    await expect(mv_info({ vid: "zzzzzzzzzzz" })).rejects.toThrow("MV 不存在或已下架");
  });

  it("缺 vid 参数直接返回 400", async () => {
    expect(await mv_info({})).toEqual({ code: 400, message: "vid required" });
    expect(state.request).not.toHaveBeenCalled();
  });
});

describe("transformMvPlayback", () => {
  const NOW = 1_700_000_000_000;

  it("仅保留 code=0 且有地址的档位，expiresAt 按 expire 推算", () => {
    const playback = transformMvPlayback("t0032kwa29w", SAMPLE_URLS, NOW)!;
    expect(playback.source).toBe("qqmusic");
    expect(playback.vid).toBe("t0032kwa29w");
    expect(playback.expiresAt).toBe(NOW + 86400 * 1000);
    expect(playback.streams.map((s) => s.id)).toEqual(["10", "20"]);
    expect(playback.streams[0]).toMatchObject({
      id: "10",
      label: "360P",
      format: "mp4",
      url: "https://mv.music.tc.qq.com/41B08DF0/vsample.f9814.mp4",
      sizeBytes: 9907393,
    });
    expect(playback.streams[1]).toMatchObject({ id: "20", label: "480P", sizeBytes: 17474470 });
    expect(playback.streams.every((s) => s.url.startsWith("https://"))).toBe(true);
  });

  it("freeflow 缺失时按 host + vkey + cn 重建地址", () => {
    const playback = transformMvPlayback(
      "vid1",
      {
        mp4: [
          {
            code: 0,
            filetype: 30,
            expire: 3600,
            url: ["https://mv.music.tc.qq.com/"],
            freeflow_url: [],
            vkey: "VK",
            cn: "file.f9834.mp4",
          },
        ],
      },
      NOW,
    )!;
    expect(playback.source).toBe("qqmusic");
    expect(playback.streams).toEqual([
      {
        id: "30",
        label: "720P",
        url: "https://mv.music.tc.qq.com/VK/file.f9834.mp4",
        format: "mp4",
      },
    ]);
    expect(playback.expiresAt).toBe(NOW + 3600 * 1000);
  });

  it("hls 档位取 m3u8 地址并标记 format=hls", () => {
    const playback = transformMvPlayback(
      "vid1",
      { hls: [{ code: 0, filetype: 10, m3u8: "https://x.example/vsample.m3u8" }] },
      NOW,
    )!;
    expect(playback.streams).toEqual([
      { id: "10", label: "360P", url: "https://x.example/vsample.m3u8", format: "hls" },
    ]);
  });

  it("无任何可用档位返回 null", () => {
    expect(transformMvPlayback("vid1", { mp4: [{ code: 1000, filetype: 40 }] }, NOW)).toBeNull();
    expect(transformMvPlayback("vid1", undefined, NOW)).toBeNull();
  });
});

describe("mv_url", () => {
  it("GetMvUrls 使用正确 request_type 拼写并返回 MvPlayback", async () => {
    state.request.mockResolvedValue({ t0032kwa29w: SAMPLE_URLS });
    const playback = await mv_url({ vid: "t0032kwa29w" });
    expect(state.request).toHaveBeenCalledWith(
      "gosrf.Stream.MvUrlProxy",
      "GetMvUrls",
      { vids: ["t0032kwa29w"], request_type: 10001 },
      { session: false },
    );
    expect(playback).toMatchObject({
      source: "qqmusic",
      vid: "t0032kwa29w",
      streams: [{ id: "10" }, { id: "20" }],
    });
  });

  it("取链空条目返回空 streams 而非抛错", async () => {
    state.request.mockResolvedValue({ vid1: { mp4: [{ code: 1000, filetype: 40 }] } });
    expect(await mv_url({ vid: "vid1" })).toEqual({
      source: "qqmusic",
      vid: "vid1",
      streams: [],
    });
  });

  it("缺 vid 参数直接返回 400", async () => {
    expect(await mv_url({})).toEqual({ code: 400, message: "vid required" });
    expect(state.request).not.toHaveBeenCalled();
  });
});

describe("mv_comments", () => {
  /** 2026-12 实测评论回包脱敏样本 */
  const sampleData = (seqNo: string) => ({
    CommentList: {
      Comments: [
        {
          CmId: "c1",
          Nick: "测试用户",
          Content: "因为看了MV才喜欢这歌",
          Avatar: "http://thirdqq.qlogo.cn/g",
          PraiseNum: 829,
          ReplyCnt: 7,
          EncryptUin: "oKcl",
          Location: "",
          PubTime: 1464146336,
          SeqNo: seqNo,
        },
      ],
      Total: 35,
      HasMore: 1,
    },
  });

  it("热评走 GetHotCommentList 且 BizType=5（MV 身份）", async () => {
    state.request.mockResolvedValue(sampleData("s1"));
    const page = await mv_comments({ vid: "p0011tzl846", type: "hot", page: 1, limit: 20 });
    expect(state.request).toHaveBeenCalledWith(
      "music.globalComment.CommentRead",
      "GetHotCommentList",
      {
        BizType: 5,
        BizId: "p0011tzl846",
        LastCommentSeqNo: "",
        PageSize: 20,
        PageNum: 0,
        PicEnable: 1,
        HotType: 1,
        WithAirborne: 0,
      },
      { session: false },
    );
    expect(page).toMatchObject({
      list: [
        {
          id: "c1",
          userName: "测试用户",
          text: "因为看了MV才喜欢这歌",
          avatar: "https://thirdqq.qlogo.cn/g",
          likedCount: 829,
          replyTotal: 7,
          time: 1464146336000,
        },
      ],
      total: 35,
      page: 1,
      limit: 20,
      hasMore: true,
      nextCursor: "s1",
    });
  });

  it("最新评论走 GetNewCommentList 且游标透传 LastCommentSeqNo", async () => {
    state.request.mockResolvedValue({ CommentList: { Comments: [], Total: 74360, HasMore: 1 } });
    const page = await mv_comments({
      vid: "t0032kwa29w",
      type: "new",
      page: 2,
      limit: 5,
      cursor: "1710164755349536769",
    });
    expect(state.request).toHaveBeenCalledWith(
      "music.globalComment.CommentRead",
      "GetNewCommentList",
      expect.objectContaining({
        BizType: 5,
        BizId: "t0032kwa29w",
        LastCommentSeqNo: "1710164755349536769",
        PageNum: 1,
        PageSize: 5,
      }),
      { session: false },
    );
    expect(page).toMatchObject({
      list: [],
      total: 74360,
      page: 2,
      limit: 5,
      hasMore: true,
    });
    expect(page).not.toHaveProperty("nextCursor");
  });

  it("缺 vid 参数直接返回 400", async () => {
    expect(await mv_comments({})).toEqual({ code: 400, message: "vid required" });
    expect(state.request).not.toHaveBeenCalled();
  });
});

describe("mv_search", () => {
  /** modules/search 歌曲映射样例：mvVid 齐全 / 缺失 / 重复 */
  const song = (overrides: Record<string, unknown>) => overrides;

  it("复用歌曲搜索（type=0）并把 mvVid 非空歌曲转为 MvInfo 候选", async () => {
    state.search.mockResolvedValue({
      code: 200,
      total: 3,
      songs: [
        song({
          mvVid: "t0032kwa29w",
          name: "说好不哭 (with 五月天阿信)",
          artists: [
            { mid: "0025NhlN2yWrP4", name: "周杰伦" },
            { name: "" },
            { name: "五月天 阿信" },
          ],
          cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M000xxx.jpg",
        }),
        song({ mvVid: "", name: "无 MV 的歌" }),
        song({ mvVid: "t0032kwa29w", name: "重复 vid" }),
        song({ name: "缺 mvVid 字段" }),
      ],
    });
    const mvs = await mv_search({ keywords: "说好不哭", page: 1, limit: 30 });
    expect(state.search).toHaveBeenCalledWith({
      keywords: "说好不哭",
      type: 0,
      page: 1,
      limit: 30,
    });
    expect(mvs).toEqual([
      {
        source: "qqmusic",
        vid: "t0032kwa29w",
        title: "说好不哭 (with 五月天阿信)",
        artists: [{ id: "0025NhlN2yWrP4", name: "周杰伦" }, { name: "五月天 阿信" }],
        commentsSupported: true,
        cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M000xxx.jpg",
      },
    ]);
  });

  it("搜索非 200 视为空候选数组", async () => {
    state.search.mockResolvedValue({ code: 400, message: "keywords required" });
    expect(await mv_search({ keywords: "x" })).toEqual([]);
    state.search.mockRejectedValue(new Error("network down"));
    await expect(mv_search({ keywords: "x" })).rejects.toThrow("network down");
  });

  it("缺 keywords 参数直接返回 400 且不发起搜索", async () => {
    expect(await mv_search({})).toEqual({ code: 400, total: 0, message: "keywords required" });
    expect(state.search).not.toHaveBeenCalled();
  });
});
