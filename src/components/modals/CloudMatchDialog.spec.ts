import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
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
import SInput from "@/components/ui/SInput.vue";
import SButton from "@/components/ui/SButton.vue";
import zhCN from "@/i18n/locales/zh-CN.json";
import enUS from "@/i18n/locales/en-US.json";
import { createI18n } from "vue-i18n";
import type { Track } from "@shared/types/player";
import CloudMatchDialog from "./CloudMatchDialog.vue";

const mocks = vi.hoisted(() => ({
  searchSongs: vi.fn(),
  matchCloudTrack: vi.fn(),
  isLoggedIn: true,
  toasts: [] as Array<{ type: string; message: string }>,
}));

vi.mock("@/apis/search", () => ({ searchSongs: mocks.searchSongs }));
vi.mock("@/stores/user", () => ({
  useUserStore: () => ({
    isLoggedIn: mocks.isLoggedIn,
    matchCloudTrack: mocks.matchCloudTrack,
  }),
}));
vi.mock("@/composables/useToast", () => ({
  toast: {
    success: (message: string) => mocks.toasts.push({ type: "success", message }),
    error: (message: string) => mocks.toasts.push({ type: "error", message }),
    warning: (message: string) => mocks.toasts.push({ type: "warning", message }),
  },
}));

enableAutoUnmount(afterEach);

/** 原云盘曲目 fixture */
const cloudTrack = {
  id: "111",
  title: "原云盘歌曲",
  artists: [{ id: "1", name: "歌手A" }],
  album: { id: "2", name: "专辑B" },
  cover: "http://x/cover.jpg",
  duration: 200000,
  source: "netease",
  cloud: true,
} as unknown as Track;

/** 候选曲目 fixture */
const makeTrack = (id: string, title = `候选${id}`): Track =>
  ({
    id,
    title,
    artists: [{ id: "9", name: "歌手C" }],
    album: { id: "8", name: "专辑D" },
    cover: "http://x/item.jpg",
    duration: 180000,
    source: "netease",
  }) as unknown as Track;

interface SearchResultFixture {
  items: Track[];
  total: number;
  hasMore: boolean;
}

/** 手动控制回包时序，用于晚到/竞态用例 */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

/** 挂载真实弹窗，仅模拟搜索/用户 store/toast */
const render = () =>
  mount(CloudMatchDialog, {
    attachTo: document.body,
    props: { open: false, track: cloudTrack as Track | null },
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: "zh-CN",
          missingWarn: false,
          fallbackWarn: false,
          messages: { "zh-CN": zhCN, "en-US": enUS },
        }),
      ],
      components: {
        SDialog,
        SInput,
        SButton,
        DialogRoot,
        DialogTrigger,
        DialogPortal,
        DialogOverlay,
        DialogContent,
        DialogTitle,
        DialogDescription,
        DialogClose,
      },
      stubs: {
        DialogPortal: { template: "<div><slot /></div>" },
        SLoading: true,
      },
    },
  });

/** 列表中的候选行（div[role=button]） */
const rowsOf = (wrapper: ReturnType<typeof render>) => wrapper.findAll('[role="button"]');

beforeEach(() => {
  mocks.toasts.length = 0;
  mocks.isLoggedIn = true;
  mocks.searchSongs.mockReset();
  mocks.matchCloudTrack.mockReset();
});

describe("云盘歌曲信息纠错弹窗", () => {
  it("打开即以标题+歌手发起搜索并展示原曲目与候选", async () => {
    mocks.searchSongs.mockResolvedValueOnce({
      items: [makeTrack("999")],
      total: 1,
      hasMore: false,
    });
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(mocks.searchSongs).toHaveBeenCalledWith("netease", "原云盘歌曲 歌手A", 0, 20);
    expect(wrapper.text()).toContain("原云盘歌曲");
    expect(wrapper.text()).toContain("候选999");
  });

  it("晚到回包被丢弃：关闭后旧搜索结果不上屏，重开仅最新代次生效", async () => {
    const first = deferred<SearchResultFixture>();
    const second = deferred<SearchResultFixture>();
    mocks.searchSongs.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    // 第一代在途时关闭再重开：离页使第一代作废，重开发起第二代
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    first.resolve({ items: [makeTrack("888", "过期结果")], total: 1, hasMore: false });
    await flushPromises();
    expect(wrapper.text()).not.toContain("过期结果");
    second.resolve({ items: [makeTrack("999", "新结果")], total: 1, hasMore: false });
    await flushPromises();
    expect(wrapper.text()).toContain("新结果");
    expect(rowsOf(wrapper)).toHaveLength(1);
  });

  it("搜索进行中按钮禁用，不可重复触发请求", async () => {
    const pending = deferred<SearchResultFixture>();
    mocks.searchSongs.mockReturnValueOnce(pending.promise);
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(mocks.searchSongs).toHaveBeenCalledTimes(1);
    const searchButton = wrapper
      .findAllComponents(SButton)
      .find((button) => button.text() === "搜索")!;
    expect(searchButton.props("disabled")).toBe(true);
    await searchButton.trigger("click");
    expect(mocks.searchSongs).toHaveBeenCalledTimes(1);
  });

  it("点选候选以原云盘 id 与目标 id 提交，成功后提示并关闭", async () => {
    mocks.searchSongs.mockResolvedValueOnce({
      items: [makeTrack("999")],
      total: 1,
      hasMore: false,
    });
    mocks.matchCloudTrack.mockResolvedValueOnce(undefined);
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    await rowsOf(wrapper)[0].trigger("click");
    await flushPromises();
    expect(mocks.matchCloudTrack).toHaveBeenCalledWith("111", "999");
    expect(mocks.toasts.at(-1)).toMatchObject({ type: "success" });
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });

  it("提交失败明确报错不伪成功：toast 错误且弹窗不关闭", async () => {
    mocks.searchSongs.mockResolvedValueOnce({
      items: [makeTrack("999")],
      total: 1,
      hasMore: false,
    });
    mocks.matchCloudTrack.mockRejectedValueOnce(new Error("官方回包错误"));
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    await rowsOf(wrapper)[0].trigger("click");
    await flushPromises();
    expect(mocks.toasts.at(-1)).toMatchObject({ type: "error", message: "官方回包错误" });
    expect(wrapper.emitted("update:open")).toBeUndefined();
  });

  it("与原曲目相同的候选标记当前匹配且不可重复提交", async () => {
    mocks.searchSongs.mockResolvedValueOnce({
      items: [makeTrack("111")],
      total: 1,
      hasMore: false,
    });
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(wrapper.text()).toContain("当前匹配");
    await rowsOf(wrapper)[0].trigger("click");
    await flushPromises();
    expect(mocks.matchCloudTrack).not.toHaveBeenCalled();
  });

  it("未登录时点选仅提示不提交", async () => {
    mocks.isLoggedIn = false;
    mocks.searchSongs.mockResolvedValueOnce({
      items: [makeTrack("999")],
      total: 1,
      hasMore: false,
    });
    const wrapper = render();
    await wrapper.setProps({ open: true });
    await flushPromises();
    await rowsOf(wrapper)[0].trigger("click");
    await flushPromises();
    expect(mocks.matchCloudTrack).not.toHaveBeenCalled();
    expect(mocks.toasts.at(-1)).toMatchObject({ type: "warning" });
  });
});
