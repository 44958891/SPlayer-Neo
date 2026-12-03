// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { kgRequest } from "../core/request";
import {
  mv_comments,
  mv_info,
  mv_search,
  mv_url,
  transformMvSearchItem,
  transformTrackerInfo,
  transformTrackerPlayback,
  type KgMvSearchItem,
  type KgMvTrackerBody,
} from "./mv";

vi.mock("../core/request", () => ({ kgRequest: vi.fn(), kgGatewayRequest: vi.fn() }));
vi.mock("@main/store", () => ({ store: { get: vi.fn() } }));

beforeEach(() => {
  vi.mocked(kgRequest).mockReset();
});

/** 2026-12 实测搜索回包脱敏样本（说好不哭 with 五月天阿信） */
const SAMPLE_SEARCH_ITEM: KgMvSearchItem = {
  filename: "说好不哭(with 五月天阿信)",
  publishdate: "2019-09-16 23:00:00",
  hash: "9ad22c403a0f68252d4acb16c36ba0d8",
  historyheat: 29333977,
  singername: "周杰伦",
  album_id: "58849245",
  duration: 231,
  intro: "Jay式心疼情歌重磅回归",
  imgurl: "http://imge.kugou.com/mvhdpic/{size}/20220222/pic.jpg",
};

/** 2026-12 实测 trackermv 回包脱敏样本（tkhd 实测 sd=768x432/hd=960x540/sq=1280x720/rq=1920x1080） */
const SAMPLE_TRACKER: KgMvTrackerBody = {
  singer: "周杰伦",
  songname: "说好不哭",
  track: 3,
  status: 1,
  type: 1,
  mvdata: {
    sq: {
      downurl: "http://fsmvpc.kugou.com/sq.mp4",
      hash: "7af8dc647283441d6813c0319ce80ce1",
      timelength: 231292,
      filesize: 61738121,
      bitrate: 2134587,
    },
    rq: {
      downurl: "http://fsmvpc.kugou.com/rq.mp4",
      hash: "b510b35a56b4714c879d6e86797a13a6",
      timelength: 231292,
      filesize: 119492627,
      bitrate: 4131441,
    },
    sd: { downurl: "http://fsmvpc.kugou.com/sd.mp4", timelength: 231292, filesize: 18346515 },
    hd: { downurl: "", timelength: 231292, filesize: 32801686 },
  },
};

describe("transformMvSearchItem / mv_search", () => {
  it("搜索条目转 MvInfo：hash 为 vid、封面 {size} 填 480、时长秒转毫秒、北京时间发布时间、评论显式不支持", () => {
    expect(transformMvSearchItem(SAMPLE_SEARCH_ITEM)).toEqual({
      source: "kugou",
      vid: "9ad22c403a0f68252d4acb16c36ba0d8",
      title: "说好不哭(with 五月天阿信)",
      artists: [{ name: "周杰伦" }],
      cover: "https://imge.kugou.com/mvhdpic/480/20220222/pic.jpg",
      description: "Jay式心疼情歌重磅回归",
      durationMs: 231000,
      publishTime: new Date("2019-09-16T23:00:00+08:00").getTime(),
      commentsSupported: false,
    });
  });

  it("多歌手按分隔拆分，缺 hash 的条目丢弃", () => {
    expect(
      transformMvSearchItem({ ...SAMPLE_SEARCH_ITEM, singername: "五月天、周杰伦" })?.artists,
    ).toEqual([{ name: "五月天" }, { name: "周杰伦" }]);
    expect(transformMvSearchItem({ ...SAMPLE_SEARCH_ITEM, hash: "" })).toBeNull();
    expect(transformMvSearchItem({})).toBeNull();
  });

  it("mv_search 拼接 mobilecdn MV 搜索 URL 并返回 MvInfo[]", async () => {
    vi.mocked(kgRequest).mockResolvedValue({
      status: 1,
      errcode: 0,
      data: { total: 500, info: [SAMPLE_SEARCH_ITEM, { hash: "h2" }] },
    });
    const list = await mv_search({ keywords: "说好不哭", page: 2, limit: 3 });
    expect(kgRequest).toHaveBeenCalledWith(
      "http://mobilecdn.kugou.com/api/v3/search/mv?keyword=%E8%AF%B4%E5%A5%BD%E4%B8%8D%E5%93%AD&page=2&pagesize=3&format=json",
    );
    expect(list).toEqual([transformMvSearchItem(SAMPLE_SEARCH_ITEM)]);
  });

  it("缺 keywords 返回 400", async () => {
    expect(await mv_search({})).toEqual({ code: 400, message: "keywords required" });
    expect(kgRequest).not.toHaveBeenCalled();
  });
});

describe("transformTrackerInfo / mv_info", () => {
  it("trackermv 回包转 MvInfo：songname/singer/durationMs 取自档位、评论显式不支持", () => {
    expect(transformTrackerInfo("9ad22c403a0f68252d4acb16c36ba0d8", SAMPLE_TRACKER)).toEqual({
      source: "kugou",
      vid: "9ad22c403a0f68252d4acb16c36ba0d8",
      title: "说好不哭",
      artists: [{ name: "周杰伦" }],
      durationMs: 231292,
      commentsSupported: false,
    });
  });

  it("缺 songname 或全档为空返回 null", () => {
    expect(transformTrackerInfo("h", { ...SAMPLE_TRACKER, songname: "" })).toBeNull();
    expect(transformTrackerInfo("h", { singer: "x", mvdata: {} })).toBeNull();
    expect(transformTrackerInfo("h", {})).toBeNull();
  });

  it("mv_info 按 md5(大写hash+kugoumvcloud) 拼 trackermv URL", async () => {
    vi.mocked(kgRequest).mockResolvedValue(SAMPLE_TRACKER);
    await mv_info({ vid: "9ad22c403a0f68252d4acb16c36ba0d8" });
    const url = vi.mocked(kgRequest).mock.calls[0]?.[0] as string;
    expect(url).toMatch(
      /^http:\/\/trackermv\.kugou\.com\/interface\/index\/cmd=100&hash=9AD22C403A0F68252D4ACB16C36BA0D8&key=[0-9a-f]{32}&pid=6&ext=mp4&ismp3=0$/,
    );
    // key 固定值：md5("9AD22C403A0F68252D4ACB16C36BA0D8kugoumvcloud")
    expect(url).toContain("key=6b6be8abce550940d657ec6e69149f2a");
  });

  it("不存在或已下架时抛错", async () => {
    vi.mocked(kgRequest).mockResolvedValue({ status: 1 });
    await expect(mv_info({ vid: "ffffffffffffffffffffffffffffffff" })).rejects.toThrow(
      "MV 不存在或已下架",
    );
  });

  it("缺 vid 返回 400", async () => {
    expect(await mv_info({})).toEqual({ code: 400, message: "vid required" });
    expect(kgRequest).not.toHaveBeenCalled();
  });
});

describe("transformTrackerPlayback / mv_url", () => {
  it("按 sd→hd→sq→rq 顺序输出有直链的档位，空 downurl 丢弃，带文件大小", () => {
    const playback = transformTrackerPlayback("9ad22c403a0f68252d4acb16c36ba0d8", SAMPLE_TRACKER);
    expect(playback).toEqual({
      source: "kugou",
      vid: "9ad22c403a0f68252d4acb16c36ba0d8",
      streams: [
        {
          id: "sd",
          label: "SD",
          url: "http://fsmvpc.kugou.com/sd.mp4",
          format: "mp4",
          sizeBytes: 18346515,
        },
        {
          id: "sq",
          label: "SQ",
          url: "http://fsmvpc.kugou.com/sq.mp4",
          format: "mp4",
          sizeBytes: 61738121,
        },
        {
          id: "rq",
          label: "RQ",
          url: "http://fsmvpc.kugou.com/rq.mp4",
          format: "mp4",
          sizeBytes: 119492627,
        },
      ],
    });
  });

  it("全档为空时 streams 为空数组", () => {
    expect(transformTrackerPlayback("h", { songname: "x", mvdata: {} })).toEqual({
      source: "kugou",
      vid: "h",
      streams: [],
    });
    expect(transformTrackerPlayback("h", {})).toEqual({ source: "kugou", vid: "h", streams: [] });
  });

  it("mv_url 返回 MvPlayback", async () => {
    vi.mocked(kgRequest).mockResolvedValue(SAMPLE_TRACKER);
    const playback = await mv_url({ vid: "9ad22c403a0f68252d4acb16c36ba0d8" });
    expect(playback).toMatchObject({
      source: "kugou",
      streams: [{ id: "sd" }, { id: "sq" }, { id: "rq" }],
    });
  });

  it("缺 vid 返回 400", async () => {
    expect(await mv_url({})).toEqual({ code: 400, message: "vid required" });
    expect(kgRequest).not.toHaveBeenCalled();
  });
});

describe("mv_comments", () => {
  it("酷狗无 MV 专属评论接口，显式抛错而非用歌曲评论冒充", async () => {
    await expect(mv_comments({ vid: "h", type: "hot", page: 1, limit: 20 })).rejects.toThrow(
      "酷狗暂无 MV 专属评论接口",
    );
    expect(kgRequest).not.toHaveBeenCalled();
  });
});
