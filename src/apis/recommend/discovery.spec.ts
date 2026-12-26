import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoverItem } from "@/types/artist";
import type { Platform } from "@shared/types/platform";
import { fetchDiscoveryPlaylists } from "./discovery";
import { searchPlaylists } from "@/apis/search";
import { fetchMiguDiscoverPlaylists } from "./migu";
import { fetchDiscoveryPlaylistPool, fetchNeteaseCategoryPlaylists } from "./netease";
import { discoveryKey, type DiscoveryPlaylist } from "@/utils/playlistDiscovery";

vi.mock("@/apis/search", () => ({ searchPlaylists: vi.fn() }));
vi.mock("./netease", () => ({
  fetchDiscoveryPlaylistPool: vi.fn(),
  fetchNeteaseCategoryPlaylists: vi.fn(),
}));
vi.mock("./migu", () => ({ fetchMiguDiscoverPlaylists: vi.fn() }));

const searchMock = vi.mocked(searchPlaylists);
const neteasePoolMock = vi.mocked(fetchDiscoveryPlaylistPool);
const neteaseCatMock = vi.mocked(fetchNeteaseCategoryPlaylists);
const miguMock = vi.mocked(fetchMiguDiscoverPlaylists);

const coverOf = (id: string): CoverItem => ({
  id,
  title: `标题-${id}`,
  cover: `cover-${id}`,
  trackCount: 1,
});

const idsOf = (_platform: Platform, prefix: string, count: number): CoverItem[] =>
  Array.from({ length: count }, (_, i) => coverOf(`${prefix}${i}`));

/** 风格相关候选：标题含指定风格词 */
const genreIdsOf = (prefix: string, count: number, keyword: string): CoverItem[] =>
  Array.from({ length: count }, (_, i) => ({
    ...coverOf(`${prefix}${i}`),
    title: `${keyword}精选${i}`,
  }));

const oldItem = (id: string, source: Platform = "netease"): DiscoveryPlaylist => ({
  ...coverOf(id),
  source,
});

/** 固定时间戳与洗牌随机值，保证断言确定 */
const stubTimings = () => {
  vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
  return vi.spyOn(Math, "random").mockReturnValue(0.9);
};

const defaultSources = () => {
  neteasePoolMock.mockResolvedValue(idsOf("netease", "n", 60));
  searchMock.mockImplementation(async (platform) => {
    const prefix = platform === "qqmusic" ? "q" : platform === "kugou" ? "k" : "w";
    return {
      items: idsOf(platform, prefix, 30),
      total: 150,
      hasMore: true,
    };
  });
  miguMock.mockResolvedValue(
    idsOf("migu", "m", 30).map((item) => ({ ...item, source: "migu" as const })),
  );
};

/** 风格模式的网易分类页默认响应 */
const defaultGenreNetease = () => {
  neteaseCatMock.mockResolvedValue({ items: idsOf("netease", "cn", 30), total: 2005 });
};

beforeEach(() => {
  searchMock.mockReset();
  neteasePoolMock.mockReset();
  neteaseCatMock.mockReset();
  miguMock.mockReset();
});

describe("fetchDiscoveryPlaylists", () => {
  it("五平台全成功时按目标混排 30 条，每平台 6 条", async () => {
    stubTimings();
    defaultSources();
    const { items, failedPlatforms, reusedCount, freshCount } = await fetchDiscoveryPlaylists();
    expect(items).toHaveLength(30);
    expect(freshCount).toBe(30);
    expect(reusedCount).toBe(0);
    expect(failedPlatforms).toEqual([]);
    const countBySource = new Set(items.slice(0, 5).map((item) => item.source));
    expect(countBySource.size).toBe(5);
    for (const platform of ["netease", "qqmusic", "kugou", "kuwo", "migu"] as Platform[]) {
      expect(items.filter((item) => item.source === platform)).toHaveLength(6);
    }
    expect(neteasePoolMock).toHaveBeenCalledWith(60);
    expect(miguMock).toHaveBeenCalledWith(expect.objectContaining({ limit: 30, page: 1 }));
    expect(searchMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), 0, 30);
    const keys = items.map(discoveryKey);
    expect(new Set(keys).size).toBe(30);
  });

  it("候选选择避开上一批条目", async () => {
    stubTimings();
    defaultSources();
    const previous = [oldItem("n0"), oldItem("q0", "qqmusic"), oldItem("m0", "migu")];
    const { items } = await fetchDiscoveryPlaylists({ previous });
    const keys = new Set(items.map(discoveryKey));
    expect(keys.has("netease:n0")).toBe(false);
    expect(keys.has("qqmusic:q0")).toBe(false);
    expect(keys.has("migu:m0")).toBe(false);
    expect(items).toHaveLength(30);
  });

  it("咪咕两轮失败计独立失败，其余平台溢出补齐 30 条", async () => {
    stubTimings();
    defaultSources();
    miguMock.mockRejectedValue(new Error("migu down"));
    const { items, failedPlatforms, freshCount } = await fetchDiscoveryPlaylists();
    expect(miguMock).toHaveBeenCalledTimes(2);
    expect(failedPlatforms).toEqual(["migu"]);
    expect(items).toHaveLength(30);
    expect(freshCount).toBe(30);
    expect(items.filter((item) => item.source !== "migu")).toHaveLength(30);
  });

  it("酷狗失败时其余四平台补齐且不产出酷狗条目", async () => {
    stubTimings();
    defaultSources();
    searchMock.mockImplementation(async (platform) => {
      if (platform === "kugou") throw new Error("kg down");
      const prefix = platform === "qqmusic" ? "q" : platform === "kuwo" ? "w" : "n";
      const items =
        platform === "netease" ? idsOf("netease", "n", 60) : idsOf(platform, prefix, 30);
      return { items, total: 150, hasMore: true };
    });
    const { items, failedPlatforms } = await fetchDiscoveryPlaylists();
    expect(failedPlatforms).toEqual(["kugou"]);
    expect(items).toHaveLength(30);
    expect(items.every((item) => item.source !== "kugou")).toBe(true);
  });

  it("第二轮沿用同主题随机有效页，页深封顶内", async () => {
    const randomSpy = stubTimings();
    neteasePoolMock.mockResolvedValue(idsOf("netease", "n", 60));
    miguMock.mockRejectedValue(new Error("migu down"));
    searchMock.mockImplementation(async (platform, _theme, offset) => {
      // QQ 首轮只回 2 条触发第二轮补取
      if (platform === "qqmusic") {
        return offset === 0
          ? { items: idsOf("qqmusic", "q", 2), total: 150, hasMore: true }
          : { items: idsOf("qqmusic", "q2", 30), total: 150, hasMore: true };
      }
      const prefix = platform === "kugou" ? "k" : "w";
      return { items: idsOf(platform, prefix, 30), total: 150, hasMore: true };
    });
    await fetchDiscoveryPlaylists();
    const qqCalls = searchMock.mock.calls.filter(([platform]) => platform === "qqmusic");
    expect(qqCalls).toHaveLength(2);
    const [first, second] = qqCalls as [
      [Platform, string, number, number],
      [Platform, string, number, number],
    ];
    expect(first[2]).toBe(0);
    expect(second[1]).toBe(first[1]);
    expect([30, 60, 90, 120]).toContain(second[2]);
    randomSpy.mockRestore();
  });

  it("新批不足 25 时用未重复旧项补齐到 30，无重复键", async () => {
    stubTimings();
    searchMock.mockImplementation(async (platform) => ({
      items: idsOf(platform, platform, 6),
      total: 6,
      hasMore: false,
    }));
    miguMock.mockRejectedValue(new Error("migu down"));
    neteasePoolMock.mockResolvedValue(idsOf("netease", "n", 6));
    const previous = Array.from({ length: 30 }, (_, i) => oldItem(`old${i}`));
    const { items, reusedCount, freshCount, failedPlatforms } = await fetchDiscoveryPlaylists({
      previous,
    });
    expect(freshCount).toBe(24);
    expect(items).toHaveLength(30);
    expect(reusedCount).toBe(6);
    expect(failedPlatforms).toEqual(["migu"]);
    const keys = items.map(discoveryKey);
    expect(new Set(keys).size).toBe(30);
    expect(items.slice(24).every((item) => item.id.startsWith("old"))).toBe(true);
  });

  it("全部平台失败时保旧去重封顶 30，freshCount 为 0 且失败平台完整", async () => {
    stubTimings();
    neteasePoolMock.mockRejectedValue(new Error("net"));
    searchMock.mockRejectedValue(new Error("search down"));
    miguMock.mockRejectedValue(new Error("migu down"));
    const previous = [
      ...Array.from({ length: 20 }, (_, i) => oldItem(`old${i}`)),
      ...Array.from({ length: 15 }, (_, i) => oldItem(`old${i}`)),
    ];
    const { items, failedPlatforms, freshCount, reusedCount } = await fetchDiscoveryPlaylists({
      previous,
    });
    expect(freshCount).toBe(0);
    expect(reusedCount).toBe(20);
    expect(items.map((item) => item.id)).toEqual(Array.from({ length: 20 }, (_, i) => `old${i}`));
    expect(failedPlatforms).toEqual(["netease", "qqmusic", "kugou", "kuwo", "migu"]);
  });

  it("全部平台成功但返回空池时不误报失败，保旧并 freshCount 为 0", async () => {
    stubTimings();
    neteasePoolMock.mockResolvedValue([]);
    searchMock.mockResolvedValue({ items: [], total: 0, hasMore: false });
    miguMock.mockResolvedValue([]);
    const previous = Array.from({ length: 12 }, (_, i) => oldItem(`old${i}`));
    const { items, failedPlatforms, freshCount, reusedCount } = await fetchDiscoveryPlaylists({
      previous,
    });
    expect(failedPlatforms).toEqual([]);
    expect(freshCount).toBe(0);
    expect(items).toHaveLength(12);
    expect(reusedCount).toBe(12);
  });

  it("同 id 跨平台各自保留", async () => {
    stubTimings();
    neteasePoolMock.mockResolvedValue([coverOf("dup")]);
    searchMock.mockResolvedValue({ items: [coverOf("dup")], total: 1, hasMore: false });
    miguMock.mockResolvedValue([{ ...coverOf("dup"), source: "migu" as const }]);
    const { items } = await fetchDiscoveryPlaylists();
    const dupKeys = items.filter((item) => item.id === "dup").map(discoveryKey);
    expect([...dupKeys].sort()).toEqual(
      ["netease:dup", "qqmusic:dup", "kugou:dup", "kuwo:dup", "migu:dup"].sort(),
    );
  });

  it("相同输入下两次刷新结果完全一致（RNG 确定）", async () => {
    stubTimings();
    defaultSources();
    const first = await fetchDiscoveryPlaylists();
    const second = await fetchDiscoveryPlaylists();
    expect(second.items.map(discoveryKey)).toEqual(first.items.map(discoveryKey));
    expect(second.failedPlatforms).toEqual(first.failedPlatforms);
  });

  it("风格模式：网易走官方 cat 分页，搜索平台用风格关键词，咪咕严格匹配", async () => {
    stubTimings();
    defaultGenreNetease();
    searchMock.mockImplementation(async (platform) => {
      const prefix = platform === "qqmusic" ? "gq" : platform === "kugou" ? "gk" : "gw";
      return { items: genreIdsOf(prefix, 30, "摇滚"), total: 150, hasMore: true };
    });
    miguMock.mockResolvedValue([]);
    const { items, freshCount, failedPlatforms } = await fetchDiscoveryPlaylists({
      genre: "rock",
    });
    expect(neteaseCatMock).toHaveBeenCalledWith("摇滚", 30, 0);
    expect(neteasePoolMock).not.toHaveBeenCalled();
    expect(searchMock).toHaveBeenCalledWith("qqmusic", "摇滚", 0, 30);
    expect(searchMock).toHaveBeenCalledWith("kugou", "摇滚", 0, 30);
    expect(searchMock).toHaveBeenCalledWith("kuwo", "摇滚", 0, 30);
    expect(miguMock).toHaveBeenCalledWith(
      expect.objectContaining({ topic: "摇滚", strict: true, limit: 30, page: 1 }),
    );
    // 咪咕零命中被跳过不算失败，其余四平台补齐 30
    expect(miguMock.mock.calls.every((call) => call[0]?.strict === true)).toBe(true);
    expect(failedPlatforms).toEqual([]);
    expect(freshCount).toBe(30);
    expect(items).toHaveLength(30);
    expect(items.every((item) => item.source !== "migu")).toBe(true);
    // 四平台各 6 条配额选中，surplus 补齐后单平台可超出 6
    expect(items.filter((item) => item.source === "netease").length).toBeGreaterThanOrEqual(6);
  });

  it("风格模式：搜索结果剔除明显无关歌单，过滤后为零则该平台贡献 0", async () => {
    stubTimings();
    defaultGenreNetease();
    searchMock.mockImplementation(async (platform) => {
      if (platform === "qqmusic") {
        const relevant = genreIdsOf("gq", 10, "摇滚");
        const noise: CoverItem[] = [
          { ...coverOf("noise1"), title: "kpop热门" },
          { ...coverOf("noise2"), title: "助眠白噪音" },
        ];
        return { items: [...relevant, ...noise], total: 150, hasMore: true };
      }
      const prefix = platform === "kugou" ? "gk" : "gw";
      return { items: idsOf(platform, prefix, 30), total: 150, hasMore: true };
    });
    miguMock.mockResolvedValue([]);
    const { items, freshCount, failedPlatforms } = await fetchDiscoveryPlaylists({
      genre: "rock",
    });
    expect(failedPlatforms).toEqual([]);
    // QQ 保留词表命中项（含英文别名），明显无关项被剔除
    const qq = items.filter((item) => item.source === "qqmusic");
    expect(qq.length).toBeGreaterThan(0);
    expect(qq.every((item) => /摇滚|rock/i.test(`${item.title}${item.subtitle ?? ""}`))).toBe(true);
    expect(items.some((item) => item.id === "noise1")).toBe(false);
    expect(items.some((item) => item.id === "noise2")).toBe(false);
    // 酷狗 / 酷我标题全无关被过滤为 0 贡献，网易 + QQ 混排仍补齐目标
    expect(items.some((item) => item.source === "kugou")).toBe(false);
    expect(items.some((item) => item.source === "kuwo")).toBe(false);
    expect(items.every((item) => item.source !== "migu")).toBe(true);
    expect(freshCount).toBe(30);
    expect(items).toHaveLength(30);
  });

  it("风格模式：网易首轮欠配额时按 total 随机有效页补取", async () => {
    const randomSpy = stubTimings();
    neteaseCatMock.mockImplementation(async (_cat, _limit, offset) => ({
      items: offset === 0 ? idsOf("netease", "cn", 4) : idsOf("netease", "cn2", 30),
      total: 2005,
    }));
    // 三家搜索平台全部失败，网易首轮仅 4 条欠配额触发第二轮网易补取
    searchMock.mockRejectedValue(new Error("search down"));
    miguMock.mockResolvedValue([]);
    const { items, freshCount, failedPlatforms } = await fetchDiscoveryPlaylists({
      genre: "jazz",
    });
    expect(neteaseCatMock).toHaveBeenCalledWith("爵士", 30, 0);
    const neteaseCalls = neteaseCatMock.mock.calls;
    expect(neteaseCalls.length).toBeGreaterThanOrEqual(2);
    const [first, second] = neteaseCalls;
    expect(first).toEqual(["爵士", 30, 0]);
    // total=2005 → maxValidPage=5，随机页 offset ∈ {30,60,90,120}
    expect([30, 60, 90, 120]).toContain(second![2]);
    expect(failedPlatforms).toEqual(["qqmusic", "kugou", "kuwo"]);
    expect(freshCount).toBeGreaterThanOrEqual(30);
    expect(items.every((item) => item.source === "netease")).toBe(true);
    randomSpy.mockRestore();
  });

  it("风格模式全部平台失败时保留同风格旧项，freshCount 为 0", async () => {
    stubTimings();
    neteaseCatMock.mockRejectedValue(new Error("net"));
    searchMock.mockRejectedValue(new Error("search down"));
    miguMock.mockRejectedValue(new Error("migu down"));
    const previous = Array.from({ length: 20 }, (_, i) => oldItem(`rock${i}`));
    const { items, freshCount, reusedCount, failedPlatforms } = await fetchDiscoveryPlaylists({
      genre: "rock",
      previous,
    });
    expect(freshCount).toBe(0);
    expect(reusedCount).toBe(20);
    expect(items.map((item) => item.id)).toEqual(Array.from({ length: 20 }, (_, i) => `rock${i}`));
    expect(failedPlatforms).toEqual(["netease", "qqmusic", "kugou", "kuwo", "migu"]);
    // 同风格旧项原样保留，绝无其他风格来源混入
    expect(items.every((item) => item.id.startsWith("rock"))).toBe(true);
  });

  it("风格模式零命中平台（咪咕空返回）不误报失败且不计入旧项去重冲突", async () => {
    stubTimings();
    defaultGenreNetease();
    searchMock.mockImplementation(async (platform) => ({
      items: idsOf(platform, platform, 30),
      total: 150,
      hasMore: true,
    }));
    miguMock.mockResolvedValue([]);
    const previous = Array.from({ length: 5 }, (_, i) => oldItem(`mg${i}`, "migu"));
    const { items, freshCount, failedPlatforms } = await fetchDiscoveryPlaylists({
      genre: "hiphop",
      previous,
    });
    expect(failedPlatforms).toEqual([]);
    expect(freshCount).toBe(30);
    // 四平台各 6 条混排 + surplus 补齐，咪咕旧项无需保留
    expect(items).toHaveLength(30);
    expect(items.every((item) => item.source !== "migu")).toBe(true);
  });
});
