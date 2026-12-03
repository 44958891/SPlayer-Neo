// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  commentPage: vi.fn(),
}));

vi.mock("../core/request", () => ({
  mgRequest: state.request,
  MiguRequestError: class extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(`migu ${code}: ${message}`);
      this.code = code;
    }
  },
}));
vi.mock("./comment", () => ({
  // 既有歌曲评论翻页语义已在 comment.spec 覆盖，这里只验证 MV 身份参数的透传
  fetchMgCommentPage: state.commentPage,
}));

import {
  mv_comments,
  mv_info,
  mv_search,
  mv_url,
  parseMgMvDurationMs,
  transformMgMvSearchVideo,
  transformMvInfo,
  transformMvPlayback,
  type MgMvResource,
} from "./mv";

beforeEach(() => {
  state.request.mockReset();
  state.commentPage.mockReset();
});

/** 2026-12 实测搜索回包脱敏样本：圣诞星（feat. 杨瑞代） */
const SAMPLE_SEARCH_VIDEO = {
  contentId: "600906000000423829",
  copyrightId: "600547Y0514",
  title: "圣诞星（feat. 杨瑞代）",
  resourceType: "D",
  songId: "1140505222",
  showResolution: "16:9",
  showImg: "https://d.musicapp.migu.cn/data/oss/resource/00/2t/1q/cover.webp",
  user: [{ type: 2, nickName: "周杰伦", videoUserId: "112" }],
  duration: 188000,
  rateFormats: [
    { formatType: "PQ", formatDesc: "标清" },
    { formatType: "HQ", formatDesc: "高清" },
    { formatType: "SQ", formatDesc: "1080P" },
  ],
  isVip: 0,
};

/** 2026-12 实测详情回包脱敏样本（URL 仅保留相对路径形态） */
const SAMPLE_RESOURCE: MgMvResource = {
  contentId: "600906000000423829",
  copyrightId: "600547Y0514",
  songId: "1140505222",
  songName: "圣诞星（feat. 杨瑞代）",
  singer: "周杰伦",
  singerId: "112",
  imgs: [
    {
      imgSizeType: "02",
      img: "https://d.musicapp.migu.cn/data/oss/resource/00/2t/1q/cover02.webp",
    },
    {
      imgSizeType: "03",
      img: "https://d.musicapp.migu.cn/data/oss/resource/00/2t/1q/cover03.webp",
    },
  ],
  migumvDuration: "00:03:08",
  opNumItem: { playNum: 5262735, commentNum: 492 },
  rateFormats: [
    { formatType: "PQ", size: "26385223", url: "/rel/pq.mp4" },
    { formatType: "HQ", size: "49310941", url: "/rel/hq.mp4" },
    { formatType: "SQ", size: "90509909", url: "/rel/sq.mp4" },
  ],
};

describe("transformMgMvSearchVideo", () => {
  it("搜索条目转 MvInfo：毫秒时长、歌手取自 user、评论能力显式 true", () => {
    const info = transformMgMvSearchVideo(SAMPLE_SEARCH_VIDEO);
    expect(info).toMatchObject({
      source: "migu",
      vid: "600906000000423829",
      title: "圣诞星（feat. 杨瑞代）",
      durationMs: 188000,
      cover: SAMPLE_SEARCH_VIDEO.showImg,
      commentsSupported: true,
    });
    expect(info?.artists).toEqual([{ id: "112", name: "周杰伦" }]);
  });

  it("缺 contentId 或标题返回 null", () => {
    expect(transformMgMvSearchVideo({ ...SAMPLE_SEARCH_VIDEO, contentId: "" })).toBeNull();
    expect(transformMgMvSearchVideo({ ...SAMPLE_SEARCH_VIDEO, title: " " })).toBeNull();
    expect(transformMgMvSearchVideo(undefined)).toBeNull();
  });
});

describe("parseMgMvDurationMs", () => {
  it("解析 HH:MM:SS 与 MM:SS 两种实测口径", () => {
    expect(parseMgMvDurationMs("00:03:08")).toBe(188000);
    expect(parseMgMvDurationMs("03:08")).toBe(188000);
  });

  it("非法输入返回 undefined", () => {
    expect(parseMgMvDurationMs(undefined)).toBeUndefined();
    expect(parseMgMvDurationMs("3:08:0.5:x")).toBeUndefined();
  });
});

describe("transformMvInfo", () => {
  it("详情转 MvInfo：歌手拆分带 id、封面取 03 档、播放量来自 opNumItem", () => {
    const info = transformMvInfo("600906000000423829", SAMPLE_RESOURCE);
    expect(info).toMatchObject({
      source: "migu",
      vid: "600906000000423829",
      title: "圣诞星（feat. 杨瑞代）",
      durationMs: 188000,
      playCount: 5262735,
      commentsSupported: true,
    });
    expect(info?.artists).toEqual([{ id: "112", name: "周杰伦" }]);
    expect(info?.cover).toBe("https://d.musicapp.migu.cn/data/oss/resource/00/2t/1q/cover03.webp");
  });

  it("多歌手按分隔符拆分，singerId 数量不齐时不猜映射", () => {
    const info = transformMvInfo("1", {
      ...SAMPLE_RESOURCE,
      singer: "周杰伦/杨瑞代",
      singerId: "112",
    });
    expect(info?.artists).toEqual([{ name: "周杰伦" }, { name: "杨瑞代" }]);
  });

  it("缺 songName（不存在/已下架）返回 null", () => {
    expect(transformMvInfo("1", { ...SAMPLE_RESOURCE, songName: "" })).toBeNull();
    expect(transformMvInfo("1", undefined)).toBeNull();
  });
});

describe("transformMvPlayback", () => {
  it("相对地址按 CDN 前缀解析，体积透传，档位用通用 PQ/HQ/SQ 不猜分辨率，宽高不臆测", () => {
    const playback = transformMvPlayback("600906000000423829", SAMPLE_RESOURCE);
    expect(playback?.vid).toBe("600906000000423829");
    expect(playback?.streams.map((stream) => [stream.id, stream.label])).toEqual([
      ["PQ", "PQ"],
      ["HQ", "HQ"],
      ["SQ", "SQ"],
    ]);
    expect(playback?.streams[0]).toMatchObject({
      url: "https://freevod.nf.migu.cn/rel/pq.mp4",
      format: "mp4",
      sizeBytes: 26385223,
    });
    expect(
      playback?.streams.every(
        (stream) => stream.width === undefined && stream.height === undefined,
      ),
    ).toBe(true);
    // 地址无签名时效
    expect(playback?.expiresAt).toBeUndefined();
  });

  it("绝对 http(s) 与协议相对地址原样可用", () => {
    const playback = transformMvPlayback("1", {
      rateFormats: [
        { formatType: "PQ", url: "https://freevod.nf.migu.cn/abs.mp4" },
        { formatType: "HQ", url: "//freevod.nf.migu.cn/proto-rel.mp4" },
      ],
    });
    expect(playback?.streams.map((stream) => stream.url)).toEqual([
      "https://freevod.nf.migu.cn/abs.mp4",
      "https://freevod.nf.migu.cn/proto-rel.mp4",
    ]);
  });

  it("非法协议与空地址过滤；重复 id 保留首个有效项（非法条目不占位）；顺序保持上游低档在前", () => {
    const playback = transformMvPlayback("1", {
      rateFormats: [
        { formatType: "SQ", url: "https://freevod.nf.migu.cn/sq.mp4", size: "0" },
        { formatType: "PQ", url: "ftp://cdn.example/x.mp4" },
        { formatType: "HQ", url: "" },
        { formatType: "", url: "https://freevod.nf.migu.cn/noid.mp4" },
        { formatType: "PQ", url: "https://freevod.nf.migu.cn/late-dup.mp4" },
        { formatType: "HQ", url: "https://freevod.nf.migu.cn/hq.mp4" },
      ],
    });
    expect(playback?.streams.map((stream) => [stream.id, stream.url])).toEqual([
      ["SQ", "https://freevod.nf.migu.cn/sq.mp4"],
      ["PQ", "https://freevod.nf.migu.cn/late-dup.mp4"],
      ["HQ", "https://freevod.nf.migu.cn/hq.mp4"],
    ]);
    // 体积非法值不透传
    expect(playback?.streams.every((stream) => stream.sizeBytes === undefined)).toBe(true);
  });

  it("无任何可用档位返回 null", () => {
    expect(transformMvPlayback("1", { ...SAMPLE_RESOURCE, rateFormats: [] })).toBeNull();
  });
});

describe("模块调用", () => {
  it("mv_search 过滤无效条目并按 limit 截断", async () => {
    state.request.mockResolvedValue({
      code: "000000",
      data: {
        items: [
          { video: SAMPLE_SEARCH_VIDEO },
          { video: { ...SAMPLE_SEARCH_VIDEO, contentId: "" } },
          { video: { ...SAMPLE_SEARCH_VIDEO, contentId: "600906000000000002", title: "另一首" } },
        ],
      },
    });
    const list = await mv_search({ keywords: "周杰伦", limit: 1 });
    expect(state.request).toHaveBeenCalledWith(expect.stringContaining("bmw/search/video/v1.0"));
    expect(list).toHaveLength(1);
    expect(list[0]?.vid).toBe("600906000000423829");
  });

  it("mv_search 空 keywords 不发请求", async () => {
    expect(await mv_search({ keywords: " " })).toEqual([]);
    expect(state.request).not.toHaveBeenCalled();
  });

  it("mv_info 请求 resourceinfo.do（resourceType=D）并转标准对象", async () => {
    state.request.mockResolvedValue({ code: "000000", resource: [SAMPLE_RESOURCE] });
    const info = await mv_info({ vid: "600906000000423829" });
    expect(state.request).toHaveBeenCalledWith(
      expect.stringContaining("resourceinfo.do?resourceId=600906000000423829&resourceType=D"),
    );
    expect(info.title).toBe("圣诞星（feat. 杨瑞代）");
  });

  it("mv_info 业务码异常抛真实错误", async () => {
    state.request.mockResolvedValue({ code: "404001", info: "not found" });
    await expect(mv_info({ vid: "1" })).rejects.toThrow("migu 404001");
  });

  it("mv_info 无 songName 抛 MV 不存在", async () => {
    state.request.mockResolvedValue({ code: "000000", resource: [{ contentId: "1" }] });
    await expect(mv_info({ vid: "1" })).rejects.toThrow("MV 不存在或已下架");
  });

  it("mv_url 无可用档位回空 streams 数组而非报错", async () => {
    state.request.mockResolvedValue({ code: "000000", resource: [{ contentId: "1" }] });
    expect(await mv_url({ vid: "1" })).toEqual({ source: "migu", vid: "1", streams: [] });
  });

  it("mv_comments 以 resourceType=D 透传 MV 身份", async () => {
    state.commentPage.mockResolvedValue({ list: [], total: 0, page: 1, limit: 20, hasMore: false });
    await mv_comments({ vid: "600906000000423829", type: "hot", page: 1, limit: 20 });
    expect(state.commentPage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "600906000000423829", type: "hot" }),
      "D",
    );
  });

  it("缺 vid 直接拒绝", async () => {
    await expect(mv_info({})).rejects.toThrow("vid required");
    await expect(mv_url({})).rejects.toThrow("vid required");
    await expect(mv_comments({})).rejects.toThrow("vid required");
  });
});
