/**
 * 任务栏歌词行 RAF 门控验证（性能审计 P1 整改）
 * 断言对象是动画帧的申请/取消次数与单帧 DOM 渲染结果（帧计数），不声称 CPU/GPU 节省
 * 时间源与可见状态全部经 mock / props 注入：无音频、无网络、无真实 IPC
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";

// 控制共享时间源：clock.ms 即 getNowPlayingCurrentMs() 的返回值
const timeMock = vi.hoisted(() => ({
  ms: 0,
  listeners: new Set<() => void>(),
}));

vi.mock("@windows/shared/composables/useNowPlayingSync", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@windows/shared/composables/useNowPlayingSync")>();
  return {
    ...actual,
    getNowPlayingCurrentMs: () => timeMock.ms,
    onNowPlayingTimeChanged: (listener: () => void) => {
      timeMock.listeners.add(listener);
      return () => {
        timeMock.listeners.delete(listener);
      };
    },
  };
});

import TaskbarLyricLine from "@windows/taskbar-lyric/components/TaskbarLyricLine.vue";
import type { Component } from "vue";
import type { LyricLine } from "@shared/types/lyrics";

/** 生成一行带逐字时间的歌词（CJK 单字词 ×40，6 秒行） */
const makeLine = (durationMs = 6000): LyricLine =>
  ({
    startTime: 0,
    endTime: durationMs,
    words: Array.from({ length: 40 }, (_, i) => ({
      word: `字${i}`,
      startTime: (i * durationMs) / 40,
      endTime: ((i + 1) * durationMs) / 40,
    })),
    translatedLyric: "",
    romanLyric: "",
    isBG: false,
    isDuet: false,
  }) as unknown as LyricLine;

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

/** 让 .scroll-content 宽 500、.scroll-wrapper 宽 200，制造 300px 溢出；宽度可动态调整模拟 resize */
const stubOverflowRects = (): { content: number; wrapper: number } => {
  const widths = { content: 500, wrapper: 200 };
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const width = this.classList.contains("scroll-content")
      ? widths.content
      : this.classList.contains("scroll-wrapper")
        ? widths.wrapper
        : 0;
    return {
      width,
      height: 10,
      top: 0,
      left: 0,
      right: width,
      bottom: 10,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });
  return widths;
};

/** 可手动触发回调的 ResizeObserver 替身，用于模拟窗口尺寸变化 */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  private callback: ResizeObserverCallback;

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }

  /* eslint-disable @typescript-eslint/no-empty-function -- 手动触发替身，故意空实现 */
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  /* eslint-enable @typescript-eslint/no-empty-function */

  /** 触发一次尺寸变化回调 */
  static triggerAll(): void {
    for (const instance of FakeResizeObserver.instances) {
      instance.callback([], instance as unknown as ResizeObserver);
    }
  }
}

/** 触发共享时间源通知（真实实现里由锚点重置 / 5Hz 同步触发） */
const notifyTimeChanged = (): void => {
  for (const listener of timeMock.listeners) listener();
};

/** 行尾前 2s 完成滚动：0-6s 行在 4s 时滚动进度为 1 */
const mountLine = (props: Record<string, unknown>) =>
  mount(TaskbarLyricLine as unknown as Component, {
    props: { anchor: "left", ...props },
  });

describe("任务栏歌词行 RAF 门控", () => {
  beforeEach(() => {
    timeMock.ms = 0;
    timeMock.listeners.clear();
    FakeResizeObserver.instances.length = 0;
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("播放中逐字行持续自续动画帧，暂停即取消，恢复播放重新续跑", async () => {
    const frames = installFrameHarness();
    const wrapper = mountLine({
      line: makeLine(),
      text: "字0字1",
      wordByWord: true,
      playing: true,
    });
    await nextTick();
    expect(frames.pendingCount()).toBe(1);
    frames.runOne();
    expect(frames.pendingCount()).toBe(1);

    wrapper.setProps({ playing: false });
    await nextTick();
    expect(frames.pendingCount()).toBe(0);

    wrapper.setProps({ playing: true });
    await nextTick();
    expect(frames.pendingCount()).toBe(1);

    wrapper.unmount();
    expect(frames.pendingCount()).toBe(0);
  });

  it("窗口隐藏（主进程显式事件）取消动画帧且跳过单帧渲染，恢复可见补一帧并续跑", async () => {
    const frames = installFrameHarness();
    stubOverflowRects();
    const wrapper = mountLine({ line: makeLine(), wordByWord: false, playing: true });
    await nextTick();
    expect(frames.pendingCount()).toBe(1);
    const content = wrapper.find(".scroll-content").element as HTMLElement;
    timeMock.ms = 4000;
    frames.runOne();
    expect(content.style.transform).toBe("translateX(-300.000px)");

    wrapper.setProps({ visible: false });
    await nextTick();
    expect(frames.pendingCount()).toBe(0);

    // 隐藏期间时间推进 + seek 通知：不申请帧也不改写样式
    timeMock.ms = 2600;
    notifyTimeChanged();
    expect(frames.pendingCount()).toBe(0);
    expect(content.style.transform).toBe("translateX(-300.000px)");

    wrapper.setProps({ visible: true });
    await nextTick();
    expect(frames.pendingCount()).toBe(1);
    expect(content.style.transform).toBe("translateX(-150.000px)");

    wrapper.unmount();
    expect(frames.pendingCount()).toBe(0);
  });

  it("关闭逐字且无溢出时播放中不申请任何动画帧，时间源变化只补单帧", async () => {
    const frames = installFrameHarness();
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const wrapper = mountLine({
      line: makeLine(),
      text: "短文本",
      wordByWord: false,
      playing: true,
    });
    await nextTick();
    expect(frames.pendingCount()).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();

    timeMock.ms += 5000;
    notifyTimeChanged();
    expect(frames.pendingCount()).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it("溢出行播放中循环推进滚动，暂停后停帧且 seek 经时间源通知单帧跳到新位置", async () => {
    const frames = installFrameHarness();
    stubOverflowRects();
    const wrapper = mountLine({ line: makeLine(), wordByWord: false, playing: true });
    await nextTick();
    expect(frames.pendingCount()).toBe(1);
    const content = wrapper.find(".scroll-content").element as HTMLElement;

    frames.runOne();
    expect(content.style.transform).toBe("translateX(0)");

    timeMock.ms = 4000;
    frames.runOne();
    expect(content.style.transform).toBe("translateX(-300.000px)");

    wrapper.setProps({ playing: false });
    await nextTick();
    expect(frames.pendingCount()).toBe(0);

    timeMock.ms = 2600;
    notifyTimeChanged();
    expect(content.style.transform).toBe("translateX(-150.000px)");
    expect(frames.pendingCount()).toBe(0);

    wrapper.unmount();
  });

  it("暂停态逐字进度经时间源通知单帧刷新，无需动画循环", async () => {
    const frames = installFrameHarness();
    const wrapper = mountLine({ line: makeLine(), wordByWord: true, playing: false });
    await nextTick();
    expect(frames.pendingCount()).toBe(0);
    const firstWord = wrapper.find(".tb-word").element as HTMLElement;

    timeMock.ms = 1000;
    notifyTimeChanged();
    expect(firstWord.style.getPropertyValue("--p")).toBe("calc(100.0% + 2.00px)");
    expect(frames.pendingCount()).toBe(0);

    wrapper.unmount();
  });

  it("尺寸变化更新溢出后词节点保留，逐字进度继续推进且帧数稳定", async () => {
    const widths = stubOverflowRects();
    const frames = installFrameHarness();
    const wrapper = mountLine({ line: makeLine(), wordByWord: true, playing: true });
    await nextTick();
    expect(frames.pendingCount()).toBe(1);
    const firstWord = wrapper.find(".tb-word").element as HTMLElement;

    timeMock.ms = 75;
    frames.runOne();
    expect(firstWord.style.getPropertyValue("--p")).toBe("calc(50.0% + 0.00px)");

    // 模拟窗口 resize：内容收窄到不再溢出（ResizeObserver 回调触发重测）
    widths.content = 150;
    FakeResizeObserver.triggerAll();
    await nextTick();
    // 滚动需求消失但逐字仍需逐帧，循环不中断
    expect(frames.pendingCount()).toBe(1);

    timeMock.ms = 100;
    frames.runOne();
    // 词节点集合未被清空：resize 后进度仍能写入同一节点
    expect(firstWord.style.getPropertyValue("--p")).toBe("calc(66.7% + 0.67px)");
    expect(frames.pendingCount()).toBe(1);

    wrapper.unmount();
    expect(frames.pendingCount()).toBe(0);
  });

  it("逐字开启但无歌词行（歌曲信息行）不申请动画帧", async () => {
    const frames = installFrameHarness();
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    const wrapper = mountLine({ text: "歌曲标题", wordByWord: true, playing: true });
    await nextTick();
    expect(frames.pendingCount()).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();

    timeMock.ms += 1000;
    notifyTimeChanged();
    expect(frames.pendingCount()).toBe(0);
    expect(rafSpy).not.toHaveBeenCalled();

    wrapper.unmount();
  });
});
