import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";
import type { MotionCoverResult } from "@shared/types/motionCover";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import PlayerCover from "./PlayerCover.vue";

// 真实 status/media setup store；仅 stub 其重依赖（队列经 IndexedDB、歌词偏好订阅）
vi.mock("@/stores/queue", () => ({
  getTrack: vi.fn(() => null),
  getQueueItem: vi.fn(() => null),
}));

vi.mock("@/services/lyric/loader", () => ({ watchLyricPreference: vi.fn() }));

vi.mock("@/stores/settings", async () => {
  const { defineStore } = await import("pinia");
  return {
    useSettingsStore: defineStore("settings", {
      state: () => ({
        system: {
          motionCover: { enabled: false, sourcePriority: ["netease"], cacheLimitMb: 512 },
        },
        lyric: { cjkTransform: "none" },
      }),
    }),
  };
});

const resolveMock =
  vi.fn<(track: Track, requestId?: string) => Promise<MotionCoverResult | null>>();

const makeTrack = (id: string): Track => ({
  id,
  source: "netease",
  title: `T${id}`,
  artists: [],
  duration: 180000,
  album: { id: "a1", name: "A" },
  cover: "https://example/cover.jpg",
});

const mountCover = () =>
  mount(PlayerCover, {
    global: {
      stubs: {
        DetailCover: { props: ["src", "fallback"], template: "<img :src='src' />" },
      },
    },
  });

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  (window as unknown as { api: unknown }).api = {
    player: { getCoverRaw: vi.fn().mockResolvedValue({ success: false, data: null }) },
    motionCover: { resolve: resolveMock, cancel: vi.fn(), stats: vi.fn(), clear: vi.fn() },
  };
});

describe("PlayerCover 动态封面", () => {
  it("默认仅渲染静态封面", () => {
    const media = useMediaStore();
    media.track = makeTrack("t1");
    const wrapper = mountCover();
    expect(wrapper.find("img").attributes("src")).toBe("https://example/cover.jpg");
    expect(wrapper.find("video").exists()).toBe(false);
  });

  it("设置开启后渲染静音无声视频层", async () => {
    const status = useStatusStore();
    const settings = useSettingsStore();
    const media = useMediaStore();
    status.isPlayerExpanded = true;
    settings.system.motionCover.enabled = true;
    media.track = makeTrack("t1");
    resolveMock.mockResolvedValue({ url: "cache://m.mp4", cacheKey: "k", source: "netease" });
    const wrapper = mountCover();
    await flushPromises();
    const video = wrapper.find("video");
    expect(video.exists()).toBe(true);
    const el = video.element as HTMLVideoElement;
    expect(el.muted).toBe(true);
    expect(el.loop).toBe(true);
    expect(el.hasAttribute("playsinline")).toBe(true);
    expect(el.getAttribute("src")).toBe("cache://m.mp4");
  });

  it("函数 ref 与 loadeddata currentTarget 双路绑定真实元素并驱动播放", async () => {
    const settings = useSettingsStore();
    const status = useStatusStore();
    const media = useMediaStore();
    status.isPlayerExpanded = true;
    settings.system.motionCover.enabled = true;
    media.track = makeTrack("t1");
    resolveMock.mockResolvedValue({ url: "cache://m.mp4", cacheKey: "k", source: "netease" });
    const wrapper = mountCover();
    await flushPromises();
    const el = wrapper.find("video").element as HTMLVideoElement;
    const playSpy = vi.spyOn(el, "play").mockResolvedValue(undefined);
    // 真实 store 走 $patch 底层 state，与预览 harness App.vue 同路径
    status.$patch({ state: "playing" });
    await flushPromises();
    expect(playSpy).toHaveBeenCalled();
    // loadeddata 事件 currentTarget 路径：不经 watch 依赖也能拿到真实元素补发播放
    playSpy.mockClear();
    el.dispatchEvent(new Event("loadeddata"));
    await flushPromises();
    expect(playSpy).toHaveBeenCalled();
  });

  it("收起播放页后视频卸载", async () => {
    const settings = useSettingsStore();
    const status = useStatusStore();
    const media = useMediaStore();
    status.isPlayerExpanded = true;
    settings.system.motionCover.enabled = true;
    media.track = makeTrack("t1");
    resolveMock.mockResolvedValue({ url: "cache://m.mp4", cacheKey: "k", source: "netease" });
    const wrapper = mountCover();
    await flushPromises();
    expect(wrapper.find("video").exists()).toBe(true);
    status.isPlayerExpanded = false;
    await flushPromises();
    expect(wrapper.find("video").exists()).toBe(false);
  });
});
