import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { createPinia } from "pinia";
import {
  DialogRoot,
  DialogTrigger,
  DialogPortal,
  DialogOverlay,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from "reka-ui";
import SDialog from "@/components/ui/SDialog.vue";

enableAutoUnmount(afterEach);
import type { MvFavorite, MvInfo, MvPlayback, MvReference } from "@shared/types/mv";
import type { Platform } from "@shared/types/platform";
import { clearMvResolutionCache } from "@/services/mvNavigation";

const mocks = vi.hoisted(() => ({
  fetchMvInfo: vi.fn(),
  fetchMvUrl: vi.fn(),
  session: {
    enter: vi.fn(),
    leave: vi.fn(),
    syncMetadata: vi.fn(),
    notifyState: vi.fn(),
    notifyEnded: vi.fn(),
  },
  dialogConfirm: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  mvApi: {
    search: vi.fn(),
    getInfo: vi.fn(),
    getPlayback: vi.fn(),
    getComments: vi.fn(),
    listFavorites: vi.fn(),
    addFavorite: vi.fn(),
    removeFavorite: vi.fn(),
    listDownloads: vi.fn(),
    startDownload: vi.fn(),
    cancelDownload: vi.fn(),
    openDownloadFolder: vi.fn(),
    pickDownloadDir: vi.fn(),
    onDownloadChanged: vi.fn(),
  },
  fakeArts: [] as {
    option: Record<string, unknown>;
    handlers: Record<string, ((...args: unknown[]) => void)[]>;
    destroyed: boolean;
    currentTime: number;
    on: (name: string, cb: (...args: unknown[]) => void) => void;
    emit: (name: string, ...args: unknown[]) => void;
    destroy: () => void;
  }[],
}));

/** 捕获 Artplayer 实例的假实现（与实例列表一起 hoist，供 vi.mock 工厂使用） */
const { FakeArtClass, fakeArts } = vi.hoisted(() => {
  const fakeArts: {
    option: Record<string, unknown>;
    handlers: Record<string, ((...args: unknown[]) => void)[]>;
    destroyed: boolean;
    currentTime: number;
    on: (name: string, cb: (...args: unknown[]) => void) => void;
    emit: (name: string, ...args: unknown[]) => void;
    destroy: () => void;
  }[] = [];

  class FakeArtClass {
    option: Record<string, unknown>;
    handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
    destroyed = false;
    currentTime = 0;
    duration = 0;
    video = { paused: false, ended: false };
    constructor(option: Record<string, unknown>) {
      this.option = option;
      fakeArts.push(this);
    }
    get playing(): boolean {
      return !this.video.paused;
    }
    on(name: string, cb: (...args: unknown[]) => void): void {
      (this.handlers[name] ??= []).push(cb);
    }
    emit(name: string, ...args: unknown[]): void {
      for (const cb of this.handlers[name] ?? []) cb(...args);
    }
    destroy(): void {
      this.destroyed = true;
    }
  }

  return { FakeArtClass, fakeArts };
});

vi.mock("artplayer", () => ({ default: FakeArtClass }));
vi.mock("@/apis/mv", () => ({
  fetchMvInfo: mocks.fetchMvInfo,
  fetchMvUrl: mocks.fetchMvUrl,
  // 评论区经 fetchMvComments 落到 window.api.mv.getComments 桩
  fetchMvComments: (...args: unknown[]) => mocks.mvApi.getComments(...args),
  // 跨平台匹配搜索落到 window.api.mv.search 桩
  searchMvs: (...args: unknown[]) => mocks.mvApi.search(...args),
}));
vi.mock("@/composables/mv/useMvPlaybackSession", () => ({
  useMvPlaybackSession: () => mocks.session,
}));
vi.mock("@/composables/useDialog", () => ({
  dialog: { confirm: mocks.dialogConfirm },
}));
vi.mock("@/composables/useToast", () => ({
  toast: {
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    warning: (...args: unknown[]) => mocks.toastWarning(...args),
    info: vi.fn(),
  },
}));

import MvPage from "./MvPage.vue";

/** 构造 MV 信息（QQ 主夹具带已确认的评论能力，供 commentsSupported===true 契约） */
const infoOf = (
  vid: string,
  source: Platform = "qqmusic",
  overrides: Partial<MvInfo> = {},
): MvInfo => ({
  source,
  vid,
  title: `MV ${vid}`,
  artists: [{ id: "a1", name: "歌手甲" }, { name: "歌手乙" }],
  cover: "https://example.com/cover.jpg",
  description: "这是简介",
  durationMs: 200_000,
  publishTime: 1700000000000,
  playCount: 1234567,
  commentsSupported: true,
  ...overrides,
});

/** 构造播放地址 */
const playbackOf = (vid: string, source: Platform = "qqmusic"): MvPlayback => ({
  source,
  vid,
  streams: [
    { id: "q0", label: "1080P", url: `https://example.com/${vid}-1080.mp4`, format: "mp4" },
    { id: "q1", label: "720P", url: `https://example.com/${vid}-720.mp4`, format: "mp4" },
  ],
});

/** 构造收藏记录 */
const favoriteOf = (vid: string, source: Platform = "qqmusic"): MvFavorite => ({
  ...infoOf(vid, source),
  createdAt: 1000,
});

/** 空评论页 */
const emptyCommentPage = () => ({ list: [], total: 0, page: 1, limit: 20 });

const i18n = createI18n({
  legacy: false,
  locale: "zh-CN",
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    "zh-CN": {
      mv: {
        name: "MV",
        myFavorites: "我的MV收藏",
        favoritesTitle: "MV 收藏",
        favoritesEmpty: "还没有收藏的 MV",
        favoritesLoadError: "收藏加载失败",
        infoError: "MV 信息加载失败",
        urlError: "视频地址获取失败",
        sessionDenied: "未能进入 MV 播放会话，请稍后重试",
        noStream: "没有可用的视频流",
        quality: "清晰度",
        favorite: "收藏",
        favorited: "已收藏",
        favoriteFailed: "收藏操作失败",
        download: "下载",
        downloadQualityTitle: "选择下载清晰度",
        downloadQualityHint: "点击清晰度后开始下载",
        downloadStarted: "已加入下载任务",
        downloadFailed: "下载任务创建失败",
        defaultDir: "默认目录",
        commentsUnavailable: "该平台暂未提供可用的 MV 专属评论",
        platform: "MV平台",
        temporarilyUnavailable: "暂不可用",
        notFound: "当前平台没有找到匹配的 MV",
        matchFailed: "MV 匹配请求失败，请重试",
        comments: "评论",
        playCount: "{count} 次播放",
        publishAt: "发布于 {date}",
        removeFavorite: "取消收藏",
        removeConfirmTitle: "取消收藏该 MV？",
        removeConfirmContent: "「{title}」将从收藏列表移除",
        downloads: "下载任务",
        downloadEmpty: "暂无下载任务",
        taskQueued: "排队中",
        taskDownloading: "下载中",
        taskDone: "已完成",
        taskFailed: "失败",
        taskCancelled: "已取消",
        openFolder: "打开文件夹",
        repliesMore: "还有 {count} 条回复",
      },
      comments: {
        hot: "热门评论",
        new: "最新评论",
        loading: "评论加载中...",
        empty: "暂无评论",
        location: "来自{location}",
        page: "第 {page} / {total} 页",
      },
      common: {
        back: "返回",
        retry: "重试",
        prev: "上一页",
        next: "下一页",
        cancel: "取消",
        loading: "加载中",
      },
    },
  },
});

/**
 * 构造挂载了真实 router（legacy mv-qqmusic + 通用 mv 路由）的页面实例
 * @param initialPath - 初始路径
 */
const mountPage = async (
  initialPath = "/mv/qqmusic",
): Promise<{ wrapper: VueWrapper; router: Router }> => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { template: "<div />" } },
      { path: "/mv/qqmusic/:vid?", name: "mv-qqmusic", component: MvPage },
      {
        path: "/mv/:source(netease|qqmusic|kugou|kuwo|migu)/:vid?",
        name: "mv",
        component: MvPage,
      },
    ],
  });
  await router.push(initialPath);
  await router.isReady();
  const wrapper = mount(MvPage, {
    attachTo: document.body,
    global: {
      // v-tooltip 原生 title 迁移前的指令桩
      directives: { tooltip: {} },
      components: {
        SDialog,
        DialogRoot,
        DialogTrigger,
        DialogPortal,
        DialogOverlay,
        DialogContent,
        DialogTitle,
        DialogDescription,
        DialogClose,
      },
      plugins: [i18n, createPinia(), router],
      stubs: {
        DialogPortal: { template: "<div><slot /></div>" },
        STabs: {
          props: ["modelValue", "tabs"],
          emits: ["update:modelValue"],
          template: '<div class="stabs-stub" />',
        },
        SButton: {
          props: ["disabled", "loading", "variant", "size", "circle", "round", "type", "title"],
          emits: ["click"],
          template:
            '<button class="sbutton-stub" :title="title" :disabled="disabled || loading" @click="$emit(\'click\')"><slot/></button>',
        },
        SCard: { template: '<div class="scard-stub"><slot/></div>' },
        SImg: { props: ["src", "alt"], template: '<img class="simg-stub" :src="src"/>' },
        SLoading: { template: '<div class="sloading-stub"/>' },
        STag: { props: ["type", "size"], template: '<span class="stag-stub"><slot/></span>' },
        SSelect: {
          props: ["modelValue", "options", "disabled"],
          emits: ["update:modelValue"],
          template:
            '<select class="sselect-stub" :value="String(modelValue)" :disabled="disabled" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="String(o.value)" :value="String(o.value)" :disabled="Boolean(o.disabled)">{{ o.label }}</option></select>',
        },
        SDrawer: {
          props: ["open", "title", "side", "width"],
          emits: ["update:open"],
          template: '<div v-if="open" class="sdrawer-stub"><slot/></div>',
        },
        IconLucideArrowLeft: true,
        IconLucideHeart: true,
        IconLucideDownload: true,
        IconLucideMessageCircle: true,
        IconLucideFolderOpen: true,
        IconLucideStar: true,
        IconLucideFilm: true,
        IconLucideTrash2: true,
        IconLucideMessageCircleOff: true,
        IconLucideThumbsUp: true,
        IconLucideRefreshCw: true,
        IconLucideRotateCcw: true,
        IconLucideX: true,
      },
    },
  });
  return { wrapper, router };
};

/** 按文案精确查找按钮（避免「我的MV收藏/下载任务」吞掉「收藏/下载」） */
const findButton = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll(".sbutton-stub").find((button) => button.text() === text);

/** 选中平台下拉中的目标平台 */
const selectPlatform = async (wrapper: VueWrapper, source: Platform): Promise<void> => {
  const select = wrapper.get(".sselect-stub");
  (select.element as HTMLSelectElement).value = source;
  await select.trigger("change");
};

beforeEach(() => {
  fakeArts.length = 0;
  // 跨用例隔离 mvNavigation 模块级解析缓存与候选请求
  clearMvResolutionCache();
  mocks.fetchMvInfo
    .mockReset()
    .mockImplementation(async (ref: MvReference) => infoOf(ref.vid, ref.source));
  mocks.fetchMvUrl
    .mockReset()
    .mockImplementation(async (ref: MvReference) => playbackOf(ref.vid, ref.source));
  mocks.session.enter.mockReset().mockResolvedValue({ generation: 1 });
  mocks.session.leave.mockReset().mockResolvedValue(undefined);
  mocks.session.syncMetadata.mockReset();
  mocks.session.notifyState.mockReset();
  mocks.session.notifyEnded.mockReset();
  mocks.dialogConfirm.mockReset().mockResolvedValue(true);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  mocks.toastWarning.mockReset();
  for (const fn of Object.values(mocks.mvApi)) fn.mockReset();
  mocks.mvApi.search.mockResolvedValue([]);
  mocks.mvApi.getComments.mockResolvedValue(emptyCommentPage());
  mocks.mvApi.listFavorites.mockResolvedValue([]);
  mocks.mvApi.addFavorite
    .mockReset()
    .mockImplementation(async (input: MvInfo) => favoriteOf(input.vid, input.source));
  mocks.mvApi.removeFavorite.mockResolvedValue(undefined);
  mocks.mvApi.listDownloads.mockResolvedValue([]);
  mocks.mvApi.startDownload.mockResolvedValue({} as MvFavorite);
  mocks.mvApi.cancelDownload.mockResolvedValue(undefined);
  mocks.mvApi.openDownloadFolder.mockResolvedValue(undefined);
  mocks.mvApi.pickDownloadDir.mockResolvedValue(null);
  mocks.mvApi.onDownloadChanged.mockReturnValue(() => {});
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { mv: { ...mocks.mvApi } },
  });
});

describe("MvPage", () => {
  it("无 vid：展示收藏列表，点选后跳转详情并加载 MV", async () => {
    mocks.mvApi.listFavorites.mockResolvedValue([favoriteOf("v1"), favoriteOf("v2")]);
    const { wrapper, router } = await mountPage("/mv/qqmusic");
    await flushPromises();
    expect(wrapper.text()).toContain("MV 收藏");
    expect(wrapper.text()).toContain("MV v1");
    expect(mocks.fetchMvInfo).not.toHaveBeenCalled();
    // 点选收藏项（@click 在卡片内层 group div）→ 路由携带完整平台身份 → 详情加载
    await wrapper.find(".scard-stub .group").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/mv/qqmusic/v1");
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    wrapper.unmount();
    await flushPromises();
  });

  it("legacy mv-qqmusic 路由无 source 参数时默认 qqmusic", async () => {
    const { wrapper, router } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("mv-qqmusic");
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    // 平台下拉反映默认平台
    expect((wrapper.get(".sselect-stub").element as HTMLSelectElement).value).toBe("qqmusic");
    wrapper.unmount();
  });

  it("通用 mv 路由按路径 source 加载对应平台", async () => {
    const { wrapper, router } = await mountPage("/mv/netease/n1");
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("mv");
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "netease", vid: "n1" });
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "netease", vid: "n1" });
    expect(wrapper.text()).toContain("MV n1");
    wrapper.unmount();
  });

  it("有 vid：加载信息与播放地址，信息成功后进入互斥会话", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    expect(mocks.session.enter).toHaveBeenCalledTimes(1);
    expect(mocks.session.enter).toHaveBeenCalledWith(
      expect.objectContaining({ vid: "v1", title: "MV v1" }),
      expect.anything(),
    );
    expect(wrapper.text()).toContain("MV v1");
    expect(wrapper.text()).toContain("歌手甲 / 歌手乙");
    expect(wrapper.text()).toContain("发布于");
    // 播放器实例以第一档 mp4 创建
    expect(fakeArts).toHaveLength(1);
    wrapper.unmount();
    expect(mocks.session.leave).toHaveBeenCalled();
  });

  it("详情页顶部唯一 SSelect 为平台选择：五平台齐全且无 inline 清晰度", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    const selects = wrapper.findAll(".sselect-stub");
    expect(selects).toHaveLength(1);
    const options = selects[0].findAll("option");
    expect(options.map((option) => option.text())).toEqual([
      "网易云音乐",
      "QQ音乐",
      "酷狗音乐",
      "酷我音乐 · 暂不可用",
      "咪咕音乐",
    ]);
    // 酷我仅搜索无可播链路：五平台仍在但酷我禁选（读 DOM 属性而非属性反射）
    expect(options.map((option) => (option.element as HTMLOptionElement).disabled)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
    expect((selects[0].element as HTMLSelectElement).value).toBe("qqmusic");
    // 清晰度只存在于下载弹窗，页面上不出现 inline 清晰度
    expect(wrapper.text()).not.toContain("1080P");
    expect(wrapper.text()).not.toContain("720P");
    wrapper.unmount();
  });

  it("切换平台：按所选平台搜索同曲并跳转 /mv/:source/:vid 重新加载", async () => {
    const { wrapper, router } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    // 严格同曲候选：标题/歌手/时长与轻量 track 一致
    mocks.mvApi.search.mockResolvedValue([
      infoOf("n-v1", "netease", { title: "MV v1", artists: [{ name: "歌手甲" }] }),
    ]);
    await selectPlatform(wrapper, "netease");
    await flushPromises();
    expect(mocks.mvApi.search).toHaveBeenCalledWith("netease", expect.anything());
    expect(router.currentRoute.value.fullPath).toBe("/mv/netease/n-v1");
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "netease", vid: "n-v1" });
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "netease", vid: "n-v1" });
    wrapper.unmount();
  });

  it("平台选择同值不触发重新匹配", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await selectPlatform(wrapper, "qqmusic");
    await flushPromises();
    expect(mocks.mvApi.search).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("切换平台无匹配：提示且停留当前 MV", async () => {
    const { wrapper, router } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await selectPlatform(wrapper, "kugou");
    await flushPromises();
    expect(mocks.mvApi.search).toHaveBeenCalledWith("kugou", expect.anything());
    expect(mocks.toastWarning).toHaveBeenCalledWith("当前平台没有找到匹配的 MV");
    expect(router.currentRoute.value.fullPath).toBe("/mv/qqmusic/v1");
    wrapper.unmount();
  });

  it("同 vid 切平台：旧平台迟到响应不落新页面状态", async () => {
    let releaseQq!: (value: MvInfo) => void;
    mocks.fetchMvInfo.mockImplementation((ref: MvReference) => {
      if (ref.source === "qqmusic") {
        return new Promise<MvInfo>((resolve) => {
          releaseQq = resolve;
        });
      }
      return Promise.resolve(infoOf("v1", "netease", { title: "网易版 MV v1" }));
    });
    const { wrapper, router } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(wrapper.text()).not.toContain("网易版");
    await router.push("/mv/netease/v1");
    await flushPromises();
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "netease", vid: "v1" });
    expect(wrapper.text()).toContain("网易版 MV v1");
    // 旧平台信息迟到：不得覆盖 netease 信息，也不得再进会话/拉流
    releaseQq(infoOf("v1", "qqmusic"));
    await flushPromises();
    expect(wrapper.text()).toContain("网易版 MV v1");
    expect(mocks.session.enter).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("收藏按钮切换：add 携带完整信息，remove 携带平台引用", async () => {
    mocks.mvApi.listFavorites.mockResolvedValue([]);
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "收藏")!.trigger("click");
    await flushPromises();
    expect(mocks.mvApi.addFavorite).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", vid: "v1", title: "MV v1" }),
    );
    expect(wrapper.text()).toContain("已收藏");
    await findButton(wrapper, "已收藏")!.trigger("click");
    await flushPromises();
    expect(mocks.mvApi.removeFavorite).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", vid: "v1" }),
    );
    wrapper.unmount();
  });

  it("下载先弹主题清晰度选择框，选择后携带平台、档位和目录", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    // 打开前：仅平台选择一个 SSelect，无弹窗
    expect(wrapper.findAll(".sselect-stub")).toHaveLength(1);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    expect(mocks.mvApi.startDownload).not.toHaveBeenCalled();
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.classes()).toContain("bg-surface-alt");
    expect(dialog.classes()).toContain("rounded-xl");
    expect(dialog.attributes("style")).toContain("max-height: 85vh");
    expect(dialog.text()).toContain("选择下载清晰度");
    expect(wrapper.getComponent(SDialog).props("width")).toBe("min(460px, calc(100vw - 32px))");
    const quality = dialog.findAll("button").find((button) => button.text() === "720P")!;
    await quality.trigger("click");
    await flushPromises();
    expect(mocks.mvApi.startDownload).toHaveBeenCalledWith({
      source: "qqmusic",
      vid: "v1",
      qualityId: "q1",
      dir: undefined,
    });
    expect(wrapper.getComponent(SDialog).props("open")).toBe(false);
    expect(wrapper.find(".sdrawer-stub").exists()).toBe(true);
    mocks.mvApi.pickDownloadDir.mockResolvedValue("D:\\Movies");
    await findButton(wrapper, "默认目录")!.trigger("click");
    await flushPromises();
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    await wrapper
      .get('[role="dialog"]')
      .findAll("button")
      .find((button) => button.text() === "1080P")!
      .trigger("click");
    await flushPromises();
    expect(mocks.mvApi.startDownload).toHaveBeenLastCalledWith({
      source: "qqmusic",
      vid: "v1",
      qualityId: "q0",
      dir: "D:\\Movies",
    });
    wrapper.unmount();
  });

  it("取消清晰度选择不会创建下载任务", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    await findButton(wrapper, "取消")!.trigger("click");
    await flushPromises();
    expect(mocks.mvApi.startDownload).not.toHaveBeenCalled();
    expect(wrapper.getComponent(SDialog).props("open")).toBe(false);
    wrapper.unmount();
  });

  it("下载选项展示文件大小，过滤 HLS，只有 HLS 时禁用下载", async () => {
    const playback = playbackOf("v1");
    playback.streams[0].sizeBytes = 10485760;
    playback.streams.push({
      id: "hls",
      label: "HLS",
      url: "https://example.com/v.m3u8",
      format: "hls",
    });
    mocks.fetchMvUrl.mockResolvedValue(playback);
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.text()).toContain("10.0 MB");
    expect(dialog.text()).not.toContain("HLS");
    wrapper.unmount();
    mocks.fetchMvUrl.mockResolvedValue({
      source: "qqmusic",
      vid: "v2",
      streams: [playback.streams[2]],
    });
    const next = await mountPage("/mv/qqmusic/v2");
    await flushPromises();
    expect(findButton(next.wrapper, "下载")!.attributes("disabled")).toBeDefined();
    next.wrapper.unmount();
  });

  it("提交中禁用所有档位，快速重复点击只创建一个任务", async () => {
    let complete!: () => void;
    mocks.mvApi.startDownload.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    const options = wrapper
      .get('[role="dialog"]')
      .findAll("button")
      .filter((button) => /^(1080P|720P)$/.test(button.text()));
    const first = options[0].trigger("click");
    const second = options[1].trigger("click");
    await Promise.all([first, second]);
    expect(mocks.mvApi.startDownload).toHaveBeenCalledTimes(1);
    for (const option of options) expect(option.attributes("disabled")).toBeDefined();
    complete();
    await flushPromises();
    expect(wrapper.getComponent(SDialog).props("open")).toBe(false);
    wrapper.unmount();
  });

  it("创建任务失败后保留弹窗与选项，允许再次点击重试", async () => {
    mocks.mvApi.startDownload.mockRejectedValueOnce(new Error("qualityUnavailable"));
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    const option = wrapper
      .get('[role="dialog"]')
      .findAll("button")
      .find((button) => button.text() === "720P")!;
    await option.trigger("click");
    await flushPromises();
    expect(wrapper.getComponent(SDialog).props("open")).toBe(true);
    expect(option.attributes("disabled")).toBeUndefined();
    expect(wrapper.find(".sdrawer-stub").exists()).toBe(false);
    await option.trigger("click");
    await flushPromises();
    expect(mocks.mvApi.startDownload).toHaveBeenCalledTimes(2);
    expect(wrapper.getComponent(SDialog).props("open")).toBe(false);
    wrapper.unmount();
  });

  it("切换 MV 关闭旧弹窗，旧下载完成不会打开新页面任务抽屉", async () => {
    let complete!: () => void;
    mocks.mvApi.startDownload.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const { wrapper, router } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "下载")!.trigger("click");
    await flushPromises();
    await wrapper
      .get('[role="dialog"]')
      .findAll("button")
      .find((button) => button.text() === "720P")!
      .trigger("click");
    await router.push("/mv/qqmusic/v2");
    await flushPromises();
    expect(wrapper.getComponent(SDialog).props("open")).toBe(false);
    complete();
    await flushPromises();
    expect(wrapper.find(".sdrawer-stub").exists()).toBe(false);
    expect(wrapper.text()).toContain("MV v2");
    wrapper.unmount();
  });

  it("播放器事件接入互斥会话 notifyState/notifyEnded", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    const art = fakeArts[0];
    art.emit("video:playing");
    expect(mocks.session.notifyState).toHaveBeenCalledWith(
      expect.objectContaining({ playing: true }),
    );
    art.emit("video:ended");
    expect(mocks.session.notifyEnded).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("mv_info 失败：不拉播放地址不进会话，展示通用文案，重试成功后继续加载", async () => {
    mocks.fetchMvInfo.mockRejectedValueOnce(new Error("info down https://signed.example.com/x"));
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    // 不透传原始错误（可能含地址），仅展示通用文案
    expect(wrapper.text()).toContain("MV 信息加载失败");
    expect(wrapper.text()).not.toContain("https://");
    expect(mocks.fetchMvUrl).not.toHaveBeenCalled();
    expect(mocks.session.enter).not.toHaveBeenCalled();
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("MV v1");
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    expect(mocks.session.enter).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("会话进入被拒：不加载播放地址，展示通用错误，重试成功后继续", async () => {
    mocks.session.enter.mockResolvedValue(null);
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    expect(mocks.fetchMvUrl).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("未能进入 MV 播放会话");
    // 重试：会话进入成功后拉取播放地址
    mocks.session.enter.mockResolvedValue({ generation: 2 });
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    wrapper.unmount();
  });

  it("enter 在途时推迟拉流：resolve 后才请求 mv_url", async () => {
    let releaseEnter!: (token: { generation: number }) => void;
    mocks.session.enter.mockReturnValue(
      new Promise<{ generation: number }>((resolve) => {
        releaseEnter = resolve;
      }),
    );
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(mocks.fetchMvInfo).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    expect(mocks.fetchMvUrl).not.toHaveBeenCalled();
    releaseEnter({ generation: 1 });
    await flushPromises();
    expect(mocks.fetchMvUrl).toHaveBeenCalledWith({ source: "qqmusic", vid: "v1" });
    wrapper.unmount();
  });

  it("mv_info 在途时卸载：迟到响应不再进会话/拉流，且 leave 已调用", async () => {
    let releaseInfo!: (value: MvInfo) => void;
    mocks.fetchMvInfo.mockReturnValue(
      new Promise<MvInfo>((resolve) => {
        releaseInfo = resolve;
      }),
    );
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(mocks.session.enter).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(mocks.session.leave).toHaveBeenCalled();
    releaseInfo(infoOf("v1"));
    await flushPromises();
    expect(mocks.session.enter).not.toHaveBeenCalled();
    expect(mocks.fetchMvUrl).not.toHaveBeenCalled();
  });

  it("播放地址失败展示通用错误重试覆盖层，重试重新进会话并请求 mv_url", async () => {
    mocks.fetchMvUrl.mockRejectedValueOnce(new Error("url down"));
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    // 不透传原始错误，仅展示通用文案
    expect(wrapper.text()).toContain("视频地址获取失败");
    expect(wrapper.text()).not.toContain("url down");
    const calls = mocks.fetchMvUrl.mock.calls.length;
    const enterCalls = mocks.session.enter.mock.calls.length;
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(mocks.fetchMvUrl.mock.calls.length).toBeGreaterThan(calls);
    expect(mocks.session.enter.mock.calls.length).toBe(enterCalls + 1);
    wrapper.unmount();
  });

  it("顶栏收藏入口路由回列表视图", async () => {
    const { wrapper, router } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    await findButton(wrapper, "我的MV收藏")!.trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/mv/qqmusic");
    expect(mocks.session.leave).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("commentsSupported=false：评论区不请求且展示不支持文案", async () => {
    mocks.fetchMvInfo.mockResolvedValue(
      infoOf("v1", "qqmusic", { commentsSupported: false, title: "网易版 MV v1" }),
    );
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(mocks.mvApi.getComments).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("该平台暂未提供可用的 MV 专属评论");
    wrapper.unmount();
  });

  it("评论默认随信息加载请求本平台专属评论", async () => {
    const { wrapper } = await mountPage("/mv/qqmusic/v1");
    await flushPromises();
    expect(mocks.mvApi.getComments).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", vid: "v1", page: 1, limit: 20 }),
    );
    wrapper.unmount();
  });
});
