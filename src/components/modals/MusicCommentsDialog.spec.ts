import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { nextTick, reactive } from "vue";
import type { CommentSource, MusicCommentPage, MusicCommentResponse } from "@shared/types/comment";
import type { Track } from "@shared/types/player";
import MusicCommentsDialog from "./MusicCommentsDialog.vue";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/** 手动控制 resolve/reject 的 promise，用于模拟慢响应与竞态 */
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const track = {
  id: "track-1",
  source: "netease",
  title: "Test Song",
  artists: [{ id: "a1", name: "Singer" }],
  duration: 200000,
} as unknown as Track;

const sources: CommentSource[] = [
  { id: "builtin:netease", name: "NCM", kind: "builtin", platform: "netease" },
  { id: "builtin:qqmusic", name: "QM", kind: "builtin", platform: "qqmusic" },
  { id: "builtin:kugou", name: "KG", kind: "builtin", platform: "kugou", tabs: ["hot"] },
  { id: "builtin:kuwo", name: "KW", kind: "builtin", platform: "kuwo" },
  { id: "builtin:migu", name: "MG", kind: "builtin", platform: "migu" },
];

const item = (id: string, text = `评论 ${id}`) => ({
  id,
  userName: `用户 ${id}`,
  text,
});

/** 构造一页评论数据 */
const pageOf = (
  list: MusicCommentPage["list"],
  extra: Partial<MusicCommentPage> = {},
): MusicCommentPage => ({
  list,
  total: 0,
  page: 1,
  limit: 20,
  ...extra,
});

/** 构造成功响应 */
const ok = (data: MusicCommentPage): MusicCommentResponse => ({ ok: true, data });

const mocks = vi.hoisted(() => ({
  store: {
    commentsOpen: false,
    commentsTrack: null as unknown,
  },
  sourcesFn: vi.fn(),
  getFn: vi.fn(),
}));

vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.store }));

const i18n = createI18n({
  legacy: false,
  locale: "zh-CN",
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    "zh-CN": {
      comments: {
        name: "歌曲评论",
        title: "「{name}」的评论",
        hot: "热门评论",
        new: "最新评论",
        loading: "评论加载中...",
        empty: "暂无评论",
        noSource: "没有可用的评论来源",
        noMatch: "未找到匹配歌曲",
        location: "来自{location}",
        page: "第 {page} / {total} 页",
      },
      common: { retry: "重试", prev: "上一页", next: "下一页" },
    },
  },
});

const mountDialog = (): VueWrapper =>
  mount(MusicCommentsDialog, {
    global: {
      plugins: [i18n],
      stubs: {
        SDialog: {
          props: ["open", "title", "width", "height"],
          template: '<div v-if="open" class="sdialog-stub"><slot/></div>',
        },
        STabs: {
          props: ["modelValue", "tabs", "type", "size"],
          emits: ["update:modelValue"],
          template:
            '<div class="stabs-stub"><button v-for="tab in tabs" :key="tab.key" class="stab" @click="$emit(\'update:modelValue\', tab.key)">{{ tab.label }}</button></div>',
        },
        SSelect: {
          props: ["modelValue", "options", "disabled"],
          emits: ["update:modelValue"],
          template:
            '<select class="sselect-stub" :disabled="disabled" :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option></select>',
        },
        SButton: {
          props: ["disabled", "loading", "variant", "size", "circle"],
          emits: ["click"],
          template:
            '<button class="sbutton-stub" :data-loading="loading ? \'1\' : \'0\'" :disabled="disabled || loading" @click="$emit(\'click\')"><slot/></button>',
        },
        SCard: { template: '<div class="scard-stub"><slot/></div>' },
        SImg: { props: ["src", "alt"], template: '<img class="simg-stub" :src="src"/>' },
        SLoading: { template: '<div class="sloading-stub"/>' },
        IconLucideRefreshCw: true,
        IconLucideMessageCircleOff: true,
        IconLucideThumbsUp: true,
      },
    },
  });

/** 打开弹窗并等首屏 settle（sources 已加载、两 tab 请求已落定） */
const openAndSettle = async (wrapper: VueWrapper): Promise<void> => {
  mocks.store.commentsOpen = true;
  await flushPromises();
  await nextTick();
  expect(wrapper.find(".sdialog-stub").exists()).toBe(true);
};

/** 按文案查找按钮 */
const findButton = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll(".sbutton-stub").find((button) => button.text() === text);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.store = reactive({ commentsOpen: false, commentsTrack: track });
  (window as unknown as { api: unknown }).api = {
    comments: { sources: mocks.sourcesFn, get: mocks.getFn },
  };
  mocks.sourcesFn.mockResolvedValue(sources);
});

describe("歌曲评论弹窗", () => {
  it("首屏加载两个 tab 并渲染列表与总数", async () => {
    mocks.getFn.mockImplementation(async (args: { type: string }) =>
      args.type === "hot"
        ? ok(pageOf([item("h1"), item("h2")], { total: 42 }))
        : ok(pageOf([item("n1")], { total: 3 })),
    );
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    expect(mocks.sourcesFn).toHaveBeenCalledOnce();
    expect(mocks.getFn).toHaveBeenCalledTimes(2);
    expect(mocks.getFn).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: "builtin:netease", type: "hot", page: 1 }),
    );
    expect(wrapper.findAll(".scard-stub")).toHaveLength(2);
    expect(wrapper.find(".stabs-stub").text()).toContain("(42)");
    wrapper.unmount();
  });

  it("hot/new 错误互不串扰：hot 失败仅 hot 显示错误，new 正常", async () => {
    mocks.getFn
      .mockImplementation(async () => ok(pageOf([item("ok1")], { total: 1 })))
      .mockImplementationOnce(() => Promise.reject(new Error("hot boom")));
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    expect(wrapper.text()).toContain("hot boom");
    // 切到 new tab：正常列表，无错误
    await wrapper.findAll(".stab")[1].trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("评论 ok1");
    expect(wrapper.text()).not.toContain("hot boom");
    // 切回 hot：错误仍在并可重试
    await wrapper.findAll(".stab")[0].trigger("click");
    await nextTick();
    expect(wrapper.text()).toContain("hot boom");
    expect(findButton(wrapper, "重试")).toBeDefined();
    wrapper.unmount();
  });

  it("hot 失败重试成功后恢复列表", async () => {
    mocks.getFn
      .mockImplementation(async () => ok(pageOf([item("ok1")], { total: 1 })))
      .mockImplementationOnce(() => Promise.reject(new Error("boom")));
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    const retry = findButton(wrapper, "重试")!;
    expect(retry).toBeDefined();
    await retry.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 ok1");
    expect(wrapper.text()).not.toContain("boom");
    wrapper.unmount();
  });

  it("来源加载失败显示错误与重试，重试成功后恢复", async () => {
    mocks.sourcesFn.mockRejectedValueOnce(new Error("sources net down"));
    mocks.getFn.mockImplementation(async () => ok(pageOf([item("h1")], { total: 1 })));
    const wrapper = mountDialog();
    mocks.store.commentsOpen = true;
    await flushPromises();
    expect(wrapper.text()).toContain("sources net down");
    expect(mocks.getFn).not.toHaveBeenCalled();
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(mocks.sourcesFn).toHaveBeenCalledTimes(2);
    expect(wrapper.find(".scard-stub").exists()).toBe(true);
    wrapper.unmount();
  });

  it("关闭后迟到的来源列表不改状态，重开可正常加载", async () => {
    const pendingSources = deferred<CommentSource[]>();
    mocks.sourcesFn.mockImplementationOnce(() => pendingSources.promise);
    mocks.getFn.mockImplementation(async () => ok(pageOf([item("h1")], { total: 1 })));
    const wrapper = mountDialog();
    mocks.store.commentsOpen = true;
    await flushPromises();
    // 关闭弹窗，来源响应仍在途
    mocks.store.commentsOpen = false;
    await flushPromises();
    pendingSources.resolve(sources);
    await flushPromises();
    expect(mocks.getFn).not.toHaveBeenCalled();
    // 重开后正常加载
    mocks.store.commentsOpen = true;
    await flushPromises();
    expect(mocks.getFn).toHaveBeenCalled();
    expect(wrapper.find(".scard-stub").exists()).toBe(true);
    wrapper.unmount();
  });

  it("切源时旧响应迟到不覆盖新来源列表（token 防串）", async () => {
    const slowNew = deferred<MusicCommentResponse>();
    mocks.getFn.mockImplementation(async (args: { sourceId: string; type: string }) => {
      if (args.sourceId === "builtin:netease" && args.type === "hot") {
        return ok(pageOf([item("h1")], { total: 1 }));
      }
      if (args.sourceId === "builtin:netease" && args.type === "new") {
        return slowNew.promise.then(() => ok(pageOf([item("ncm-late")], { total: 1 })));
      }
      return ok(pageOf([item("qm")], { total: 1 }));
    });
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    await wrapper.find(".sselect-stub").setValue("builtin:qqmusic");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 qm");
    slowNew.resolve(ok(pageOf([item("ncm-late")], { total: 1 })));
    await flushPromises();
    expect(wrapper.text()).toContain("评论 qm");
    expect(wrapper.text()).not.toContain("ncm-late");
    wrapper.unmount();
  });

  it("旧源慢请求挂起时切源，loading 不被吊死", async () => {
    const hangForever = deferred<MusicCommentResponse>();
    mocks.getFn.mockImplementation(async (args: { sourceId: string; type: string }) => {
      if (args.sourceId === "builtin:netease" && args.type === "hot") {
        return hangForever.promise.then(() => ok(pageOf([item("h1")], { total: 1 })));
      }
      if (args.sourceId === "builtin:netease") return ok(pageOf([item("n1")], { total: 1 }));
      return ok(pageOf([item("qm")], { total: 1 }));
    });
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    const refreshButton = wrapper.findAll(".sbutton-stub")[0];
    expect(refreshButton.attributes("data-loading")).toBe("1");
    await wrapper.find(".sselect-stub").setValue("builtin:qqmusic");
    await flushPromises();
    // 旧请求仍未 resolve，但新源已加载完成，loading 必须复位
    expect(refreshButton.attributes("data-loading")).toBe("0");
    expect(wrapper.text()).toContain("评论 qm");
    wrapper.unmount();
  });

  it("翻页带 cursor 且切源后旧分页响应被丢弃", async () => {
    const holder: { stale: Deferred<MusicCommentResponse> | null } = { stale: null };
    mocks.getFn.mockImplementation(
      async (args: { sourceId: string; type: string; page: number }) => {
        if (args.sourceId === "builtin:netease" && args.type === "new" && args.page === 1) {
          return ok(pageOf([item("n1")], { total: 40, nextCursor: "cur-2" }));
        }
        if (args.sourceId === "builtin:netease" && args.type === "new") {
          holder.stale = deferred<MusicCommentResponse>();
          return holder.stale.promise.then(() => ok(pageOf([item("stale")], { total: 40 })));
        }
        return ok(pageOf([item("kw-p1")], { total: 5 }));
      },
    );
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    await wrapper.findAll(".stab")[1].trigger("click");
    await nextTick();
    const next = findButton(wrapper, "下一页")!;
    expect(next.attributes("disabled")).toBeUndefined();
    await next.trigger("click");
    await flushPromises();
    expect(mocks.getFn).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "new", page: 2, cursor: "cur-2" }),
    );
    await wrapper.find(".sselect-stub").setValue("builtin:kuwo");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 kw-p1");
    holder.stale?.resolve(ok(pageOf([item("stale")], { total: 40 })));
    await flushPromises();
    expect(wrapper.text()).toContain("评论 kw-p1");
    expect(wrapper.text()).not.toContain("stale");
    wrapper.unmount();
  });

  it("分页失败重试保留该页 cursor，成功后错误条消失", async () => {
    let page2Args: unknown = null;
    let page2Failed = true;
    mocks.getFn.mockImplementation(async (args: { type: string; page: number }) => {
      if (args.type === "new") return ok(pageOf([item("n1")], { total: 1 }));
      if (args.page === 1) return ok(pageOf([item("p1")], { total: 30, nextCursor: "c2" }));
      page2Args = args;
      if (page2Failed) {
        page2Failed = false;
        throw new Error("page2 boom");
      }
      return ok(pageOf([item("p2")], { total: 30, page: 2 }));
    });
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    await findButton(wrapper, "下一页")!.trigger("click");
    await flushPromises();
    expect(page2Args).toMatchObject({ page: 2, cursor: "c2" });
    expect(wrapper.text()).toContain("page2 boom");
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 p2");
    expect(wrapper.text()).not.toContain("page2 boom");
    wrapper.unmount();
  });

  it("no_match 空页显示未找到匹配歌曲而非暂无评论", async () => {
    mocks.getFn.mockImplementation(async (args: { type: string }) =>
      args.type === "new"
        ? ok(pageOf([item("n1")], { total: 1 }))
        : ok({ list: [], total: 0, page: 1, limit: 20, reason: "no_match" }),
    );
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    expect(wrapper.text()).toContain("未找到匹配歌曲");
    expect(wrapper.text()).not.toContain("暂无评论");
    wrapper.unmount();
  });

  it("普通空评论仍显示暂无评论，不误报未找到匹配歌曲", async () => {
    mocks.getFn.mockImplementation(async (args: { type: string }) =>
      args.type === "new"
        ? ok(pageOf([item("n1")], { total: 1 }))
        : ok({ list: [], total: 0, page: 1, limit: 20 }),
    );
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    expect(wrapper.text()).toContain("暂无评论");
    expect(wrapper.text()).not.toContain("未找到匹配歌曲");
    wrapper.unmount();
  });

  it("翻到超末页的空页保留上一页并禁用下一页", async () => {
    mocks.getFn.mockImplementation(async (args: { type: string; page: number }) => {
      if (args.type === "new") return ok(pageOf([item("n1")], { total: 1 }));
      if (args.page === 1) return ok(pageOf([item("h1")], { total: 40 }));
      return ok({ list: [], total: 0, page: 2, limit: 20 });
    });
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    await findButton(wrapper, "下一页")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 h1");
    expect(wrapper.text()).toContain("第 1 / 1 页");
    expect(findButton(wrapper, "下一页")!.attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("后端显式 hasMore=false 优先于旧游标与 total 禁用下一页", async () => {
    mocks.getFn.mockImplementation(async (args: { type: string; page: number }) => {
      if (args.type === "new") return ok(pageOf([item("n1")], { total: 1 }));
      if (args.page === 1) {
        return ok(pageOf([item("h1")], { total: 40, nextCursor: "c2", hasMore: true }));
      }
      return ok(pageOf([item("p2")], { total: 100, hasMore: false, nextCursor: "c3" }));
    });
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    await findButton(wrapper, "下一页")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("评论 p2");
    // total=100（maxPage 5）且游标 c3 存在，但显式 hasMore=false 必须禁用
    expect(findButton(wrapper, "下一页")!.attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });

  it("后端返回 limit=15 时用其计算页数且下一页沿用 15", async () => {
    mocks.getFn.mockImplementation(async (args: { type: string; page: number }) => {
      if (args.type === "new") return ok(pageOf([item("n1")], { total: 1 }));
      if (args.page === 1) {
        return ok(
          pageOf([item("m1"), item("m2"), item("m3")], { total: 1694, page: 1, limit: 15 }),
        );
      }
      return ok(pageOf([item("m4")], { total: 1694, page: 2, limit: 15 }));
    });
    const wrapper = mountDialog();
    await openAndSettle(wrapper);
    // ceil(1694/15) = 113
    expect(wrapper.text()).toContain("第 1 / 113 页");
    await findButton(wrapper, "下一页")!.trigger("click");
    await flushPromises();
    expect(mocks.getFn).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "hot", page: 2, limit: 15 }),
    );
    wrapper.unmount();
  });

  it("来源列表已加载时选择器在加载中不锁死", async () => {
    const pendingGet = deferred<MusicCommentResponse>();
    mocks.getFn.mockImplementation(() =>
      pendingGet.promise.then(() => ok(pageOf([item("h1")], { total: 1 }))),
    );
    const wrapper = mountDialog();
    mocks.store.commentsOpen = true;
    await flushPromises();
    // sources 已到、get 仍挂起 → loading 中但选择器必须可用
    expect(mocks.sourcesFn).toHaveBeenCalled();
    expect(wrapper.find(".sselect-stub").attributes("disabled")).toBeUndefined();
    pendingGet.resolve(ok(pageOf([item("h1")], { total: 1 })));
    await flushPromises();
    wrapper.unmount();
  });
});
