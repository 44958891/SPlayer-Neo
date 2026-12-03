import { beforeEach, describe, expect, it, vi } from "vitest";

const playerInstance = {
  getStatus: vi.fn(() => ({ state: "playing", position: 3.5, duration: 240 })),
  getVolume: vi.fn(() => 0.6),
  getDuration: vi.fn(() => 240),
  pause: vi.fn(),
  play: vi.fn(async () => {}),
  stop: vi.fn(),
  setVolume: vi.fn(),
};

vi.mock("@main/services/engine", () => ({ getPlayer: () => playerInstance }));
vi.mock("@main/services/media", () => ({
  setMetadata: vi.fn(),
  setPlayState: vi.fn(),
  setTimeline: vi.fn(),
}));
vi.mock("@main/services/tray", () => ({ setTrayPlayState: vi.fn(), setTraySongName: vi.fn() }));
vi.mock("@main/services/thumbar", () => ({ getThumbar: () => ({ updateThumbar: vi.fn() }) }));
vi.mock("@main/window", () => ({
  getMainWindow: () => ({ getTitle: () => "旧标题", setTitle: vi.fn() }),
}));
vi.mock("@main/utils/broadcast", () => ({ sendToMain: vi.fn() }));
vi.mock("@main/store", () => ({
  store: { get: vi.fn(() => outputMode) },
}));
vi.mock("@main/utils/logger", () => ({
  playerLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/utils/metadata", () => ({
  artistNames: (artists: Array<{ name: string }>) => artists.map((a) => a.name),
}));
vi.mock("@main/utils/time", () => ({ toMs: (seconds: number) => seconds * 1000 }));

import { disposeMvSession, enter, isActive, leave, updateState } from "./mvSession";

let outputMode = "shared";

/** 与 ipc/player 注入行为一致的音频释放回调 */
const release = (shared: boolean): void => {
  if (shared) {
    playerInstance.pause();
    playerInstance.setVolume(0);
  } else {
    playerInstance.stop();
  }
};

/** 构造进入载荷 */
const payload = (ownerId: number) => ({
  ownerId,
  mv: { vid: "vid-1", title: "MV", artists: ["歌手A"] },
  track: {
    id: "qm-1",
    source: "qqmusic" as const,
    title: "测试曲",
    artists: [{ name: "歌手A" }],
    duration: 240_000,
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  disposeMvSession();
  outputMode = "shared";
  playerInstance.getStatus.mockReturnValue({
    state: "playing",
    position: 3.5,
    duration: 240,
  });
  playerInstance.getVolume.mockReturnValue(0.6);
});

describe("mvSession 主进程互斥门控", () => {
  it("共享模式进入：静音保流并返回权威快照", () => {
    const result = enter(payload(1), (shared) => {
      expect(shared).toBe(true);
      playerInstance.pause();
      playerInstance.setVolume(0);
    });

    expect(result.generation).toBeGreaterThan(0);
    expect(result.shared).toBe(true);
    expect(result.volume).toBe(0.6);
    expect(result.snapshot).toEqual({
      positionMs: 3500,
      playing: true,
      volume: 0.6,
      track: payload(1).track,
    });
    expect(playerInstance.pause).toHaveBeenCalledTimes(1);
    expect(playerInstance.setVolume).toHaveBeenCalledWith(0);
    expect(playerInstance.stop).not.toHaveBeenCalled();
  });

  it("独占模式进入：stop 释放流", () => {
    outputMode = "exclusive";
    const result = enter(payload(1), (shared) => {
      expect(shared).toBe(false);
      playerInstance.stop();
    });
    expect(result.shared).toBe(false);
    expect(playerInstance.stop).toHaveBeenCalledTimes(1);
  });

  it("同代次幂等放行：active owner 更新为最新请求，不重复释放音频", () => {
    enter(payload(1), release);
    const first = enter(payload(1), release);
    const again = enter(payload(2), release);

    expect(again.generation).toBe(first.generation);
    expect(playerInstance.pause).toHaveBeenCalledTimes(1);

    // 旧 owner(1) 的迟到 leave 被拒绝，新 owner(2) 的 leave 生效
    expect(leave({ generation: first.generation, ownerId: 1, resume: true })).toBe(false);
    expect(playerInstance.setVolume).not.toHaveBeenCalledWith(0.6);

    expect(leave({ generation: first.generation, ownerId: 2, resume: false })).toBe(true);
  });

  it("leave 属主不匹配：门控保持、音量不恢复、SMTC 不回写", () => {
    const first = enter(payload(1), release);
    playerInstance.setVolume.mockClear();

    // 同代次不同属主
    expect(leave({ generation: first.generation, ownerId: 2, resume: true })).toBe(false);
    expect(playerInstance.setVolume).not.toHaveBeenCalled();
    expect(playerInstance.play).not.toHaveBeenCalled();
    // 门控仍在：updateState 依旧生效
    updateState({ playing: true, positionMs: 100, durationMs: 240_000 });
    expect(isActive()).toBe(true);
  });

  it("共享模式匹配属主离开：恢复音量并按快照续播", () => {
    const first = enter(payload(1), release);

    expect(leave({ generation: first.generation, ownerId: 1, resume: true })).toBe(true);
    expect(playerInstance.setVolume).toHaveBeenCalledWith(0.6);
    expect(playerInstance.play).toHaveBeenCalledTimes(1);
    expect(isActive()).toBe(false);
  });

  it("独占模式匹配属主离开：不在主进程续播（重载由渲染层完成）", () => {
    outputMode = "exclusive";
    const first = enter(payload(1), release);
    playerInstance.stop.mockClear();

    expect(leave({ generation: first.generation, ownerId: 1, resume: true })).toBe(true);
    expect(playerInstance.play).not.toHaveBeenCalled();
  });

  it("快照未播放时共享离开不续播", () => {
    playerInstance.getStatus.mockReturnValue({
      state: "paused",
      position: 3.5,
      duration: 240,
    });
    const first = enter(payload(1), release);

    expect(leave({ generation: first.generation, ownerId: 1, resume: true })).toBe(true);
    expect(playerInstance.play).not.toHaveBeenCalled();
    expect(playerInstance.setVolume).toHaveBeenCalledWith(0.6);
  });

  it("代次单调递增不因快速重开而碰撞", () => {
    const first = enter(payload(1), release);
    expect(leave({ generation: first.generation, ownerId: 1, resume: false })).toBe(true);
    const second = enter(payload(2), release);
    expect(second.generation).toBeGreaterThan(first.generation);
    leave({ generation: second.generation, ownerId: 2, resume: false });
  });
});
