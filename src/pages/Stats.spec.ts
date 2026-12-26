/* eslint-disable vue/one-component-per-file -- 回归在同一文件声明缓存宿主与占位页替身 */
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, KeepAlive, nextTick, type Component, type Ref } from "vue";
import { createMemoryHistory, createRouter, RouterView, type Router } from "vue-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import type {
  DailyPlayStats,
  HourlyPlayStats,
  LibraryStats,
  TopAlbum,
  TopArtist,
  TopTrack,
} from "@shared/types/stats";
import zhCN from "@/i18n/locales/zh-CN.json";
import Stats from "./Stats.vue";

vi.mock("@/composables/useFloatingPlayerBar", () => ({
  useFloatingPlayerBar: () => ({ isFloatingBar: false }),
}));

vi.mock("@/composables/useToast", () => ({ toast: { warning: vi.fn() } }));

vi.mock("@/stores/library", async () => {
  const { reactive, ref } = await import("vue");
  const tracks = ref<unknown[]>([]);
  // 与 pinia 一致：reactive 包装使属性访问解包并追踪 shallowRef
  return { useLibraryStore: () => reactive({ tracks }), tracks };
});

const statsApi = vi.hoisted(() => ({
  getLibraryStats: vi.fn(),
  getPlayHistoryDaily: vi.fn(),
  getPlayHistoryHourly: vi.fn(),
  getTopTracks: vi.fn(),
  getTopAlbums: vi.fn(),
  getTopArtists: vi.fn(),
}));

/** 构造库统计，曲目/歌手数可变以观察刷新 */
const libraryStats = (trackCount: number, artistCount: number): LibraryStats => ({
  trackCount,
  albumCount: Math.max(1, Math.round(trackCount / 5)),
  artistCount,
  totalDurationMs: trackCount * 200_000,
  totalFileSize: trackCount * 8_000_000,
  codecs: [{ codec: "flac", count: trackCount }],
});

/** 高频曲目替身，用真实 Track 必填字段构造，仅标题可变 */
const topTrack = (title: string): TopTrack => ({
  track: {
    id: `track-${title}`,
    source: "local",
    title,
    artists: [{ name: "歌手" }],
    duration: 200_000,
  },
  playCount: 7,
});

const dailyFixture: DailyPlayStats[] = [{ day: "2026-12-21", playCount: 3 }];
const hourlyFixture: HourlyPlayStats[] = [{ hour: 9, playCount: 2 }];
const albumFixture: TopAlbum[] = [];
const artistFixture: TopArtist[] = [];

/** 挂载带 KeepAlive 白名单的路由宿主，模拟真实缓存页行为 */
const mountStatsHost = async (): Promise<{ wrapper: VueWrapper; router: Router }> => {
  const other = defineComponent({ name: "OtherPage", render: () => h("div", "other") });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: other as Component },
      { path: "/stats", component: Stats as Component },
    ],
  });
  const host = defineComponent({
    render: () =>
      h(
        RouterView,
        {},
        {
          default: ({ Component: page }: { Component: Component }) =>
            h(KeepAlive, { include: ["Stats"] }, { default: () => h(page) }),
        },
      ),
  });
  await router.push("/");
  await router.isReady();
  const wrapper = mount(host, {
    global: {
      plugins: [
        router,
        createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } }),
      ],
      stubs: {
        StatsOverview: {
          props: ["stats"],
          template: '<div class="ov">{{ stats?.trackCount }}/{{ stats?.artistCount }}</div>',
        },
        StatsHeatmap: {
          props: ["loading"],
          template: '<div class="hm">{{ loading }}</div>',
        },
        StatsTopList: {
          props: ["songs"],
          template: '<div class="top">{{ songs.map((s) => s.track.title).join("|") }}</div>',
        },
      },
    },
  });
  return { wrapper, router };
};

beforeEach(() => {
  vi.clearAllMocks();
  // 宿主 Window 已声明完整 StatsApi，测试仅注入本页用到的统计入口
  (window as unknown as { api: unknown }).api = { stats: statsApi };
  statsApi.getLibraryStats.mockResolvedValue(libraryStats(100, 10));
  statsApi.getPlayHistoryDaily.mockResolvedValue(dailyFixture);
  statsApi.getPlayHistoryHourly.mockResolvedValue(hourlyFixture);
  statsApi.getTopTracks.mockResolvedValue([topTrack("旧歌")]);
  statsApi.getTopAlbums.mockResolvedValue(albumFixture);
  statsApi.getTopArtists.mockResolvedValue(artistFixture);
});

describe("统计页 KeepAlive 回页刷新", () => {
  it("删歌后回页重取统计，库数量与榜单显示新值", async () => {
    const { wrapper, router } = await mountStatsHost();
    await router.push("/stats");
    await flushPromises();
    // 单一激活入口：首次进入仅拉取一次
    expect(statsApi.getLibraryStats).toHaveBeenCalledOnce();
    expect(wrapper.get(".ov").text()).toBe("100/10");
    expect(wrapper.get(".top").text()).toContain("旧歌");
    const callsAfterFirstVisit = statsApi.getLibraryStats.mock.calls.length;

    // 模拟删歌：主进程统计（直查 SQLite）已返回新值
    statsApi.getLibraryStats.mockResolvedValue(libraryStats(42, 6));
    statsApi.getTopTracks.mockResolvedValue([topTrack("新歌")]);

    await router.push("/");
    await flushPromises();
    await router.push("/stats");
    await flushPromises();

    // 缓存实例仅经 onActivated 重取一次，不整体重挂载
    expect(statsApi.getLibraryStats.mock.calls.length).toBe(callsAfterFirstVisit + 1);
    expect(wrapper.get(".ov").text()).toBe("42/6");
    expect(wrapper.get(".top").text()).toContain("新歌");
    wrapper.unmount();
  });

  it("晚到的旧响应不覆盖回页后的新数据", async () => {
    const queue: Promise<LibraryStats>[] = [];
    statsApi.getLibraryStats.mockImplementation(() => queue.shift()!);

    /** 手工控制 resolve 时机，制造晚到响应 */
    const deferred = (): {
      promise: Promise<LibraryStats>;
      resolve: (value: LibraryStats) => void;
    } => {
      let resolve!: (value: LibraryStats) => void;
      const promise = new Promise<LibraryStats>((r) => (resolve = r));
      return { promise, resolve };
    };

    const { wrapper, router } = await mountStatsHost();
    // 先入队再导航：fetch 在激活时立即取队列
    const before = deferred();
    queue.push(before.promise);
    await router.push("/stats");
    await flushPromises();
    expect(wrapper.get(".ov").text()).not.toContain("100");
    before.resolve(libraryStats(100, 10));
    await flushPromises();
    expect(wrapper.get(".ov").text()).toBe("100/10");

    // 第二次进入的刷新离场时仍未完成，此后删歌改变库统计
    await router.push("/");
    await flushPromises();
    const stale = deferred();
    queue.push(stale.promise);
    await router.push("/stats");
    await flushPromises();
    // 回页刷新在途时保留旧值展示
    expect(wrapper.get(".ov").text()).toBe("100/10");

    await router.push("/");
    await flushPromises();
    const fresh = deferred();
    queue.push(fresh.promise);
    await router.push("/stats");
    await flushPromises();
    fresh.resolve(libraryStats(42, 6));
    await flushPromises();
    expect(wrapper.get(".ov").text()).toBe("42/6");

    // 上一次进入发出、删歌后才晚到的响应必须作废
    stale.resolve(libraryStats(100, 10));
    await flushPromises();
    expect(wrapper.get(".ov").text()).toBe("42/6");
    expect(wrapper.get(".hm").text()).toBe("false");
    wrapper.unmount();
  });

  it("拉取失败保留旧统计并提示，不产生未处理拒绝", async () => {
    const { wrapper, router } = await mountStatsHost();
    await router.push("/stats");
    await flushPromises();
    expect(wrapper.get(".ov").text()).toBe("100/10");

    statsApi.getLibraryStats.mockRejectedValueOnce(new Error("db closed"));
    await router.push("/");
    await flushPromises();
    await router.push("/stats");
    await flushPromises();

    expect(wrapper.get(".ov").text()).toBe("100/10");
    expect(wrapper.get(".hm").text()).toBe("false");
    wrapper.unmount();

    // 首载即失败：无旧数据可保留，轻提示一次且 loading 复位
    const fresh = await mountStatsHost();
    statsApi.getLibraryStats.mockRejectedValueOnce(new Error("db closed"));
    await fresh.router.push("/stats");
    await flushPromises();
    expect(fresh.wrapper.get(".ov").text()).toBe("/");
    expect(fresh.wrapper.get(".hm").text()).toBe("false");
    const { toast } = await import("@/composables/useToast");
    expect(vi.mocked(toast.warning).mock.calls.length).toBe(1);
    fresh.wrapper.unmount();
  });

  it("激活期库列表替换即时重取，离页变化不请求", async () => {
    const { tracks } = (await import("@/stores/library")) as unknown as {
      tracks: Ref<unknown[]>;
    };
    const { wrapper, router } = await mountStatsHost();
    await router.push("/stats");
    await flushPromises();
    expect(statsApi.getLibraryStats).toHaveBeenCalledOnce();

    // 激活期扫描完成/删除等替换 tracks → watch 触发重取
    tracks.value = [{ id: "t1" }];
    await nextTick();
    await flushPromises();
    expect(statsApi.getLibraryStats).toHaveBeenCalledTimes(2);

    // 离页后变化不触发请求
    await router.push("/");
    await flushPromises();
    tracks.value = [{ id: "t2" }];
    await nextTick();
    await flushPromises();
    expect(statsApi.getLibraryStats).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
});
