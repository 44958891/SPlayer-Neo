/**
 * 头像 provider 行为测试
 *
 * 只断言对外合同（resolved / ambiguous / candidates / 网络错误 / 调用次数），
 * 不探内部评分；平台接口全部走注入桩，不触网。
 */

import { describe, expect, it, vi } from "vitest";
import {
  ArtistAvatarNetworkError,
  createArtistAvatarProviders,
  type ArtistAvatarApis,
} from "./providers";

/** 构造网易 search(artists) 响应行 */
const ncRow = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id: Number(id),
  name,
  picUrl: `https://p1.music.126.net/x==/${id}.jpg`,
  img1v1Url: `https://p2.music.126.net/y==/${id}v1.jpg`,
  alias: [],
  albumSize: 10,
  ...extra,
});

/** 构造网易 search(artists) 成功响应 */
const ncSearchBody = (artists: unknown[]) => ({
  status: 200,
  body: { code: 200, result: { artists } },
});

/** 构造网易 artists 详情响应 */
const ncDetail = (artist: Record<string, unknown>, hotSongs: unknown[]) => ({
  status: 200,
  body: { code: 200, artist: { img1v1Url: "", picUrl: "", ...artist }, hotSongs },
});

const ncSong = (name: string, album: string, dt: number) => ({ name, dt, al: { name: album } });

/** 构造 QQ search(type=9) 响应 */
const qqBody = (artists: unknown[]) => ({
  code: 200,
  artists: artists.map((a: any) => ({
    id: a.mid,
    name: a.name,
    cover: `https://y.gtimg.cn/music/photo_new/T001R150x150M000${a.pic ?? a.mid}.jpg`,
    albumCount: a.albumCount ?? 1,
  })),
});

/** 构造 QQ artist 详情响应 */
const qqDetail = (songs: unknown[], albums: string[] = []) => ({
  code: 200,
  artist: { mid: "m0", name: "x", songCount: songs.length, albumCount: albums.length },
  songs,
  albums: albums.map((name) => ({ id: `al_${name}`, name })),
});

const qqSong = (name: string, album: string, duration: number) => ({ name, album, duration });

/** QQ 真实空结果 */
const qqEmpty = { code: 200, artists: [] };

/** By2 本地代表曲目（网易云实测值） */
const by2Evidence = {
  representativeTracks: [
    { name: "我知道", album: "Twins", duration: 245952 },
    { name: "爱丫爱丫", album: "16未成年", duration: 234024 },
  ],
};

/** F.I.R 本地代表曲目 */
const firEvidence = {
  representativeTracks: [
    { name: "Lydia", album: "F.I.R同名专辑", duration: 260000 },
    { name: "我们的爱", album: "F.I.R同名专辑", duration: 271000 },
  ],
};

describe("歌手头像 provider", () => {
  it("精选集专辑不同但歌名和时长吻合时仍能确认歌手", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (name) =>
        name === "search"
          ? ncSearchBody([ncRow("11363", "动力火车")])
          : ncDetail({ name: "动力火车" }, [ncSong("当", "就是红 光辉全记录", 293000)]),
      qq: async () => qqEmpty,
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "动力火车",
      representativeTracks: [{ name: "当", album: "有一份伤心", duration: 293826 }],
    });
    expect(result.resolved?.id).toBe("11363");
  });

  it("专辑不同且时长无法核对时不凭同名歌曲确认歌手", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (name) =>
        name === "search"
          ? ncSearchBody([ncRow("11363", "动力火车")])
          : ncDetail({ name: "动力火车" }, [ncSong("当", "其他专辑", 0)]),
      qq: async () => qqEmpty,
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "动力火车",
      representativeTracks: [{ name: "当", album: "有一份伤心", duration: 293826 }],
    });
    expect(result.resolved).toBeUndefined();
  });
  it("同名候选不盲取第一名：按代表歌曲认出真 By2，2by2 不入选", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (name, params) => {
        if (name === "search")
          return ncSearchBody([
            ncRow("31949282", "2by2", { albumSize: 2 }),
            ncRow("11097", "By2", { albumSize: 65 }),
          ]);
        if (params.id === "11097")
          return ncDetail({ name: "By2", img1v1Url: "https://p2.music.126.net/real11097.jpg" }, [
            ncSong("我知道", "Twins", 245952),
            ncSong("爱丫爱丫", "16未成年", 234024),
          ]);
        return ncDetail({ name: "2by2" }, [
          ncSong("Yaad Satati Hai", "Yaad Satati Hai", 210111),
          ncSong("2 Flowers", "New Ones", 200594),
        ]);
      },
      qq: vi.fn(),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      ...by2Evidence,
    });
    expect(result.resolved?.id).toBe("11097");
    expect(result.resolved?.platform).toBe("netease");
    expect(result.resolved?.avatar).toContain("11097");
    expect(result.ambiguous).toBe(false);
    expect(result.candidates.map((c) => c.id)).toContain("31949282");
    expect(apis.qq).not.toHaveBeenCalled();
  });

  it("Tank 没有作品证据时即使只有一个同名候选也不自动选图", async () => {
    const result = await createArtistAvatarProviders({
      netease: async () => ncSearchBody([ncRow("111", "Tank")]),
      qq: async () => qqEmpty,
    }).searchArtistAvatarCandidates({ name: "Tank" });
    expect(result.resolved).toBeUndefined();
    expect(result.candidates.map((candidate) => candidate.id)).toContain("111");
  });

  it("短英文名归一化同名但身份不同：无证据时歧义保留旧图，不自动合并", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100)
          return ncSearchBody([
            ncRow("11562", "F.I.R.", { alias: ["飞儿乐团"], albumSize: 26 }),
            ncRow("14229713", "F.i.r", { picUrl: null, albumSize: 3 }),
          ]);
        return ncDetail({}, []);
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "F.I.R",
    });
    // 两个平台实体归一化后同名，无证据不可认定
    expect(result.ambiguous).toBe(true);
    expect(result.resolved).toBeUndefined();
    const ids = result.candidates.map((c) => c.id);
    expect(ids).toContain("11562");
    expect(ids).toContain("14229713");
  });

  it("Tank 同名候选按三国恋作品证据区分，拒绝另一位同名歌手", async () => {
    const result = await createArtistAvatarProviders({
      netease: async (module, params) =>
        module === "search"
          ? ncSearchBody([ncRow("111", "Tank"), ncRow("222", "TANK")])
          : ncDetail(
              { name: "Tank" },
              params.id === "222"
                ? [ncSong("三国恋", "Fighting！生存之道", 246000)]
                : [ncSong("Maybe I Deserve", "Force of Nature", 260000)],
            ),
      qq: async () => qqEmpty,
    }).searchArtistAvatarCandidates({
      name: "Tank",
      representativeTracks: [{ name: "三国恋", album: "Fighting！生存之道", duration: 246174 }],
    });
    expect(result.resolved?.id).toBe("222");
  });

  it("代表歌曲核对后认出 F.I.R.，别名仅参与排序，不同ID各自独立保留", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100)
          return ncSearchBody([
            ncRow("11562", "F.I.R.", { alias: ["飞儿乐团"], albumSize: 26 }),
            ncRow("14229713", "F.i.r", { picUrl: null, albumSize: 3 }),
          ]);
        if (params.id === "11562")
          return ncDetail({ name: "F.I.R.", alias: ["飞儿乐团"] }, [
            ncSong("Lydia", "F.I.R同名专辑", 260000),
            ncSong("我们的爱", "F.I.R同名专辑", 271000),
          ]);
        return ncDetail({ name: "F.i.r" }, [ncSong("别的歌", "别的专辑", 180000)]);
      },
      qq: vi.fn(),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "F.I.R",
      aliases: ["飞儿乐团"],
      ...firEvidence,
    });
    expect(result.resolved?.id).toBe("11562");
    expect(result.resolved?.aliases).toContain("飞儿乐团");
    // 身份不合并：另一实体仍以独立候选存在
    expect(result.candidates.some((c) => c.id === "14229713")).toBe(true);
    expect(apis.qq).not.toHaveBeenCalled();
  });

  it("网易无果走 QQ 兜底：成员/噪声候选不误配", async () => {
    const apis: ArtistAvatarApis = {
      netease: async () => ncSearchBody([]),
      qq: async (name, params) => {
        if (name === "search" && params.type === 9)
          return qqBody([
            { mid: "000Z1Ow71FFutX", name: "BY2", albumCount: 66 },
            { mid: "001GZuTp28Ba04", name: "Miko孙涵 (BY2成员)", albumCount: 3 },
            { mid: "001z2JmX09LLgL", name: "汪苏泷", albumCount: 122 },
          ]);
        if (params.mid === "000Z1Ow71FFutX")
          return qqDetail(
            [qqSong("我知道", "Twins", 245000), qqSong("爱丫爱丫", "16未成年", 234000)],
            ["Twins", "16未成年"],
          );
        return qqDetail([qqSong("别的", "别的", 200000)]);
      },
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      ...by2Evidence,
    });
    expect(result.resolved?.platform).toBe("qqmusic");
    expect(result.resolved?.id).toBe("000Z1Ow71FFutX");
    expect(result.resolved?.avatar).toContain("y.gtimg.cn");
    const ids = result.candidates.map((c) => c.id);
    expect(ids).toContain("001GZuTp28Ba04");
    expect(ids).toContain("001z2JmX09LLgL");
  });

  it("两个候选都被证据确认时判歧义，保留旧图兜底", async () => {
    const sameEvidence = [
      ncSong("我知道", "Twins", 245952),
      ncSong("爱丫爱丫", "16未成年", 234024),
    ];
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100)
          return ncSearchBody([
            ncRow("1", "By2", { albumSize: 65 }),
            ncRow("2", "By2", { albumSize: 9 }),
          ]);
        return ncDetail({ name: "By2" }, sameEvidence);
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      ...by2Evidence,
    });
    expect(result.ambiguous).toBe(true);
    expect(result.resolved).toBeUndefined();
  });

  it("网易默认灰头像不算有图：唯一全等候选也不解析", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100)
          return ncSearchBody([
            ncRow("999", "小众歌手", {
              picUrl: null,
              img1v1Url: "https://p2.music.126.net/6y-UleORITEDbvrOLV0Q8A==/5639395138885805.jpg",
            }),
          ]);
        return ncDetail({}, []);
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "小众歌手",
    });
    expect(result.resolved).toBeUndefined();
    expect(result.ambiguous).toBe(true);
    expect(result.candidates[0]?.avatar).toBe("");
  });

  it("曲目名不做子串匹配：「晴天」不命中「晴天娃娃」", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100) return ncSearchBody([ncRow("1", "甲歌手")]);
        return ncDetail({ name: "甲歌手" }, [ncSong("晴天娃娃", "张三专辑", 240000)]);
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "甲歌手",
      representativeTracks: [{ name: "晴天", album: "张三专辑", duration: 240000 }],
    });
    expect(result.resolved).toBeUndefined();
    expect(result.ambiguous).toBe(true);
  });

  it("括注版本兼容：「我知道 (Live)」命中「我知道」", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100) return ncSearchBody([ncRow("1", "By2")]);
        return ncDetail({ name: "By2", img1v1Url: "https://p2.music.126.net/live-ok.jpg" }, [
          ncSong("我知道 (Live)", "Twins", 245952),
        ]);
      },
      qq: vi.fn(),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      representativeTracks: [{ name: "我知道", album: "Twins", duration: 245952 }],
    });
    expect(result.resolved?.id).toBe("1");
    expect(result.ambiguous).toBe(false);
  });

  it("excludeIds 过滤候选，limit 截断列表", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100)
          return ncSearchBody([ncRow("1", "甲"), ncRow("2", "乙"), ncRow("3", "丙")]);
        return ncDetail({}, []);
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const providers = createArtistAvatarProviders(apis);
    const filtered = await providers.searchArtistAvatarCandidates({
      name: "甲",
      excludeIds: ["2"],
    });
    expect(filtered.candidates.map((c) => c.id)).not.toContain("2");
    const limited = await providers.searchArtistAvatarCandidates({ name: "甲", limit: 1 });
    expect(limited.candidates).toHaveLength(1);
  });

  it("known 平台ID直取：网易读详情，QQ 按官方直链构造且不同ID不共享头像", async () => {
    const apis: ArtistAvatarApis = {
      netease: async () =>
        ncDetail(
          { name: "By2", img1v1Url: "https://p2.music.126.net/nc11097.jpg", alias: ["BY2"] },
          [],
        ),
      qq: vi.fn(async () => ({
        code: 200,
        artist: { mid: "m", name: "BY2" },
        songs: [],
        albums: [],
      })),
    };
    const providers = createArtistAvatarProviders(apis);
    const nc = await providers.resolvePreferredAvatar({ platform: "netease", id: "11097" });
    expect(nc?.name).toBe("By2");
    expect(nc?.avatar).toBe("https://p2.music.126.net/nc11097.jpg?param=500y500");
    const qqA = await providers.resolvePreferredAvatar({
      platform: "qqmusic",
      id: "000Z1Ow71FFutX",
    });
    const qqB = await providers.resolvePreferredAvatar({
      platform: "qqmusic",
      id: "0010PLKl2Wgolz",
    });
    expect(qqA?.avatar).toBe(
      "https://y.gtimg.cn/music/photo_new/T001R500x500M000000Z1Ow71FFutX.jpg",
    );
    expect(qqB?.avatar).toBe(
      "https://y.gtimg.cn/music/photo_new/T001R500x500M0000010PLKl2Wgolz.jpg",
    );
    expect(qqA?.avatar).not.toBe(qqB?.avatar);
  });

  it("known 网易：传输/业务失败抛网络错误，code 200 但歌手不存在返回 null", async () => {
    const providers = createArtistAvatarProviders({
      netease: async () => ({ status: 200, body: { code: 403 } }),
      qq: vi.fn(),
    });
    await expect(
      providers.resolvePreferredAvatar({ platform: "netease", id: "1" }),
    ).rejects.toBeInstanceOf(ArtistAvatarNetworkError);
    const missing = createArtistAvatarProviders({
      netease: async () => ({ status: 200, body: { code: 200 } }),
      qq: vi.fn(),
    });
    expect(await missing.resolvePreferredAvatar({ platform: "netease", id: "1" })).toBeNull();
  });

  it("两源搜索都传输失败时抛网络错误，不当成无图", async () => {
    const netease = vi.fn(async () => {
      throw new Error("offline");
    });
    const qq = vi.fn(async () => {
      throw new Error("offline");
    });
    await expect(
      createArtistAvatarProviders({ netease, qq }).searchArtistAvatarCandidates({ name: "BY2" }),
    ).rejects.toBeInstanceOf(ArtistAvatarNetworkError);
  });

  it("网易业务码 403 不误判为无结果：QQ 兜底照常工作", async () => {
    const apis: ArtistAvatarApis = {
      netease: async () => ({ status: 200, body: { code: 403 } }),
      qq: async (name, params) => {
        if (name === "search" && params.type === 9)
          return qqBody([{ mid: "qq1", name: "BY2", albumCount: 66 }]);
        return qqDetail([qqSong("我知道", "Twins", 245952)], ["Twins"]);
      },
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      representativeTracks: [{ name: "我知道", album: "Twins", duration: 245952 }],
    });
    expect(result.resolved?.platform).toBe("qqmusic");
    expect(result.resolved?.id).toBe("qq1");
  });

  it("有候选但详情核对全部传输失败时抛网络错误，不当成不匹配", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (name) => {
        if (name === "search") return ncSearchBody([ncRow("1", "By2"), ncRow("2", "By2")]);
        throw new Error("offline");
      },
      qq: vi.fn(async () => qqEmpty),
    };
    await expect(
      createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
        name: "BY2",
        ...by2Evidence,
      }),
    ).rejects.toBeInstanceOf(ArtistAvatarNetworkError);
  });

  it("两源都真实为空时返回歧义而非网络错误", async () => {
    const apis: ArtistAvatarApis = {
      netease: async () => ncSearchBody([]),
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "不存在歌手",
    });
    expect(result.ambiguous).toBe(true);
    expect(result.candidates).toEqual([]);
  });

  it("候选全部名字不命中时不误判网络错误：保留候选并按歧义处理", async () => {
    const detail = vi.fn(async () => ncDetail({}, []));
    const apis: ArtistAvatarApis = {
      netease: async (name) => {
        if (name === "search") return ncSearchBody([ncRow("1", "张惠妹"), ncRow("2", "汪苏泷")]);
        return detail();
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "周杰伦",
      representativeTracks: [{ name: "晴天", album: "叶惠美", duration: 269000 }],
    });
    expect(result.ambiguous).toBe(true);
    expect(result.resolved).toBeUndefined();
    expect(result.candidates.map((c) => c.id)).toEqual(["1", "2"]);
    expect(detail).not.toHaveBeenCalled();
    expect(apis.qq).toHaveBeenCalled();
  });

  it("同层竞争者核对传输失败时不宣唯一胜者：按网络错误重试", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100)
          return ncSearchBody([
            ncRow("1", "By2", { albumSize: 65 }),
            ncRow("2", "By2", { albumSize: 9 }),
          ]);
        if (params.id === "1")
          return ncDetail({ name: "By2" }, [
            ncSong("我知道", "Twins", 245952),
            ncSong("爱丫爱丫", "16未成年", 234024),
          ]);
        throw new Error("offline");
      },
      qq: vi.fn(async () => qqEmpty),
    };
    await expect(
      createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
        name: "BY2",
        ...by2Evidence,
      }),
    ).rejects.toBeInstanceOf(ArtistAvatarNetworkError);
  });

  it("版本兼容名但时长差超 5s：同名不同版证据不足，不解析", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (_name, params) => {
        if (params.type === 100) return ncSearchBody([ncRow("1", "By2")]);
        return ncDetail({ name: "By2" }, [ncSong("我知道 (Live)", "Twins", 253952)]);
      },
      qq: vi.fn(async () => qqEmpty),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      representativeTracks: [{ name: "我知道", album: "Twins", duration: 245952 }],
    });
    expect(result.resolved).toBeUndefined();
    expect(result.ambiguous).toBe(true);
  });

  it("sourceMode both：网易胜者时 QQ 仍被搜索，两源候选都返回", async () => {
    const apis: ArtistAvatarApis = {
      netease: async (name, _params) => {
        if (name === "search") return ncSearchBody([ncRow("11097", "By2", { albumSize: 65 })]);
        return ncDetail({ name: "By2" }, [
          ncSong("我知道", "Twins", 245952),
          ncSong("爱丫爱丫", "16未成年", 234024),
        ]);
      },
      qq: async (name, params) => {
        if (name === "search" && params.type === 9)
          return qqBody([{ mid: "000Z1Ow71FFutX", name: "BY2", albumCount: 66 }]);
        return qqDetail([qqSong("我知道", "Twins", 245000)], ["Twins"]);
      },
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      sourceMode: "both",
      ...by2Evidence,
    });
    expect(result.resolved?.platform).toBe("netease");
    expect(result.resolved?.id).toBe("11097");
    const platforms = result.candidates.map((c) => c.platform);
    expect(platforms).toContain("netease");
    expect(platforms).toContain("qqmusic");
    expect(result.candidates.some((c) => c.id === "000Z1Ow71FFutX")).toBe(true);
  });

  it("空请求名直接歧义且不调用接口", async () => {
    const netease = vi.fn();
    const qq = vi.fn();
    const empty = await createArtistAvatarProviders({
      netease,
      qq,
    } as unknown as ArtistAvatarApis).searchArtistAvatarCandidates({ name: "  " });
    expect(empty.ambiguous).toBe(true);
    expect(empty.candidates).toEqual([]);
    expect(netease).not.toHaveBeenCalled();
    expect(qq).not.toHaveBeenCalled();
  });

  // ---- 酷狗 / 酷我 四源行为 ----

  /** 构造酷狗 search(type=9) 响应 */
  const kgBody = (artists: unknown[]) => ({
    code: 200,
    total: artists.length,
    artists: (artists as Array<Record<string, unknown>>).map((a) => ({
      id: a.id,
      name: a.name,
      cover: a.cover ?? `https://singerimg.kugou.com/uploadpic/softhead/300/${a.id ?? "x"}.jpg`,
      albumCount: a.albumCount ?? 1,
    })),
  });

  /** 构造酷狗 artist 详情响应 */
  const kgDetail = (artist: Record<string, unknown>, songs: unknown[], albums: string[] = []) => ({
    code: 200,
    artist: { id: "83926", name: "x", avatar: "", ...artist },
    songs,
    albums: albums.map((name) => ({ id: `al_${name}`, name })),
  });

  const kgSong = (name: string, album: string, duration: number) => ({ name, album, duration });

  /** 构造酷我 search(type=9) 响应 */
  const kwBody = (artists: unknown[]) => ({
    code: 200,
    total: artists.length,
    artists: (artists as Array<Record<string, unknown>>).map((a) => ({
      id: a.id,
      name: a.name,
      cover: a.cover ?? `https://img3.kuwo.cn/star/starheads/240/s4s/${a.id ?? "x"}.jpg`,
      albumCount: a.albumCount ?? 1,
    })),
  });

  /** 构造酷我歌曲搜索响应（artists 为适配层拆分后的多人列表） */
  const kwSongs = (
    songs: Array<{ name: string; artists: string[]; album: string; duration: number }>,
  ) => ({
    code: 200,
    total: songs.length,
    songs: songs.map((s) => ({
      id: "1",
      name: s.name,
      artist: s.artists.join("&"),
      artists: s.artists.map((name) => ({ id: name, name })),
      album: s.album,
      duration: s.duration,
    })),
  });

  it("手动候选名额优先覆盖各源，不被网易同名结果挤满", async () => {
    const result = await createArtistAvatarProviders({
      netease: async () =>
        ncSearchBody(Array.from({ length: 8 }, (_, i) => ncRow(String(i), "Tank"))),
      qq: async () => qqBody([{ singerMID: "qq1", singerName: "Tank" }]),
      kuwo: async () => kwBody([{ id: "119", name: "Tank吕建忠" }]),
    }).searchArtistAvatarCandidates({ name: "Tank", sourceMode: "both", limit: 6 });
    expect(result.candidates).toHaveLength(6);
    expect(
      result.candidates.some(
        (candidate) => candidate.platform === "kuwo" && candidate.id === "119",
      ),
    ).toBe(true);
  });

  it("网易/QQ 都不可用时酷狗兜底胜出：480px 官方头像与代表曲证据", async () => {
    const apis: ArtistAvatarApis = {
      netease: vi.fn(async () => {
        throw new Error("offline");
      }),
      qq: vi.fn(async () => ({ code: 502 })),
      kugou: async (name, params) => {
        if (name === "search" && params.type === 9)
          return kgBody([{ id: "83926", name: "BY2", albumCount: 71 }]);
        return kgDetail(
          {
            id: "83926",
            name: "BY2",
            avatar: "https://singerimg.kugou.com/uploadpic/softhead/300/20240507/a.jpg",
          },
          [kgSong("我知道", "Twins", 250070), kgSong("爱丫爱丫", "16未成年", 234024)],
          ["Twins", "16未成年"],
        );
      },
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      ...by2Evidence,
    });
    expect(result.resolved?.platform).toBe("kugou");
    expect(result.resolved?.id).toBe("83926");
    expect(result.resolved?.avatar).toContain("/480/");
    expect(result.ambiguous).toBe(false);
  });

  it("酷我凭歌手名单全等归属核对证据；同名不同歌手的曲目不误归", async () => {
    const apis: ArtistAvatarApis = {
      netease: vi.fn(async () => ncSearchBody([])),
      qq: vi.fn(async () => qqEmpty),
      kuwo: async (name, params) => {
        if (name === "search" && params.type === 9)
          return kwBody([{ id: "1715", name: "BY2", albumCount: 69 }]);
        if (params.type === 0)
          return kwSongs([
            // 归属 BY2 的代表曲目：命中
            { name: "我知道", artists: ["BY2"], album: "Twins", duration: 245952 },
            // 多人合唱含 BY2：也算其证据
            { name: "有点甜", artists: ["汪苏泷", "BY2"], album: "万有引力", duration: 235000 },
            // 名字不同的歌曲不得归到 BY2（子串误归防护）
            { name: "别的歌", artists: ["2by2"], album: "别的专辑", duration: 245952 },
          ]);
        return { code: 400 };
      },
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      ...by2Evidence,
    });
    expect(result.resolved?.platform).toBe("kuwo");
    expect(result.resolved?.id).toBe("1715");
    expect(result.resolved?.avatar).toContain("/500/");
  });

  it("酷我曲目无归属（歌手名不匹配）时不凭搜索名确认，保持歧义", async () => {
    const apis: ArtistAvatarApis = {
      netease: vi.fn(async () => ncSearchBody([])),
      qq: vi.fn(async () => qqEmpty),
      kuwo: async (name, params) => {
        if (name === "search" && params.type === 9)
          return kwBody([{ id: "1715", name: "BY2", albumCount: 69 }]);
        if (params.type === 0)
          return kwSongs([
            { name: "我知道", artists: ["汪苏泷"], album: "Twins", duration: 245952 },
          ]);
        return { code: 400 };
      },
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "BY2",
      ...by2Evidence,
    });
    expect(result.resolved).toBeUndefined();
    expect(result.ambiguous).toBe(true);
  });

  it("四源真实为空时歧义而非网络错误", async () => {
    const apis: ArtistAvatarApis = {
      netease: vi.fn(async () => ncSearchBody([])),
      qq: vi.fn(async () => qqEmpty),
      kugou: vi.fn(async () => ({ code: 200, artists: [] })),
      kuwo: vi.fn(async () => ({ code: 200, artists: [] })),
    };
    const result = await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
      name: "不存在歌手",
    });
    expect(result.ambiguous).toBe(true);
    expect(result.candidates).toEqual([]);
  });

  it("四源全部失败时抛聚合网络错误并保留逐源诊断", async () => {
    const apis: ArtistAvatarApis = {
      netease: vi.fn(async () => {
        throw new Error("nc offline");
      }),
      qq: vi.fn(async () => ({ code: 403 })),
      kugou: vi.fn(async () => {
        throw new Error("kg offline");
      }),
      kuwo: vi.fn(async () => ({ code: 302 })),
    };
    let thrown: ArtistAvatarNetworkError | null = null;
    try {
      await createArtistAvatarProviders(apis).searchArtistAvatarCandidates({
        name: "BY2",
        ...by2Evidence,
      });
    } catch (error) {
      thrown = error as ArtistAvatarNetworkError;
    }
    expect(thrown).toBeInstanceOf(ArtistAvatarNetworkError);
    expect(thrown?.message.startsWith("artist avatar sources unavailable [")).toBe(true);
    // 逐源诊断保留在聚合消息里
    expect(thrown?.message).toContain("netease");
    expect(thrown?.message).toContain("qqmusic");
    expect(thrown?.message).toContain("kugou");
    expect(thrown?.message).toContain("kuwo");
    expect(thrown?.source).toBe("aggregate");
  });

  it("known 酷狗直取读详情并升级 480px；酷我凭名字回查 id 取图，无提示返回 null", async () => {
    const apis: ArtistAvatarApis = {
      netease: vi.fn(),
      qq: vi.fn(),
      kugou: vi.fn(async () =>
        kgDetail(
          {
            id: "83926",
            name: "BY2",
            avatar: "http://singerimg.kugou.com/uploadpic/softhead/{size}/a.jpg",
          },
          [],
        ),
      ),
      kuwo: vi.fn(async (_name: string, params: Record<string, unknown>) =>
        params.type === 9
          ? kwBody([
              { id: "1715", name: "BY2", cover: "https://img3.kuwo.cn/star/starheads/240/s.jpg" },
              {
                id: "9999",
                name: "汪苏泷",
                cover: "https://img3.kuwo.cn/star/starheads/240/t.jpg",
              },
            ])
          : { code: 400 },
      ),
    };
    const providers = createArtistAvatarProviders(apis);
    const kg = await providers.resolvePreferredAvatar({ platform: "kugou", id: "83926" });
    expect(kg?.name).toBe("BY2");
    expect(kg?.avatar).toBe("https://singerimg.kugou.com/uploadpic/softhead/480/a.jpg");
    const kw = await providers.resolvePreferredAvatar(
      { platform: "kuwo", id: "1715" },
      { name: "BY2" },
    );
    expect(kw?.id).toBe("1715");
    expect(kw?.avatar).toBe("https://img3.kuwo.cn/star/starheads/500/s.jpg");
    // 回查命中的是别的 id → null；无名字提示 → 直接 null
    expect(
      await providers.resolvePreferredAvatar({ platform: "kuwo", id: "42" }, { name: "BY2" }),
    ).toBeNull();
    expect(await providers.resolvePreferredAvatar({ platform: "kuwo", id: "1715" })).toBeNull();
  });
});
