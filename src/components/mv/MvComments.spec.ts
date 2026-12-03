import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { nextTick } from "vue";
import type { MusicCommentPage } from "@shared/types/comment";
import type { Platform } from "@shared/types/platform";
import MvComments from "./MvComments.vue";

vi.mock("@/apis/mv", () => ({ fetchMvComments: vi.fn() }));

import { fetchMvComments } from "@/apis/mv";

const fetchMock = vi.mocked(fetchMvComments);

/** 构造一页评论数据 */
const pageOf = (ids: string[], extra: Partial<MusicCommentPage> = {}): MusicCommentPage => ({
  list: ids.map((id) => ({ id, userName: `用户 ${id}`, text: `评论 ${id}` })),
  total: 0,
  page: 1,
  limit: 20,
  ...extra,
});

/** 构造带回复的评论 */
const withReply = () => ({
  id: "r1",
  userName: "用户 r1",
  text: "主评论",
  replyTotal: 5,
  reply: [
    { id: "rp1", userName: "用户 rp1", text: "回复1" },
    { id: "rp2", userName: "用户 rp2", text: "回复2" },
  ],
  hasMoreReply: true,
});

const i18n = createI18n({
  legacy: false,
  locale: "zh-CN",
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    "zh-CN": {
      mv: {
        repliesMore: "还有 {count} 条回复",
        commentsUnavailable: "该平台暂未提供可用的 MV 专属评论",
      },
      comments: {
        hot: "热门评论",
        new: "最新评论",
        loading: "评论加载中...",
        empty: "暂无评论",
        location: "来自{location}",
        page: "第 {page} / {total} 页",
      },
      common: { retry: "重试", prev: "上一页", next: "下一页", loading: "加载中" },
    },
  },
});

/**
 * 挂载评论组件
 * @param vid - MV 视频 ID
 * @param source - 当前资源平台
 * @param supported - 平台评论能力声明
 */
const mountComments = (vid = "v1", source: Platform = "qqmusic", supported?: boolean): VueWrapper =>
  mount(MvComments, {
    props: { vid, source, supported },
    global: {
      plugins: [i18n],
      stubs: {
        STabs: {
          props: ["modelValue", "tabs", "type", "size"],
          emits: ["update:modelValue"],
          template:
            '<div class="stabs-stub"><button v-for="tab in tabs" :key="tab.key" class="stab" @click="$emit(\'update:modelValue\', tab.key)">{{ tab.label }}</button></div>',
        },
        SButton: {
          props: ["disabled", "loading", "variant", "size", "circle"],
          emits: ["click"],
          template:
            '<button class="sbutton-stub" :disabled="disabled || loading" @click="$emit(\'click\')"><slot/></button>',
        },
        SCard: { template: '<div class="scard-stub"><slot/></div>' },
        SImg: { props: ["src", "alt"], template: '<img class="simg-stub" :src="src"/>' },
        SLoading: { template: '<div class="sloading-stub"/>' },
        IconLucideRefreshCw: true,
        IconLucideThumbsUp: true,
        IconLucideMessageCircleOff: true,
      },
    },
  });

const findButton = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll(".sbutton-stub").find((button) => button.text() === text);

beforeEach(() => {
  fetchMock.mockReset();
});

describe("MvComments", () => {
  it("挂载即以 {source, vid} 加载 hot/new 首页并渲染列表与总数", async () => {
    fetchMock.mockImplementation(async (args) =>
      args.type === "hot" ? pageOf(["h1", "h2"], { total: 42 }) : pageOf(["n1"], { total: 3 }),
    );
    const wrapper = mountComments();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "qqmusic",
        vid: "v1",
        type: "hot",
        page: 1,
        limit: 20,
      }),
    );
    expect(wrapper.findAll(".scard-stub")).toHaveLength(2);
    expect(wrapper.text()).toContain("(42)");
    wrapper.unmount();
  });

  it("翻下一页携带上一页返回的 cursor", async () => {
    fetchMock
      .mockImplementationOnce(async () => pageOf(["h1"], { total: 40, nextCursor: "cur-2" }))
      .mockImplementationOnce(async () => pageOf(["n1"]))
      .mockImplementationOnce(async (args) => {
        expect(args.cursor).toBe("cur-2");
        return pageOf(["h2"], { total: 40, page: 2 });
      });
    const wrapper = mountComments();
    await flushPromises();
    const nextButtons = wrapper.findAll(".sbutton-stub").filter((b) => b.text() === "下一页");
    await nextButtons[0].trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: "qqmusic", type: "hot", page: 2, cursor: "cur-2" }),
    );
    expect(wrapper.text()).toContain("评论 h2");
    wrapper.unmount();
  });

  it("hot 失败仅 hot 显示错误并可重试；new 不受影响", async () => {
    fetchMock
      .mockImplementationOnce(() => Promise.reject(new Error("hot boom")))
      .mockImplementation(async (args) =>
        args.type === "hot" ? pageOf(["h1"], { total: 1 }) : pageOf(["n1"]),
      );
    const wrapper = mountComments();
    await flushPromises();
    expect(wrapper.text()).toContain("hot boom");
    await wrapper.findAll(".stab")[1].trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("评论 n1");
    expect(wrapper.text()).not.toContain("hot boom");
    await wrapper.findAll(".stab")[0].trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("hot boom");
    await (await findButton(wrapper, "重试"))!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 h1");
    wrapper.unmount();
  });

  it("vid 切换后重置两 tab 并以新 vid 拉取", async () => {
    fetchMock.mockImplementation(async (args) =>
      args.type === "hot" ? pageOf([`${args.vid}-h`], { total: 5 }) : pageOf([]),
    );
    const wrapper = mountComments("v1", "qqmusic");
    await flushPromises();
    fetchMock.mockClear();
    await wrapper.setProps({ vid: "v2" });
    await flushPromises();
    // refresh 后 hot/new 各拉取一次（Promise.all 顺序不保证调用先后）
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ vid: "v2", source: "qqmusic", type: "hot" }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ vid: "v2", source: "qqmusic", type: "new" }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("评论 v2-h");
    wrapper.unmount();
  });

  it("同 vid 切换 source：两 tab 按新平台重新拉取且旧内容不残留", async () => {
    fetchMock.mockImplementation(async (args) =>
      pageOf([`${args.source}-${args.type}`], { total: 5 }),
    );
    const wrapper = mountComments("v1", "qqmusic");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 qqmusic-hot");
    fetchMock.mockClear();
    await wrapper.setProps({ source: "kuwo" });
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "kuwo", vid: "v1", type: "hot" }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "kuwo", vid: "v1", type: "new" }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("评论 kuwo-hot");
    expect(wrapper.text()).not.toContain("评论 qqmusic-hot");
    wrapper.unmount();
  });

  it("切 source 后旧平台迟到响应不落状态", async () => {
    let release!: (page: MusicCommentPage) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<MusicCommentPage>((resolve) => {
          release = resolve;
        }),
    );
    fetchMock.mockImplementation(async (args) =>
      pageOf([`${args.source}-${args.type}`], { total: 1 }),
    );
    const wrapper = mountComments("v1", "qqmusic");
    await flushPromises();
    // 首页 hot 仍在途，切平台触发 refresh
    await wrapper.setProps({ source: "netease" });
    await flushPromises();
    expect(wrapper.text()).toContain("评论 netease-hot");
    // 旧平台 hot 迟到返回：不得覆盖新平台数据
    release(pageOf(["qqmusic-hot"], { total: 99 }));
    await flushPromises();
    expect(wrapper.text()).toContain("评论 netease-hot");
    expect(wrapper.text()).not.toContain("评论 qqmusic-hot");
    expect(wrapper.text()).not.toContain("(99)");
    wrapper.unmount();
  });

  it("supported=false 不发请求并展示平台不支持文案，恢复后自动加载", async () => {
    fetchMock.mockImplementation(async (args) => pageOf([`${args.type}-ok`], { total: 1 }));
    const wrapper = mountComments("v1", "qqmusic", false);
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain("该平台暂未提供可用的 MV 专属评论");
    await wrapper.setProps({ supported: true });
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", vid: "v1", type: "hot" }),
    );
    expect(wrapper.text()).toContain("评论 hot-ok");
    wrapper.unmount();
  });

  it("supported 未声明（unknown）时按可支持加载", async () => {
    fetchMock.mockImplementation(async () => pageOf(["h1"], { total: 1 }));
    const wrapper = mountComments("v1", "qqmusic", undefined);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.objectContaining({ source: "qqmusic", vid: "v1", type: "hot" }),
    );
    expect(wrapper.text()).not.toContain("该平台暂未提供");
    wrapper.unmount();
  });

  it("卸载后在途响应不落状态", async () => {
    let release!: () => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(pageOf(["late"], { total: 1 }));
        }),
    );
    fetchMock.mockImplementation(async () => pageOf([]));
    const wrapper = mountComments();
    await flushPromises();
    wrapper.unmount();
    release();
    await flushPromises();
    // 卸载后无法断言 DOM，仅验证不抛错即可
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("回复列表展示且 hasMoreReply 显示剩余数", async () => {
    fetchMock.mockImplementation(async () => ({
      list: [withReply()],
      total: 1,
      page: 1,
      limit: 20,
    }));
    const wrapper = mountComments();
    await flushPromises();
    expect(wrapper.text()).toContain("回复1");
    expect(wrapper.text()).toContain("还有 3 条回复");
    wrapper.unmount();
  });

  it("hasMore=false 优先禁止下一页（total 再大也不可 next）", async () => {
    fetchMock
      .mockImplementationOnce(async () =>
        pageOf(["h1"], { total: 9999, hasMore: false, nextCursor: "cur-2" }),
      )
      .mockImplementation(async () => pageOf([]));
    const wrapper = mountComments();
    await flushPromises();
    const next = wrapper.findAll(".sbutton-stub").find((button) => button.text() === "下一页")!;
    expect(next.attributes("disabled")).toBeDefined();
    // 点击也不发请求
    await next.trigger("click");
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("游标耗尽且无 total 依据时同样禁止下一页", async () => {
    fetchMock
      .mockImplementationOnce(async () => pageOf(["h1"], { total: 1, nextCursor: "cur-2" }))
      .mockImplementationOnce(async () => pageOf([]))
      .mockImplementationOnce(async () => pageOf(["h2"], { total: 2, page: 2 }));
    const wrapper = mountComments();
    await flushPromises();
    const next = wrapper.findAll(".sbutton-stub").find((button) => button.text() === "下一页")!;
    await next.trigger("click");
    await flushPromises();
    // 第 2 页无下一页游标且 total 已尽 → next 禁用
    const nextAfter = wrapper
      .findAll(".sbutton-stub")
      .find((button) => button.text() === "下一页")!;
    expect(nextAfter.attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
});
