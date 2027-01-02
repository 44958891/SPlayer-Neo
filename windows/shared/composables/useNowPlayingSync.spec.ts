/**
 * useNowPlayingSync 时间源通知与窗口可见门控验证
 * 断言对象是 RAF 申请/取消次数与时间源通知（帧计数），不声称 CPU/GPU 节省
 * window.api 全部为内存桩：无音频、无网络、无真实 IPC；fetch 被监视并断言零调用
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, ref, type Ref } from "vue";
import type {
  NowPlayingLyricOffsetSync,
  NowPlayingPositionSync,
  NowPlayingSnapshot,
} from "@shared/types/nowPlaying";
import {
  getNowPlayingCurrentMs,
  onNowPlayingTimeChanged,
  useNowPlayingSync,
} from "./useNowPlayingSync";

interface ApiStub {
  setSnapshot: (snap: NowPlayingSnapshot) => void;
  positionCbs: Array<(data: NowPlayingPositionSync) => void>;
  offsetCbs: Array<(data: NowPlayingLyricOffsetSync) => void>;
}

/** 替换 window.api.nowPlaying 为内存桩 */
const stubNowPlayingApi = (): ApiStub => {
  const stub: ApiStub = { setSnapshot: () => {}, positionCbs: [], offsetCbs: [] };
  let snapshot: NowPlayingSnapshot | null = null;
  stub.setSnapshot = (snap) => {
    snapshot = snap;
  };
  (window as unknown as { api: unknown }).api = {
    nowPlaying: {
      requestSnapshot: vi.fn(async () => snapshot),
      update: vi.fn(),
      setLyricOffset: vi.fn(),
      onTrackChange: vi.fn(() => () => {}),
      onLyricChange: vi.fn(() => () => {}),
      onPositionSync: vi.fn((cb: (data: NowPlayingPositionSync) => void) => {
        stub.positionCbs.push(cb);
        return () => {};
      }),
      onLyricOffsetChange: vi.fn((cb: (data: NowPlayingLyricOffsetSync) => void) => {
        stub.offsetCbs.push(cb);
        return () => {};
      }),
    },
  };
  return stub;
};

/** 接管 RAF：记录挂起帧，可手动逐帧驱动并统计挂起数量 */
const installFrameHarness = () => {
  const pending = new Map<number, FrameRequestCallback>();
  let seq = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
    seq += 1;
    pending.set(seq, cb);
    return seq;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id: number) => {
    pending.delete(id);
  });
  return {
    pendingCount: () => pending.size,
    runOne: () => {
      const first = pending.entries().next();
      if (first.done) return;
      const [id, cb] = first.value;
      pending.delete(id);
      cb(performance.now());
    },
  };
};

const makeSnapshot = (overrides: Partial<NowPlayingSnapshot> = {}): NowPlayingSnapshot => ({
  track: null,
  lyric: [
    {
      startTime: 0,
      endTime: 6000,
      words: [{ word: "测", startTime: 0, endTime: 6000 }],
      translatedLyric: "",
      romanLyric: "",
      isBG: false,
      isDuet: false,
    } as never,
  ],
  source: null,
  position: 1000,
  playing: false,
  state: "paused",
  speed: 1,
  lyricOffsetMs: 0,
  sendTimestamp: Date.now(),
  ...overrides,
});

/** 挂载调用真实 useNowPlayingSync 的宿主组件 */
const mountSync = (isVisible?: Ref<boolean>) => {
  const Harness = defineComponent({
    setup() {
      useNowPlayingSync({
        pickIndex: (lyric, time) => {
          let idx = -1;
          lyric.forEach((line, i) => {
            if (time >= line.startTime) idx = i;
          });
          return idx;
        },
        logTag: "spec",
        ...(isVisible ? { isVisible } : {}),
      });
      return () => null;
    },
  });
  return mount(Harness);
};

describe("useNowPlayingSync 时间源通知与可见门控", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("network disabled in test"));
  });

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("暂停态收到 position-sync 锚点重置触发时间源通知，且只申请单帧不自续", async () => {
    const frames = installFrameHarness();
    const stub = stubNowPlayingApi();
    stub.setSnapshot(makeSnapshot({ playing: false, position: 1000, state: "paused" }));
    const wrapper = mountSync();
    await flushPromises();
    await flushPromises();

    const notified: number[] = [];
    const off = onNowPlayingTimeChanged(() => notified.push(getNowPlayingCurrentMs()));

    // 暂停中 seek：5Hz 位置同步携带 playing=false 到达
    stub.positionCbs.forEach((cb) =>
      cb({ position: 8000, playing: false, state: "paused", speed: 1, sendTimestamp: Date.now() }),
    );
    expect(getNowPlayingCurrentMs()).toBe(8000);
    expect(notified).toContain(8000);

    // kickTick 只申请一帧，跑完后暂停态不再自续
    expect(frames.pendingCount()).toBe(1);
    frames.runOne();
    expect(frames.pendingCount()).toBe(0);

    off();
    wrapper.unmount();
  });

  it("播放态 RAF 自续并持续通知时间源，卸载后取消", async () => {
    const frames = installFrameHarness();
    const stub = stubNowPlayingApi();
    stub.setSnapshot(makeSnapshot({ playing: true, position: 1000, state: "playing" }));
    const wrapper = mountSync();
    await flushPromises();
    await flushPromises();

    let notified = 0;
    const off = onNowPlayingTimeChanged(() => {
      notified += 1;
    });

    stub.positionCbs.forEach((cb) =>
      cb({ position: 1000, playing: true, state: "playing", speed: 1, sendTimestamp: Date.now() }),
    );
    expect(frames.pendingCount()).toBe(1);
    frames.runOne();
    expect(frames.pendingCount()).toBe(1);
    frames.runOne();
    expect(notified).toBeGreaterThanOrEqual(2);

    wrapper.unmount();
    expect(frames.pendingCount()).toBe(0);
    off();
  });

  it("isVisible 置假立即停帧，恢复真值补算一帧并续跑", async () => {
    const frames = installFrameHarness();
    const stub = stubNowPlayingApi();
    stub.setSnapshot(makeSnapshot({ playing: true, position: 1000, state: "playing" }));
    const isVisible = ref(true);
    const wrapper = mountSync(isVisible);
    await flushPromises();
    await flushPromises();

    stub.positionCbs.forEach((cb) =>
      cb({ position: 1000, playing: true, state: "playing", speed: 1, sendTimestamp: Date.now() }),
    );
    expect(frames.pendingCount()).toBe(1);

    isVisible.value = false;
    await flushPromises();
    expect(frames.pendingCount()).toBe(0);

    isVisible.value = true;
    await flushPromises();
    expect(frames.pendingCount()).toBe(1);
    frames.runOne();
    expect(frames.pendingCount()).toBe(1);

    wrapper.unmount();
    expect(frames.pendingCount()).toBe(0);
  });

  it("暂停态歌词偏移变化经 syncOnce 触发时间源通知且不申请帧", async () => {
    const frames = installFrameHarness();
    const stub = stubNowPlayingApi();
    stub.setSnapshot(makeSnapshot({ playing: false, position: 2000, state: "paused" }));
    const wrapper = mountSync();
    await flushPromises();
    await flushPromises();

    // 消费挂载时计算初始行的单帧
    frames.runOne();
    expect(frames.pendingCount()).toBe(0);

    const notified: number[] = [];
    const off = onNowPlayingTimeChanged(() => notified.push(getNowPlayingCurrentMs()));

    stub.offsetCbs.forEach((cb) => cb({ trackId: "t1", offsetMs: -500 }));
    expect(notified).toContain(1500);
    expect(frames.pendingCount()).toBe(0);

    off();
    wrapper.unmount();
  });
});
