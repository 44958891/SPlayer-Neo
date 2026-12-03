import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import type { MvDownloadTask } from "@shared/types/mv";
import MvDownloads from "./MvDownloads.vue";

/** window.api.mv 下载相关 mock */
const mvApi = {
  listDownloads: vi.fn(),
  startDownload: vi.fn(),
  cancelDownload: vi.fn(),
  openDownloadFolder: vi.fn(),
  onDownloadChanged: vi.fn(),
};

/** 构造任务 */
const task = (overrides: Partial<MvDownloadTask> = {}): MvDownloadTask => ({
  id: "t1",
  source: "qqmusic",
  vid: "v1",
  title: "MV A",
  qualityId: "q0",
  qualityLabel: "1080P",
  state: "downloading",
  receivedBytes: 50,
  totalBytes: 100,
  createdAt: 1000,
  ...overrides,
});

const i18n = createI18n({
  legacy: false,
  locale: "zh-CN",
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    "zh-CN": {
      mv: {
        downloadEmpty: "暂无下载任务",
        taskQueued: "排队中",
        taskDownloading: "下载中",
        taskDone: "已完成",
        taskFailed: "失败",
        taskCancelled: "已取消",
        openFolder: "打开文件夹",
      },
      common: { retry: "重试", cancel: "取消" },
    },
  },
});

const mountDownloads = (): VueWrapper =>
  mount(MvDownloads, {
    global: {
      // v-tooltip 原生 title 迁移前的指令桩
      directives: { tooltip: {} },
      plugins: [i18n],
      stubs: {
        SButton: {
          props: ["disabled", "loading", "variant", "size", "circle", "title"],
          emits: ["click"],
          template:
            '<button class="sbutton-stub" :title="title" @click="$emit(\'click\')"><slot/></button>',
        },
        SCard: { template: '<div class="scard-stub"><slot/></div>' },
        STag: { props: ["type", "size"], template: '<span class="stag-stub"><slot/></span>' },
        SLoading: { template: '<div class="sloading-stub"/>' },
        IconLucideDownload: true,
        IconLucideFolderOpen: true,
        IconLucideRotateCcw: true,
        IconLucideX: true,
      },
    },
  });

/** 按无障碍标签查找图标按钮（v-tooltip + aria-label，未用原生 title） */
const findButton = (wrapper: VueWrapper, label: string) =>
  wrapper.findAll(".sbutton-stub").find((button) => button.attributes("aria-label") === label);

beforeEach(() => {
  Object.defineProperty(window, "api", {
    configurable: true,
    value: { mv: { ...mvApi } },
  });
  mvApi.listDownloads.mockReset().mockResolvedValue([]);
  mvApi.startDownload.mockReset().mockResolvedValue(task());
  mvApi.cancelDownload.mockReset().mockResolvedValue(undefined);
  mvApi.openDownloadFolder.mockReset().mockResolvedValue(undefined);
  mvApi.onDownloadChanged.mockReset().mockReturnValue(() => {});
});

describe("MvDownloads", () => {
  it("挂载拉取任务列表并订阅变更推送", async () => {
    mvApi.listDownloads.mockResolvedValue([task()]);
    const wrapper = mountDownloads();
    await flushPromises();
    expect(mvApi.listDownloads).toHaveBeenCalledTimes(1);
    expect(mvApi.onDownloadChanged).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("MV A");
    expect(wrapper.text()).toContain("1080P");
    // 50/100 → 50%
    const bar = wrapper.find('[style*="width: 50%"]');
    expect(bar.exists()).toBe(true);
    wrapper.unmount();
  });

  it("推送回调更新任务列表", async () => {
    let push!: (tasks: MvDownloadTask[]) => void;
    mvApi.onDownloadChanged.mockImplementation((callback: (tasks: MvDownloadTask[]) => void) => {
      push = callback;
      return () => {};
    });
    const wrapper = mountDownloads();
    await flushPromises();
    push([task({ id: "t2", title: "MV B", state: "queued", totalBytes: undefined })]);
    await flushPromises();
    expect(wrapper.text()).toContain("MV B");
    expect(wrapper.text()).toContain("排队中");
    wrapper.unmount();
  });

  it("下载中任务可取消，调用 cancelDownload", async () => {
    mvApi.listDownloads.mockResolvedValue([task()]);
    const wrapper = mountDownloads();
    await flushPromises();
    await findButton(wrapper, "取消")!.trigger("click");
    await flushPromises();
    expect(mvApi.cancelDownload).toHaveBeenCalledWith("t1");
    wrapper.unmount();
  });

  it("失败任务可重试，按 source+vid+qualityId 重新发起（不携带 URL）", async () => {
    mvApi.listDownloads.mockResolvedValue([task({ state: "failed", error: "net down" })]);
    const wrapper = mountDownloads();
    await flushPromises();
    expect(wrapper.text()).toContain("net down");
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(mvApi.startDownload).toHaveBeenCalledWith({
      source: "qqmusic",
      vid: "v1",
      qualityId: "q0",
    });
    wrapper.unmount();
  });

  it("跨平台任务重试携带原平台 source，不冒用当前平台", async () => {
    mvApi.listDownloads.mockResolvedValue([
      task({ id: "t-kuwo", source: "kuwo", vid: "kw-9", state: "cancelled" }),
    ]);
    const wrapper = mountDownloads();
    await flushPromises();
    expect(wrapper.text()).toContain("已取消");
    await findButton(wrapper, "重试")!.trigger("click");
    await flushPromises();
    expect(mvApi.startDownload).toHaveBeenCalledWith({
      source: "kuwo",
      vid: "kw-9",
      qualityId: "q0",
    });
    wrapper.unmount();
  });

  it("完成任务可打开文件夹；卸载时退订推送", async () => {
    mvApi.listDownloads.mockResolvedValue([task({ state: "done", fileName: "a.mp4" })]);
    const unsubscribe = vi.fn();
    mvApi.onDownloadChanged.mockReturnValue(unsubscribe);
    const wrapper = mountDownloads();
    await flushPromises();
    await findButton(wrapper, "打开文件夹")!.trigger("click");
    await flushPromises();
    expect(mvApi.openDownloadFolder).toHaveBeenCalledWith("t1");
    wrapper.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("空列表展示空态", async () => {
    const wrapper = mountDownloads();
    await flushPromises();
    expect(wrapper.text()).toContain("暂无下载任务");
    wrapper.unmount();
  });
});
