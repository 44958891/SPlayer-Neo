import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";
import { createPinia, setActivePinia } from "pinia";
import i18n from "@/i18n";
import LocalLyricRepoConfig from "./LocalLyricRepoConfig.vue";

/** pickLyricRepoDir 桩件，各用例注入返回值 */
const pickMock = vi.fn<() => Promise<string | null>>();

/** 测试环境补最小 window.api 桩件 */
Object.assign(window, {
  api: {
    lyrics: { pickLyricRepoDir: pickMock },
    system: { platform: "win32" },
  },
});

/** SButton 桩件：disabled 走 prop，其余属性透传，转发 click */
const SButtonStub = {
  props: ["disabled"],
  emits: ["click"],
  template: `<button :disabled="disabled" @click="$emit('click')"><slot name="icon" /><slot /></button>`,
};

/** SDialog 桩件：open 时渲染默认与 footer 插槽，close 回传 update:open */
const SDialogStub = defineComponent({
  props: { open: Boolean, title: String, description: String },
  emits: ["update:open"],
  setup(_, { emit }) {
    /** 关闭弹窗 */
    const closeDialog = (): void => emit("update:open", false);
    return { closeDialog };
  },
  template: `<div v-if="open" class="s-dialog-stub"><slot /><slot name="footer" :close="closeDialog" /></div>`,
});

/** SCard 桩件 */
const SCardStub = { template: `<div class="s-card-stub"><slot /></div>` };

const iconStubs = {
  IconLucideFolder: true,
  IconLucideChevronUp: true,
  IconLucideChevronDown: true,
  IconLucideFolderPlus: true,
  IconLucideTrash2: true,
};

/** 双语文案取自同一 i18n 实例，避免硬编码语言 */
const labels = {
  choose: i18n.global.t("settings.localLyricRepoDirs.choose"),
  clear: i18n.global.t("settings.localLyricRepoDirs.clear"),
  moveUp: i18n.global.t("settings.localLyricRepoDirs.moveUp"),
  moveDown: i18n.global.t("settings.localLyricRepoDirs.moveDown"),
  unset: i18n.global.t("settings.localLyricRepoDirs.unset"),
  duplicate: i18n.global.t("settings.localLyricRepoDirs.duplicate"),
  pickFailed: i18n.global.t("settings.localLyricRepoDirs.pickFailed"),
  confirm: i18n.global.t("common.confirm"),
  cancel: i18n.global.t("common.cancel"),
};

/**
 * 挂载歌词库目录配置组件
 * @param modelValue - 初始目录列表
 */
const mountConfig = async (modelValue: string[]): Promise<VueWrapper> => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(LocalLyricRepoConfig, {
    props: { modelValue },
    global: {
      plugins: [pinia, i18n],
      stubs: { SButton: SButtonStub, SDialog: SDialogStub, SCard: SCardStub, ...iconStubs },
      directives: { tooltip: {} },
    },
  });
  await flushPromises();
  return wrapper;
};

/** 点击触发按钮打开弹窗 */
const openDialog = async (wrapper: VueWrapper): Promise<void> => {
  await wrapper.find("button").trigger("click");
  await flushPromises();
};

/**
 * 按文本查找按钮
 * @param wrapper - 组件包装器
 * @param text - 按钮文本片段
 */
const textBtn = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll("button").filter((btn) => btn.text().includes(text));

/** 按序号取目录行数 */
const rowCount = (wrapper: VueWrapper) => wrapper.findAll(".s-card-stub").length;

describe("LocalLyricRepoConfig", () => {
  it("无目录时展示空态", async () => {
    const wrapper = await mountConfig([]);
    await openDialog(wrapper);
    expect(wrapper.text()).toContain(labels.unset);
    expect(rowCount(wrapper)).toBe(0);
  });

  it("选择目录追加草稿，确认后按顺序写回", async () => {
    pickMock.mockResolvedValueOnce("D:\\Music\\LRC");
    const wrapper = await mountConfig([]);
    await openDialog(wrapper);
    await textBtn(wrapper, labels.choose)[0].trigger("click");
    await flushPromises();
    expect(rowCount(wrapper)).toBe(1);
    await textBtn(wrapper, labels.confirm)[0].trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([["D:\\Music\\LRC"]]);
  });

  it("重复目录（大小写与分隔符差异）不追加并提示", async () => {
    pickMock.mockResolvedValueOnce("d:/music/lyrics/");
    const wrapper = await mountConfig(["D:\\Music\\Lyrics"]);
    await openDialog(wrapper);
    await textBtn(wrapper, labels.choose)[0].trigger("click");
    await flushPromises();
    expect(rowCount(wrapper)).toBe(1);
    expect(wrapper.text()).toContain(labels.duplicate);
  });

  it("达到 16 个上限时禁用添加", async () => {
    const wrapper = await mountConfig(Array.from({ length: 16 }, (_, i) => `D:\\L${i}`));
    await openDialog(wrapper);
    expect(textBtn(wrapper, labels.choose)[0].attributes("disabled")).toBeDefined();
  });

  it("下移目录调整优先级顺序", async () => {
    const wrapper = await mountConfig(["D:\\A", "D:\\B", "D:\\C"]);
    await openDialog(wrapper);
    await wrapper.findAll(`button[aria-label="${labels.moveDown}"]`)[0].trigger("click");
    await textBtn(wrapper, labels.confirm)[0].trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([["D:\\B", "D:\\A", "D:\\C"]]);
  });

  it("移除目录后写回剩余列表", async () => {
    const wrapper = await mountConfig(["D:\\A", "D:\\B"]);
    await openDialog(wrapper);
    await wrapper.findAll(`button[aria-label="${labels.clear}"]`)[0].trigger("click");
    await textBtn(wrapper, labels.confirm)[0].trigger("click");
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual([["D:\\B"]]);
  });

  it("弹窗关闭后丢弃在途目录选择结果", async () => {
    let resolvePick: (dir: string | null) => void = () => undefined;
    pickMock.mockImplementationOnce(
      () => new Promise<string | null>((resolve) => (resolvePick = resolve)),
    );
    const wrapper = await mountConfig(["D:\\A"]);
    await openDialog(wrapper);
    await textBtn(wrapper, labels.choose)[0].trigger("click");
    await textBtn(wrapper, labels.cancel)[0].trigger("click");
    resolvePick("D:\\Late");
    await flushPromises();
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
    await wrapper.find("button").trigger("click");
    await flushPromises();
    expect(rowCount(wrapper)).toBe(1);
  });

  it("目录选择失败时提示且不追加", async () => {
    pickMock.mockRejectedValueOnce(new Error("boom"));
    const wrapper = await mountConfig([]);
    await openDialog(wrapper);
    await textBtn(wrapper, labels.choose)[0].trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain(labels.pickFailed);
    expect(wrapper.emitted("update:modelValue")).toBeUndefined();
  });
});
