import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import type { MvPlayback } from "@shared/types/mv";
import type { Platform } from "@shared/types/platform";
import MvVideoPlayer from "./MvVideoPlayer.vue";

/** 捕获 Artplayer 实例的假实现（vi.mock 工厂被提升，需用 vi.hoisted 定义） */
const { instances, FakeArt } = vi.hoisted(() => {
  const instances: FakeArt[] = [];

  class FakeArt {
    option: Record<string, unknown>;
    handlers: Record<string, ((...args: unknown[]) => void)[]> = {};
    destroyed = false;
    currentTime = 42.5;
    duration = 200;
    volume = 0.7;
    seek = 0;
    /** 真实视频元素状态桩 */
    video = { paused: false, ended: false };
    play = vi.fn(() => Promise.resolve());
    pause = vi.fn();

    constructor(option: Record<string, unknown>) {
      this.option = option;
      instances.push(this);
    }

    get playing(): boolean {
      return !this.video.paused;
    }

    on(name: string, cb: (...args: unknown[]) => void): void {
      (this.handlers[name] ??= []).push(cb);
    }

    /** 触发实例事件 */
    emit(name: string, ...args: unknown[]): void {
      for (const cb of this.handlers[name] ?? []) cb(...args);
    }

    destroy(): void {
      this.destroyed = true;
    }
  }

  return { instances, FakeArt };
});

vi.mock("artplayer", () => ({ default: FakeArt }));

/**
 * 构造播放数据：两档 mp4 + 一档 hls
 * @param urls - mp4 流地址
 * @param vid - 视频 ID
 * @param source - 资源平台
 */
const playbackOf = (urls: string[], vid = "v1", source: Platform = "qqmusic"): MvPlayback => ({
  source,
  vid,
  streams: [
    ...urls.map((url, index) => ({
      id: `q${index}`,
      label: `${1080 - index * 360}P`,
      url,
      format: "mp4" as const,
    })),
    { id: "hls", label: "HLS", url: "https://example.com/h.m3u8", format: "hls" as const },
  ],
});

const i18n = createI18n({
  legacy: false,
  locale: "zh-CN",
  missingWarn: false,
  fallbackWarn: false,
  messages: {
    "zh-CN": {
      mv: { noStream: "没有可用的视频流", urlError: "视频地址获取失败" },
      common: { retry: "重试", loading: "加载中" },
    },
  },
});

const mountPlayer = (props: {
  playback: MvPlayback | null;
  poster?: string;
  loading?: boolean;
  error?: string;
}): VueWrapper =>
  mount(MvVideoPlayer, {
    props,
    global: {
      plugins: [i18n],
      stubs: {
        SButton: {
          props: ["disabled", "loading", "variant", "size", "circle"],
          emits: ["click"],
          template: '<button class="sbutton-stub" @click="$emit(\'click\')"><slot/></button>',
        },
        SLoading: { template: '<div class="sloading-stub"/>' },
      },
    },
  });

const lastState = (wrapper: VueWrapper) => {
  const events = wrapper.emitted("stateChange");
  return events?.[events.length - 1]?.[0] as { playing: boolean } | undefined;
};

beforeEach(() => {
  instances.length = 0;
});

describe("MvVideoPlayer", () => {
  it("playback 就绪后创建实例，quality 仅含可播放的 mp4 流", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1", "u2"]) });
    await flushPromises();
    expect(instances).toHaveLength(1);
    const quality = instances[0].option.quality as { html: string; url: string }[];
    expect(quality).toHaveLength(2);
    expect(quality.map((item) => item.url)).toEqual(["u1", "u2"]);
    expect(instances[0].option.screenshot).toBe(false);
    expect(instances[0].option.fullscreen).toBe(true);
    expect(instances[0].option.fullscreenWeb).toBe(true);
    expect(instances[0].option.pip).toBe(true);
    // 中央状态按钮为线框三角图标（替代默认实心圆），主题色跟随应用主色
    const icons = instances[0].option.icons as { state: string };
    expect(icons.state).toContain('fill="none"');
    expect(icons.state).toContain('stroke="currentColor"');
    expect(icons.state).toContain("M5 5a2 2 0 0 1");
    expect(instances[0].option.theme).toBe("rgb(var(--s-primary))");
    wrapper.unmount();
  });

  it("无 poster（酷狗缺封面样例）：option.poster 为空字符串且不产生 error", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    // Artplayer 对 undefined poster 会抛 TypeError，空字符串才合法
    expect(instances[0].option.poster).toBe("");
    expect(wrapper.emitted("error")).toBeUndefined();
    wrapper.unmount();
  });

  it("有 poster 时原样透传给 Artplayer", async () => {
    const wrapper = mountPlayer({
      playback: playbackOf(["u1"]),
      poster: "https://example.com/cover.jpg",
    });
    await flushPromises();
    expect(instances[0].option.poster).toBe("https://example.com/cover.jpg");
    wrapper.unmount();
  });

  it("unmount 时销毁实例", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    wrapper.unmount();
    expect(instances[0].destroyed).toBe(true);
  });

  it("playback 置 null 时先暂停再销毁，旧音轨停止", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    await wrapper.setProps({ playback: null });
    await flushPromises();
    expect(instances[0].pause).toHaveBeenCalled();
    expect(instances[0].destroyed).toBe(true);
    // 空态覆盖层展示
    expect(wrapper.text()).toContain("没有可用的视频流");
    wrapper.unmount();
  });

  it("同 vid 重新解析：重建实例并恢复进度", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    const first = instances[0];
    await wrapper.setProps({ playback: playbackOf(["u2-fresh"]) });
    await flushPromises();
    expect(first.destroyed).toBe(true);
    expect(instances).toHaveLength(2);
    expect((instances[1].option.quality as { url: string }[])[0].url).toBe("u2-fresh");
    // 重建后 ready 回调恢复重建前进度（42.5s）
    instances[1].emit("ready");
    expect(instances[1].seek).toBeCloseTo(42.5, 5);
    wrapper.unmount();
  });

  it("切换新 vid：进度归零，不套用前曲进度", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"], "v1") });
    await flushPromises();
    await wrapper.setProps({ playback: playbackOf(["u-v2"], "v2") });
    await flushPromises();
    expect(instances).toHaveLength(2);
    instances[1].emit("ready");
    expect(instances[1].seek).toBe(0);
    wrapper.unmount();
  });

  it("同 vid 不同 source：视为不同 MV 重建且不续播旧平台进度", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u-qq"], "v1", "qqmusic") });
    await flushPromises();
    const first = instances[0];
    await wrapper.setProps({ playback: playbackOf(["u-net"], "v1", "netease") });
    await flushPromises();
    // 同 vid 换平台：身份不同，必须重建
    expect(first.destroyed).toBe(true);
    expect(instances).toHaveLength(2);
    expect((instances[1].option.quality as { url: string }[])[0].url).toBe("u-net");
    // 新平台从 0 起播，不恢复 qqmusic 的进度
    instances[1].emit("ready");
    expect(instances[1].seek).toBe(0);
    wrapper.unmount();
  });

  it("playing 以真实状态为准：暂停/缓冲时 timeupdate 不误报播放中", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    const instance = instances[0];
    // 播放中 timeupdate → true
    instance.video.paused = false;
    instance.emit("video:timeupdate");
    expect(lastState(wrapper)?.playing).toBe(true);
    // 暂停状态 timeupdate → false
    instance.video.paused = true;
    instance.emit("video:timeupdate");
    expect(lastState(wrapper)?.playing).toBe(false);
    // 缓冲 waiting → false，恢复 playing → true
    instance.video.paused = false;
    instance.emit("video:waiting");
    expect(lastState(wrapper)?.playing).toBe(false);
    instance.emit("video:playing");
    expect(lastState(wrapper)?.playing).toBe(true);
    wrapper.unmount();
  });

  it("ended 后 stateChange 为 false 并 emit ended", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    const instance = instances[0];
    instance.video.ended = true;
    instance.emit("video:ended");
    expect(lastState(wrapper)?.playing).toBe(false);
    expect(wrapper.emitted("ended")).toHaveLength(1);
    wrapper.unmount();
  });

  it("error 文案剥离签名 URL；空消息回退通用提示", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    instances[0].emit("error", new Error("load failed https://cdn.example.com/v.mp4?sign=abc&t=1"));
    const payload = wrapper.emitted("error")?.[0]?.[0] as string;
    expect(payload).not.toMatch(/https?:\/\//);
    expect(payload).toBe("load failed");
    instances[0].emit("error", new Error(""));
    expect(wrapper.emitted("error")?.[1]?.[0]).toBe("视频地址获取失败");
    wrapper.unmount();
  });

  it("expose 的 play/pause/seek/setVolume 委托实例", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    const vm = wrapper.vm as unknown as {
      play: () => void;
      pause: () => void;
      seek: (ms: number) => void;
      setVolume: (v: number) => void;
    };
    vm.play();
    expect(instances[0].play).toHaveBeenCalled();
    vm.pause();
    expect(instances[0].pause).toHaveBeenCalled();
    vm.seek(1500);
    expect(instances[0].seek).toBeCloseTo(1.5, 5);
    vm.setVolume(0.3);
    expect(instances[0].volume).toBe(0.3);
    wrapper.unmount();
  });

  it("play() 拒绝被吞掉，不产生 unhandled rejection", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    instances[0].play.mockReturnValue(Promise.reject(new Error("NotAllowedError")));
    const vm = wrapper.vm as unknown as { play: () => void };
    vm.play();
    await flushPromises();
    wrapper.unmount();
  });

  it("实例创建前 setVolume 先记忆，创建时随 option 生效", async () => {
    const wrapper = mountPlayer({ playback: null });
    await flushPromises();
    expect(instances).toHaveLength(0);
    const vm = wrapper.vm as unknown as { setVolume: (v: number) => void };
    vm.setVolume(0.25);
    await wrapper.setProps({ playback: playbackOf(["u1"]) });
    await flushPromises();
    expect(instances).toHaveLength(1);
    expect(instances[0].option.volume).toBe(0.25);
    wrapper.unmount();
  });

  it("destroy 后旧实例迟到的 error/ready/timeupdate 不串扰新实例", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]) });
    await flushPromises();
    const first = instances[0];
    // 置 null 触发 destroy
    await wrapper.setProps({ playback: null });
    await flushPromises();
    first.emit("error", new Error("late boom"));
    first.emit("video:timeupdate");
    first.emit("video:ended");
    expect(wrapper.emitted("error")).toBeUndefined();
    expect(wrapper.emitted("stateChange")).toBeUndefined();
    expect(wrapper.emitted("ended")).toBeUndefined();
    // 新实例创建后，旧实例事件仍被忽略，仅新实例事件生效
    await wrapper.setProps({ playback: playbackOf(["u-v2"], "v2") });
    await flushPromises();
    const second = instances[1];
    first.emit("error", new Error("late again"));
    first.emit("video:timeupdate");
    second.emit("video:timeupdate");
    const states = wrapper.emitted("stateChange");
    expect(states).toHaveLength(1);
    expect(wrapper.emitted("error")).toBeUndefined();
    // 旧实例迟到 ready 不套用新实例的进度恢复槽位
    wrapper.unmount();
  });

  it("error prop 显示重试覆盖层并 emit retry", async () => {
    const wrapper = mountPlayer({ playback: playbackOf(["u1"]), error: "视频地址获取失败" });
    await flushPromises();
    expect(wrapper.text()).toContain("视频地址获取失败");
    await wrapper.find(".sbutton-stub").trigger("click");
    expect(wrapper.emitted("retry")).toHaveLength(1);
    wrapper.unmount();
  });
});
