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
import SCard from "@/components/ui/SCard.vue";
import SButton from "@/components/ui/SButton.vue";
import zhCN from "@/i18n/locales/zh-CN.json";
import enUS from "@/i18n/locales/en-US.json";
import { reactive } from "vue";
import { createI18n } from "vue-i18n";
import type { TrackDetail } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  media: {
    track: { source: "netease" },
    detail: null as TrackDetail | null,
    playbackSource: undefined as TrackDetail["playbackSource"],
  },
}));
vi.mock("@/stores/media", () => ({ useMediaStore: () => mocks.media }));
import PlaybackSourceDialog from "./PlaybackSourceDialog.vue";

enableAutoUnmount(afterEach);

/** 挂载真实弹窗、卡片与按钮，仅模拟来源 store 和图标
 * @param locale - 用于检查长英文与本地化回退的界面语言
 * @returns 可验证来源语义和关闭交互的组件实例
 */
const render = (locale = "test") =>
  mount(PlaybackSourceDialog, {
    attachTo: document.body,
    props: { open: true },
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale,
          missingWarn: false,
          fallbackWarn: false,
          messages: { test: {}, "zh-CN": zhCN, "en-US": enUS },
        }),
      ],
      components: {
        SDialog,
        SCard,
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
        IconLucideX: true,
        SLoading: true,
      },
    },
  });

describe("播放来源详情", () => {
  beforeEach(() => {
    mocks.media = reactive({
      track: { source: "netease" },
      detail: null,
      playbackSource: undefined,
    });
  });
  it("沿用输出信息的主题、摘要卡片、滚动容器与关闭按钮", async () => {
    const wrapper = render();
    const dialog = wrapper.getComponent(SDialog);
    expect(dialog.props("cover")).toBe(false);
    expect(dialog.props("destroyOnClose")).toBe(true);
    expect(dialog.props("width")).toBe("min(460px, calc(100vw - 32px))");
    const content = wrapper.get('[role="dialog"]');
    expect(content.classes()).toContain("bg-surface-alt");
    expect(content.classes()).toContain("rounded-xl");
    expect(content.attributes("style")).toContain("max-height: 85vh");
    expect(content.find(".overflow-y-auto.min-h-0").exists()).toBe(true);
    const cards = wrapper.findAllComponents(SCard);
    expect(cards).toHaveLength(4);
    for (const card of cards) {
      expect(card.props()).toMatchObject({ size: "small", radius: "lg", variant: "settings" });
    }
    const close = wrapper
      .findAllComponents(SButton)
      .find((button) => button.text() === "common.close")!;
    expect(close.props("variant")).toBe("secondary");
    await close.trigger("click");
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });

  it.each(["zh-CN", "en-US"])("%s 长插件名、ID 与版本全文可换行且不截断", (locale) => {
    const name = "LongPluginNameWithoutSpaces".repeat(8);
    const id = "plugin-id-with-long-identity".repeat(8);
    const version = "2.3.0-long-current-version".repeat(4);
    mocks.media.playbackSource = {
      provider: "plugin",
      pluginId: id,
      pluginManifest: { name, version },
    };
    const wrapper = render(locale);
    for (const value of [name, id, version]) {
      const cell = wrapper.findAll("dd").find((entry) => entry.text() === value)!;
      expect(cell.exists()).toBe(true);
      expect(cell.classes()).toContain("[overflow-wrap:anywhere]");
      expect(cell.classes()).not.toContain("truncate");
    }
    expect(wrapper.text()).not.toMatch(/player\.sourceInfo\.|quality\.details|common\.close/);
  });

  it("沿用真实对话框的 Escape 键关闭并同步 open", async () => {
    const wrapper = render();
    await flushPromises();
    await wrapper.get('[role="dialog"]').trigger("keydown", { key: "Escape" });
    await flushPromises();
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
  });

  it.each(["official", "plugin", "cache", "download", "local", "streaming"] as const)(
    "%s 播放方式保留自身身份，不从音质推断供应者",
    (provider) => {
      mocks.media.playbackSource = { provider };
      const wrapper = render();
      expect(wrapper.findAllComponents(SCard)[1].text()).toContain(
        `player.sourceInfo.providers.${provider}`,
      );
      expect(wrapper.text()).toContain("player.sourceInfo.noHistory");
      expect(wrapper.text()).toContain("player.sourceInfo.pending");
    },
  );

  it.each(["response", "plugin", "request", "filename", "catalog"] as const)(
    "%s 证据保持原语义，历史来源缺失不补猜",
    (evidence) => {
      mocks.media.playbackSource = { provider: "download" };
      mocks.media.detail = {
        quality: { codec: "flac", sampleRate: 96000, bitsPerSample: 24, bitRate: 0, channels: 2 },
        externalLyrics: [],
        qualityProvenance: { provider: "plugin", evidence, requestedSelection: "netease:hires" },
      };
      const wrapper = render();
      expect(wrapper.text()).toContain(`player.sourceInfo.evidenceTypes.${evidence}`);
      expect(wrapper.text()).toContain("quality.option.netease.hi-res");
      expect(wrapper.text()).toContain("Hi-Res · FLAC · 96 kHz · 24 bit");
      expect(wrapper.text()).toContain("player.sourceInfo.noHistory");
      expect(wrapper.text().includes("player.sourceInfo.requestOnly")).toBe(evidence === "request");
    },
  );

  it("请求档位未确认仍显示实际插件与当前版本，不展示地址和密钥", () => {
    mocks.media.playbackSource = {
      provider: "cache",
      originProvider: "plugin",
      pluginId: "actual-plugin",
      pluginManifest: { name: "CurrentPlugin", version: "2.3" },
    };
    mocks.media.detail = {
      quality: {
        codec: "flac",
        sampleRate: 44100,
        bitsPerSample: 16,
        bitRate: 900000,
        channels: 2,
      },
      externalLyrics: [],
      qualityProvenance: { provider: "plugin", evidence: "request", pluginId: "actual-plugin" },
    };
    Object.assign(mocks.media.playbackSource, {
      url: "https://secret",
      path: "C:/secret",
      keys: "hidden",
    });
    const wrapper = render();
    expect(wrapper.text()).toContain("actual-plugin");
    expect(wrapper.text()).toContain("CurrentPlugin");
    expect(wrapper.text()).toContain("2.3");
    expect(wrapper.text()).toContain("player.sourceInfo.currentManifest");
    expect(wrapper.text()).toContain("player.sourceInfo.requestOnly");
    expect(wrapper.text()).not.toMatch(/secret|hidden/);
  });
  it("未知文件不猜请求档位和插件，成功换曲后的来源同步更新", async () => {
    mocks.media.playbackSource = { provider: "local" };
    mocks.media.detail = {
      quality: { codec: "unknown", sampleRate: 0, bitsPerSample: 0, bitRate: 0, channels: 0 },
      externalLyrics: [],
    };
    const wrapper = render();
    expect(wrapper.text()).toContain("player.sourceInfo.unknown");
    expect(wrapper.text()).not.toContain("LQ");
    expect(wrapper.text()).not.toContain("player.sourceInfo.pluginId");
    mocks.media.playbackSource = { provider: "streaming", originProvider: "streaming" };
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain("player.sourceInfo.providers.streaming");
    expect(wrapper.text()).not.toContain("player.sourceInfo.providers.local");
  });
});
