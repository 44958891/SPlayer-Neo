import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import i18n from "@/i18n";
import { useSettingsStore } from "@/stores/settings";
import PlatformQualityConfig from "./PlatformQualityConfig.vue";

vi.mock("@/services/lyric/loader", () => ({ watchLyricPreference: vi.fn() }));

/** settings store 初始化会订阅窗口 IPC 并拉取开关状态，测试环境补最小桩件 */
const noop = (): void => undefined;
Object.assign(window, {
  api: {
    desktopLyric: { onConfigChange: vi.fn(() => noop) },
    dynamicIsland: { onConfigChange: vi.fn(() => noop) },
    window: {
      onDesktopLyricVisibilityChange: vi.fn(() => noop),
      onDynamicIslandVisibilityChange: vi.fn(() => noop),
      onTaskbarLyricVisibilityChange: vi.fn(() => noop),
      isDesktopLyricOpen: vi.fn(() => Promise.resolve(false)),
      isDynamicIslandOpen: vi.fn(() => Promise.resolve(false)),
      isTaskbarLyricOpen: vi.fn(() => Promise.resolve(false)),
    },
    config: { getAll: vi.fn(() => Promise.resolve({})), set: vi.fn(() => Promise.resolve()) },
  },
});

/** SSelect 桩件：选项渲染为按钮，便于触发 update:modelValue */
const SSelectStub = {
  props: ["modelValue", "options", "placeholder"],
  emits: ["update:modelValue"],
  template: `<div><button
    v-for="o in options"
    :key="String(o.value)"
    :data-value="String(o.value)"
    @click="$emit('update:modelValue', o.value)"
  >{{ o.label }}</button></div>`,
};

/**
 * 挂载平台音质配置面板
 * @param mode - playback 读各平台独立偏好，download 读原下载配置
 */
const mountConfig = async (mode: "playback" | "download") => {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(PlatformQualityConfig, {
    props: { mode },
    global: {
      plugins: [pinia, i18n],
      stubs: { SSelect: SSelectStub, QualityIcon: true },
    },
  });
  await wrapper.vm.$nextTick();
  return wrapper;
};

const select = (wrapper: ReturnType<typeof mount>, value: string) =>
  wrapper.find(`button[data-value="${value}"]`).trigger("click");

describe("PlatformQualityConfig 播放音质按平台独立保存", () => {
  beforeEach(() => {
    i18n.global.locale.value = "zh-CN";
  });

  it("播放模式写当前平台 {level, selection}，其他平台不受影响", async () => {
    const wrapper = await mountConfig("playback");
    const settings = useSettingsStore();
    await select(wrapper, "netease:lossless");
    await select(wrapper, "kuwo");
    await select(wrapper, "kuwo:flac");
    expect(settings.player.qualityByPlatform).toEqual({
      netease: { level: "lossless", selection: "netease:lossless" },
      kuwo: { level: "lossless", selection: "kuwo:flac" },
    });
    expect(wrapper.text()).toContain(i18n.global.t("quality.selection.perPlatformHint"));
  });

  it("下载模式仍走原下载配置，不写播放偏好", async () => {
    const wrapper = await mountConfig("download");
    const settings = useSettingsStore();
    const spy = vi.spyOn(settings, "setSystem").mockResolvedValue(undefined);
    await select(wrapper, "netease:lossless");
    expect(spy).toHaveBeenNthCalledWith(1, "download.quality", "lossless");
    expect(spy).toHaveBeenNthCalledWith(2, "download.qualitySelection", "netease:lossless");
    expect(settings.player.qualityByPlatform).toEqual({});
    expect(wrapper.text()).toContain(i18n.global.t("quality.selection.defaultHint"));
  });
});
