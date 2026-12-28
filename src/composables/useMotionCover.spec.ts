import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";
import type { MotionCoverResult } from "@shared/types/motionCover";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { useMotionCover } from "./useMotionCover";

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

// 真实 status/media setup store；仅 stub 其重依赖（队列经 IndexedDB、歌词偏好订阅）
vi.mock("@/stores/queue", () => ({
  getTrack: vi.fn(() => null),
  getQueueItem: vi.fn(() => null),
}));

vi.mock("@/services/lyric/loader", () => ({ watchLyricPreference: vi.fn() }));

const resolveMock =
  vi.fn<(track: Track, requestId?: string) => Promise<MotionCoverResult | null>>();
const cancelMock = vi.fn<(id: string) => Promise<void>>();

const makeTrack = (id: string, albumId?: string): Track => ({
  id,
  source: "netease",
  title: `T${id}`,
  artists: [],
  duration: 180000,
  album: albumId ? { id: albumId, name: "A" } : undefined,
});

const ok = (url: string): MotionCoverResult => ({ url, cacheKey: "k1", source: "netease" });

/** 测试用可写视图：真实 store 的 isPlaying 为只读 computed，写入须走底层 state */
const patchPlaying = (status: ReturnType<typeof useStatusStore>, playing: boolean): void => {
  status.$patch({ state: playing ? "playing" : "paused" });
};

/**
 * 在组件上下文内调用组合式函数，模板经函数 ref 注册真实 video 元素并注入可侦测的媒体方法，
 * 保证 watch/onBeforeUnmount 生命周期与函数 ref 绑定均生效
 */
const setupComposable = () => {
  let res: ReturnType<typeof useMotionCover> | undefined;
  const wrapper = mount(
    defineComponent({
      setup: () => {
        const r = useMotionCover();
        res = r;
        return () => h("video", { ref: r.setVideoRef });
      },
    }),
  );
  const el = wrapper.find("video").element as HTMLVideoElement;
  const calls = {
    play: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
  };
  Object.assign(el, calls);
  return Object.assign(res!, { el, calls, wrapper });
};

const setVisible = (state: "visible" | "hidden"): void => {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
};

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  cancelMock.mockResolvedValue(undefined);
  (window as unknown as { api: unknown }).api = {
    motionCover: { resolve: resolveMock, cancel: cancelMock, stats: vi.fn(), clear: vi.fn() },
  };
  setVisible("visible");
});

afterEach(() => setVisible("visible"));

describe("useMotionCover", () => {
  it("设置关闭时不发起请求", async () => {
    const settings = useSettingsStore();
    const status = useStatusStore();
    const media = useMediaStore();
    settings.system.motionCover.enabled = false;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(resolveMock).not.toHaveBeenCalled();
    expect(motionSrc.value).toBeNull();
  });

  it("可见且开启时请求并生效，携带 requestId", async () => {
    const settings = useSettingsStore();
    const status = useStatusStore();
    const media = useMediaStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValue(ok("cache://a.mp4"));
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      expect.stringMatching(/^motion-cover-/),
    );
    expect(motionSrc.value).toBe("cache://a.mp4");
  });

  it("切歌取消旧请求并丢弃晚到结果", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    let resolveLate: (v: MotionCoverResult | null) => void = () => {};
    resolveMock.mockImplementationOnce(() => new Promise((r) => (resolveLate = r)));
    const { motionSrc } = setupComposable();
    await flushPromises();
    media.track = makeTrack("t2", "a2");
    resolveMock.mockResolvedValueOnce(ok("cache://b.mp4"));
    await flushPromises();
    expect(cancelMock).toHaveBeenCalledWith(resolveMock.mock.calls[0][1]);
    // 旧请求晚到结果必须被丢弃
    resolveLate(ok("cache://stale.mp4"));
    await flushPromises();
    expect(motionSrc.value).toBe("cache://b.mp4");
  });

  it("每曲请求；同 URL 不重建视频，异 URL 切换", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "album-1");
    resolveMock.mockResolvedValueOnce(ok("cache://same.mp4"));
    const { motionSrc, motionReady, onVideoReady } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://same.mp4");
    onVideoReady();
    expect(motionReady.value).toBe(true);
    // 同专辑下一首：仍逐曲请求，返回同 URL 时保留原视频不重置就绪
    media.track = makeTrack("t2", "album-1");
    resolveMock.mockResolvedValueOnce(ok("cache://same.mp4"));
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(motionSrc.value).toBe("cache://same.mp4");
    expect(motionReady.value).toBe(true);
    // 返回不同 URL 时切换并重置就绪
    media.track = makeTrack("t3", "album-1");
    resolveMock.mockResolvedValueOnce(ok("cache://other.mp4"));
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(3);
    expect(motionSrc.value).toBe("cache://other.mp4");
    expect(motionReady.value).toBe(false);
  });

  it("resolve 为 null 时保持静态封面", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1");
    resolveMock.mockResolvedValue(null);
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBeNull();
  });

  it("已有视频后切歌未命中须清残留，不显示上一首视频", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://a.mp4"));
    const { motionSrc, motionReady, onVideoReady } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a.mp4");
    onVideoReady();
    expect(motionReady.value).toBe(true);
    // 切歌未命中：立即回退静态，旧视频与 ready 均不得残留
    media.track = makeTrack("t2", "a1");
    resolveMock.mockResolvedValueOnce(null);
    await flushPromises();
    expect(motionSrc.value).toBeNull();
    expect(motionReady.value).toBe(false);
  });

  it("收起大播放器即清空并同步释放视频", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1");
    resolveMock.mockResolvedValue(ok("cache://a.mp4"));
    const { motionSrc, calls } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a.mp4");
    status.isPlayerExpanded = false;
    await flushPromises();
    expect(motionSrc.value).toBeNull();
    // 请求已完成，收起无需 cancel；在途取消由切歌用例覆盖
    expect(cancelMock).not.toHaveBeenCalled();
    // 不等离场过渡，立即同步释放
    expect(calls.pause).toHaveBeenCalled();
    expect(calls.load).toHaveBeenCalled();
    expect(calls.removeAttribute).toHaveBeenCalled();
  });

  it("页面隐藏时立即回退静态", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1");
    resolveMock.mockResolvedValue(ok("cache://a.mp4"));
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a.mp4");
    setVisible("hidden");
    await flushPromises();
    expect(motionSrc.value).toBeNull();
  });

  it("A→B→A 回切后取新结果，B 晚到不覆盖", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://a.mp4"));
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a.mp4");
    // 切到 B：请求挂起
    media.track = makeTrack("t2", "a2");
    let resolveB: (v: MotionCoverResult | null) => void = () => {};
    resolveMock.mockImplementationOnce(() => new Promise((r) => (resolveB = r)));
    await flushPromises();
    // 回切到 A：A 走新请求
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://a2.mp4"));
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a2.mp4");
    // B 的晚到结果必须被丢弃
    resolveB(ok("cache://b.mp4"));
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a2.mp4");
  });

  it("sourcePriority 变更触发重取", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://a.mp4"));
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a.mp4");
    settings.system.motionCover.sourcePriority = ["apple", "netease"];
    resolveMock.mockResolvedValueOnce({ url: "cache://am.mp4", cacheKey: "k1", source: "apple" });
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(motionSrc.value).toBe("cache://am.mp4");
  });

  it("收起后重开重新 resolve，不残留前端地址", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://a.mp4"));
    const { motionSrc } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://a.mp4");
    // 收起清空地址
    status.isPlayerExpanded = false;
    await flushPromises();
    expect(motionSrc.value).toBeNull();
    // 重开同专辑曲目：重新走 resolve（后端缓存命中同 URL 则保留视频）
    status.isPlayerExpanded = true;
    resolveMock.mockResolvedValueOnce(ok("cache://a.mp4"));
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(motionSrc.value).toBe("cache://a.mp4");
  });

  it("视频 error 后回退并仅重取一次", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://broken.mp4"));
    resolveMock.mockResolvedValueOnce(ok("cache://fixed.mp4"));
    const { motionSrc, onVideoError } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://broken.mp4");
    // 缓存被清导致失效：立即回退静态并重取一次
    onVideoError();
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(motionSrc.value).toBe("cache://fixed.mp4");
    // 再次 error 不再循环重取
    onVideoError();
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(motionSrc.value).toBeNull();
  });

  it("跟随播放状态手动控制视频播放暂停", async () => {
    const status = useStatusStore();
    const { calls } = setupComposable();
    patchPlaying(status, true);
    await flushPromises();
    expect(calls.play).toHaveBeenCalled();
    patchPlaying(status, false);
    await flushPromises();
    expect(calls.pause).toHaveBeenCalled();
  });

  it("播放被拒后回退静态并重取一次", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1", "a1");
    resolveMock.mockResolvedValueOnce(ok("cache://v.mp4"));
    resolveMock.mockResolvedValueOnce(ok("cache://v2.mp4"));
    const { motionSrc, calls } = setupComposable();
    await flushPromises();
    expect(motionSrc.value).toBe("cache://v.mp4");
    // 程序化 play 被策略拒绝（如 user-gesture-required）：可观察且回退，不冒充动态
    calls.play.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    patchPlaying(status, true);
    await flushPromises();
    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(motionSrc.value).toBe("cache://v2.mp4");
  });

  it("首帧就绪且音乐播放中时补发播放", async () => {
    const status = useStatusStore();
    patchPlaying(status, true);
    const { onVideoReady, motionReady, calls } = setupComposable();
    onVideoReady();
    expect(motionReady.value).toBe(true);
    expect(calls.play).toHaveBeenCalled();
  });

  it("卸载时取消请求并释放视频", async () => {
    const status = useStatusStore();
    const media = useMediaStore();
    const settings = useSettingsStore();
    settings.system.motionCover.enabled = true;
    status.isPlayerExpanded = true;
    media.track = makeTrack("t1");
    let resolveLate: (v: MotionCoverResult | null) => void = () => {};
    resolveMock.mockImplementationOnce(() => new Promise((r) => (resolveLate = r)));
    const { motionSrc, calls, wrapper } = setupComposable();
    await flushPromises();
    wrapper.unmount();
    expect(cancelMock).toHaveBeenCalled();
    expect(calls.pause).toHaveBeenCalled();
    resolveLate(ok("cache://late.mp4"));
    await flushPromises();
    // 卸载后晚到结果不再写入
    expect(motionSrc.value).toBeNull();
  });
});
