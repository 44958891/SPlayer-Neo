import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { createPinia, type Pinia } from "pinia";
import type { ArtistAvatarCandidate, ArtistAvatarRecord } from "@shared/types/artistAvatar";
import zhCN from "@/i18n/locales/zh-CN.json";
import { toast } from "@/composables/useToast";
import ArtistAvatarDialog from "./ArtistAvatarDialog.vue";

const mocks = vi.hoisted(() => ({
  getCandidates: vi.fn(),
  applyCandidate: vi.fn(),
  pickLocalImage: vi.fn(),
  refreshRecord: vi.fn(),
  setLocked: vi.fn(),
  startBatch: vi.fn(),
  cancelQueue: vi.fn(),
  onResolved: vi.fn(),
  onQueueError: vi.fn(),
}));

vi.mock("localforage", () => ({
  default: { createInstance: () => ({ setItem: vi.fn(), getItem: vi.fn() }) },
}));

vi.mock("@/services/artistAvatarResolver", () => ({
  applyCandidate: mocks.applyCandidate,
  cancelQueue: mocks.cancelQueue,
  getCandidates: mocks.getCandidates,
  onQueueError: mocks.onQueueError,
  onResolved: mocks.onResolved,
  pickLocalImage: mocks.pickLocalImage,
  refreshRecord: mocks.refreshRecord,
  setLocked: mocks.setLocked,
  startBatch: mocks.startBatch,
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/** 手动控制 resolve/reject 的 promise，模拟慢响应与竞态 */
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** 构造平台候选 */
const candidate = (
  name: string,
  platform: ArtistAvatarCandidate["platform"],
  id: string,
): ArtistAvatarCandidate => ({ id, platform, name, avatar: `https://cdn/${id}.jpg` });

/** 构造头像记录 */
const record = (overrides: Partial<ArtistAvatarRecord> = {}): ArtistAvatarRecord => ({
  key: "歌手a",
  name: "歌手A",
  status: "ready",
  locked: false,
  updatedAt: 1,
  revision: 1,
  ...overrides,
});

/** 模拟真实 resolver 契约的入库侧：手动动作返回记录的同时写入 store */
const applyStore = async (rec: ArtistAvatarRecord): Promise<void> => {
  const { useLibraryStore } = await import("@/stores/library");
  useLibraryStore(pinia).applyArtistAvatarRecord(rec);
};

const i18n = createI18n({
  legacy: false,
  locale: "zh-CN",
  missingWarn: false,
  fallbackWarn: false,
  messages: { "zh-CN": zhCN },
});

let pinia: Pinia;

const mountDialog = (props: Record<string, unknown> = {}): VueWrapper =>
  mount(ArtistAvatarDialog, {
    props: { open: true, mode: "single", artistName: "歌手A", ...props },
    global: {
      plugins: [pinia, i18n],
      stubs: {
        SDialog: {
          props: ["open", "title", "description", "width"],
          template:
            '<div v-if="open" class="sdialog-stub"><slot/><slot name="footer" :close="() => {}"/></div>',
        },
        SButton: {
          props: ["disabled", "loading", "variant", "type", "size", "circle"],
          emits: ["click"],
          template:
            '<button class="sbutton-stub" :disabled="disabled || loading" @click="$emit(\'click\')"><slot name="icon"/><slot/></button>',
        },
        SImg: { props: ["src", "alt"], template: '<img class="simg-stub" :src="src"/>' },
        SLoading: { template: '<div class="sloading-stub"/>' },
        STag: { template: '<span class="stag-stub"><slot name="icon"/><slot/></span>' },
        IconLucideRefreshCw: true,
        IconLucideLock: true,
        IconLucideLockOpen: true,
        IconLucideFolderOpen: true,
        IconLucideCircleCheck: true,
        IconLucideCircleAlert: true,
        IconLucideSquare: true,
        IconLucidePlay: true,
        IconLucideImagePlus: true,
        IconLucideArrowLeft: true,
      },
    },
  });

/** 按文案查找操作按钮 */
const findButton = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll(".sbutton-stub").find((button) => button.text().includes(text));

/** 找批量行内的手动入口按钮（按行序） */
const findManualButtons = (wrapper: VueWrapper) =>
  wrapper.findAll("button").filter((button) => button.text().includes("手动选择"));

beforeEach(() => {
  vi.clearAllMocks();
  pinia = createPinia();
  mocks.onResolved.mockReturnValue(() => {});
  mocks.onQueueError.mockReturnValue(() => {});
  mocks.cancelQueue.mockResolvedValue(undefined);
  mocks.getCandidates.mockResolvedValue([]);
});

describe("歌手头像对话框", () => {
  it("候选请求竞态：切歌手后 A 的迟到响应不覆盖 B 的列表", async () => {
    const deferredA = deferred<ArtistAvatarCandidate[]>();
    mocks.getCandidates.mockImplementation((name: string) => {
      if (name === "歌手A") return deferredA.promise;
      return Promise.resolve([candidate("B候选", "netease", "b-id")]);
    });

    const wrapper = mountDialog();
    await flushPromises();
    expect(mocks.getCandidates).toHaveBeenNthCalledWith(1, "歌手A", []);

    await wrapper.setProps({ artistName: "歌手B" });
    await flushPromises();
    expect(mocks.getCandidates).toHaveBeenNthCalledWith(2, "歌手B", []);
    expect(wrapper.text()).toContain("B候选");

    // A 的迟到响应此时才返回：代次+名称守卫丢弃，B 列表保持
    deferredA.resolve([candidate("A候选", "netease", "a-id")]);
    await flushPromises();
    expect(wrapper.text()).toContain("B候选");
    expect(wrapper.text()).not.toContain("A候选");
  });

  it("候选加载失败显示错误与重试，重试成功恢复列表", async () => {
    mocks.getCandidates.mockRejectedValueOnce(new Error("network"));
    mocks.getCandidates.mockResolvedValueOnce([candidate("候选甲", "netease", "n1")]);

    const wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.text()).toContain("候选获取失败");
    expect(wrapper.text()).not.toContain("候选甲");

    const retry = findButton(wrapper, "重试");
    expect(retry).toBeTruthy();
    await retry!.trigger("click");
    await flushPromises();

    expect(wrapper.text()).toContain("候选甲");
    expect(wrapper.text()).not.toContain("候选获取失败");
  });

  it("动作互斥：锁定进行中禁用操作且连点不并发，完成后恢复", async () => {
    let resolveLock!: (value: ArtistAvatarRecord) => void;
    const lockPromise = new Promise<ArtistAvatarRecord>((resolve) => {
      resolveLock = resolve;
    });
    mocks.setLocked.mockReturnValue(lockPromise);
    const successSpy = vi.spyOn(toast, "success");

    const wrapper = mountDialog();
    await flushPromises();

    const lockButton = findButton(wrapper, "锁定头像");
    expect(lockButton).toBeTruthy();
    await lockButton!.trigger("click");
    await flushPromises();
    expect(mocks.setLocked).toHaveBeenCalledTimes(1);

    // 进行中：操作按钮禁用，连点被 busy 守卫拦截
    const pickButton = findButton(wrapper, "从本地文件选择");
    expect(pickButton!.attributes("disabled")).toBeDefined();
    await lockButton!.trigger("click");
    await pickButton!.trigger("click");
    expect(mocks.setLocked).toHaveBeenCalledTimes(1);
    expect(mocks.pickLocalImage).not.toHaveBeenCalled();

    // 完成后：提示一次，按钮恢复可用并切换为解锁文案
    const lockedRecord = record({ locked: true, lockSource: "manual-image" });
    resolveLock(lockedRecord);
    await applyStore(lockedRecord);
    await flushPromises();
    expect(successSpy).toHaveBeenCalledTimes(1);
    expect(pickButton!.attributes("disabled")).toBeUndefined();
    expect(wrapper.text()).toContain("已锁定");
    expect(wrapper.text()).toContain("解锁");
  });

  it("本地文件取消为静默 null 不提示，成功则提示并显示本地图片标记", async () => {
    const successSpy = vi.spyOn(toast, "success");
    mocks.pickLocalImage.mockResolvedValueOnce(null);

    const wrapper = mountDialog();
    await flushPromises();
    const pickButton = findButton(wrapper, "从本地文件选择");

    // 用户取消：success:data null → 静默
    await pickButton!.trigger("click");
    await flushPromises();
    expect(successSpy).not.toHaveBeenCalled();

    // 选择成功：提示一次并锁定
    const pickedRecord = record({
      locked: true,
      lockSource: "manual-image",
      avatar: "artist-avatar://local.jpg",
    });
    mocks.pickLocalImage.mockResolvedValueOnce(pickedRecord);
    await applyStore(pickedRecord);
    await pickButton!.trigger("click");
    await flushPromises();
    expect(successSpy).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("已锁定");
    expect(wrapper.text()).toContain("本地图片");
  });

  it("打开 batch 自动开始，cached/missing 同 revision 终态事件结算进度至 100%", async () => {
    const successSpy = vi.spyOn(toast, "success");
    const wrapper = mountDialog({
      mode: "batch",
      artistName: undefined,
      artists: [
        { name: "甲", trackCount: 1 },
        { name: "乙", trackCount: 1 },
      ],
    });
    await flushPromises();

    // 打开即自动批量入队
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);
    expect(mocks.startBatch).toHaveBeenCalledWith(["甲", "乙"]);
    expect(wrapper.text()).toContain("0/2");
    expect(findButton(wrapper, "停止")).toBeTruthy();

    // cached 跳过发同 revision 事件、missing 终态同 revision：按 key 结算均有效
    const onResolvedCb = mocks.onResolved.mock.calls[0][0] as (rec: ArtistAvatarRecord) => void;
    const readyRecord = record({
      key: "甲",
      name: "甲",
      status: "ready",
      revision: 1,
      avatar: "artist-avatar://a.jpg",
    });
    await applyStore(readyRecord);
    onResolvedCb(readyRecord);
    await flushPromises();

    // 第一项同 revision 事件即结算：运行态进度行刷新
    expect(wrapper.text()).toContain("1/2");
    expect(wrapper.text()).toContain("50%");

    onResolvedCb(record({ key: "乙", name: "乙", status: "missing", revision: 1 }));
    await flushPromises();

    // 全部终态后自动收尾：成功数只算有图，missing 仍计入已处理
    expect(wrapper.text()).toContain("已处理 2 位");
    expect(wrapper.text()).toContain("已补齐 1 位");
    expect(findButton(wrapper, "停止")).toBeUndefined();
    expect(successSpy).toHaveBeenCalledTimes(1);
    expect(successSpy.mock.calls[0][0]).toContain("1");
  });

  it("批量结果区分网络失败、无匹配与无效图片", async () => {
    const wrapper = mountDialog({
      mode: "batch",
      artistName: undefined,
      artists: [
        { name: "甲", trackCount: 1 },
        { name: "乙", trackCount: 1 },
        { name: "丙", trackCount: 1 },
      ],
    });
    await flushPromises();
    const onResolvedCb = mocks.onResolved.mock.calls[0][0] as (rec: ArtistAvatarRecord) => void;
    for (const [name, missReason] of [
      ["甲", "network"],
      ["乙", "not-found"],
      ["丙", "invalid"],
    ] as const) {
      const value = record({ key: name, name, status: "missing", missReason });
      await applyStore(value);
      onResolvedCb(value);
    }
    await flushPromises();
    expect(wrapper.text()).toContain("请求失败，稍后重试");
    expect(wrapper.text()).toContain("头像内容无效");
    expect(wrapper.findAll(".stag-stub").filter((tag) => tag.text() === "未找到")).toHaveLength(1);
  });

  it("关闭运行中的 batch 恰好取消一次且不再重启", async () => {
    const wrapper = mountDialog({
      mode: "batch",
      artistName: undefined,
      artists: [
        { name: "甲", trackCount: 1 },
        { name: "乙", trackCount: 1 },
      ],
    });
    await flushPromises();
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);

    // 运行中关闭：取消未开始项（在途项完成后仍会保存）
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(mocks.cancelQueue).toHaveBeenCalledTimes(1);

    // 关闭后不重启批量
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);
  });

  it("batch 行内手动入口打开对应歌手的编辑视图且不取消批量", async () => {
    mocks.getCandidates.mockResolvedValueOnce([candidate("乙候选", "qqmusic", "y-id")]);
    const wrapper = mountDialog({
      mode: "batch",
      artistName: undefined,
      artists: [
        { name: "甲", trackCount: 1 },
        { name: "乙", trackCount: 1 },
      ],
    });
    await flushPromises();
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);

    // 点第二行的手动入口：切到乙的单个编辑视图，只拉乙的候选
    const manualButtons = findManualButtons(wrapper);
    expect(manualButtons).toHaveLength(2);
    expect(manualButtons[1]!.attributes("aria-label")).toContain("乙");
    await manualButtons[1]!.trigger("click");
    await flushPromises();

    expect(mocks.getCandidates).toHaveBeenCalledTimes(1);
    expect(mocks.getCandidates).toHaveBeenCalledWith("乙", []);
    expect(wrapper.text()).toContain("乙候选");
    expect(wrapper.text()).toContain("官方候选");
    expect(wrapper.text()).toContain("返回批量");

    // 切换编辑视图不取消批量队列，也不重启批量
    expect(mocks.cancelQueue).not.toHaveBeenCalled();
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);
  });

  it("手动编辑返回批量：进度保持、手动结果入列，显式停止仍取消一次", async () => {
    const wrapper = mountDialog({
      mode: "batch",
      artistName: undefined,
      artists: [
        { name: "甲", trackCount: 1 },
        { name: "乙", trackCount: 1 },
      ],
    });
    await flushPromises();
    const onResolvedCb = mocks.onResolved.mock.calls[0][0] as (rec: ArtistAvatarRecord) => void;

    // 甲先在批量里结算
    const missRecord = record({ key: "甲", name: "甲", status: "missing", revision: 1 });
    await applyStore(missRecord);
    onResolvedCb(missRecord);
    await flushPromises();

    // 进入乙的手动编辑并应用候选：结果写入库并锁定
    mocks.getCandidates.mockResolvedValueOnce([candidate("乙候选", "netease", "y-id")]);
    await findManualButtons(wrapper)[1]!.trigger("click");
    await flushPromises();
    const lockedRecord = record({
      key: "乙",
      name: "乙",
      status: "ready",
      locked: true,
      lockSource: "manual-candidate",
      avatar: "artist-avatar://b.jpg",
      revision: 2,
    });
    mocks.applyCandidate.mockResolvedValueOnce(lockedRecord);
    await applyStore(lockedRecord);
    await wrapper
      .findAll("button")
      .find((button) => button.text().includes("乙候选"))!
      .trigger("click");
    await flushPromises();
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);
    expect(mocks.cancelQueue).not.toHaveBeenCalled();

    // 返回批量：快照与进度原样保留，乙的行体现手动锁定结果
    await findButton(wrapper, "返回批量")!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("已锁定");
    expect(wrapper.text()).toContain("1/2");

    // 运行中显式停止仍恰好取消一次
    await findButton(wrapper, "停止")!.trigger("click");
    await flushPromises();
    expect(mocks.cancelQueue).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("已停止");

    // 乙的终态事件随后到达：手动结果计入汇总（新增数只算有图）
    onResolvedCb(lockedRecord);
    await flushPromises();
    expect(wrapper.text()).toContain("已处理 2 位");
    expect(wrapper.text()).toContain("已补齐 1 位");
  });

  it("手动编辑中关闭对话框恰好取消一次，重开回到批量列表并重新开始", async () => {
    const wrapper = mountDialog({
      mode: "batch",
      artistName: undefined,
      artists: [{ name: "甲", trackCount: 1 }],
    });
    await flushPromises();
    await findManualButtons(wrapper)[0]!.trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("返回批量");

    // 编辑视图中关闭：批量取消一次，编辑视图复位
    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(mocks.cancelQueue).toHaveBeenCalledTimes(1);
    expect(mocks.startBatch).toHaveBeenCalledTimes(1);

    // 重开：回到批量列表视图并重新开始
    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(mocks.startBatch).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("开始补齐");
    expect(wrapper.text()).not.toContain("返回批量");
    expect(wrapper.text()).toContain("0/1");
  });
});
