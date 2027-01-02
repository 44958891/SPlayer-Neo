// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createMediaTimeline } from "./mediaTimeline";

describe("系统媒体时间轴降频", () => {
  it("五赫兹常规位置降至每秒一次，暂停补发最新位置", () => {
    let clock = 0;
    const send = vi.fn();
    const timeline = createMediaTimeline(send, () => clock);
    for (let i = 0; i < 10; i++) {
      clock = i * 200;
      timeline.update({ currentMs: clock, totalMs: 10000 }, false);
    }
    expect(send).toHaveBeenCalledTimes(2);
    timeline.flush();
    expect(send).toHaveBeenLastCalledWith({ currentMs: 1800, totalMs: 10000 });
  });
  it("主动跳转立即同步，换曲不补发旧时间轴", () => {
    const send = vi.fn();
    const timeline = createMediaTimeline(send, () => 0);
    timeline.update({ currentMs: 0, totalMs: 10000 }, false);
    timeline.update({ currentMs: 8000, totalMs: 10000 }, true);
    expect(send).toHaveBeenCalledTimes(2);
    timeline.reset();
    timeline.flush();
    expect(send).toHaveBeenCalledTimes(2);
    timeline.update({ currentMs: 0, totalMs: 20000 }, false);
    expect(send).toHaveBeenLastCalledWith({ currentMs: 0, totalMs: 20000 });
  });
});
