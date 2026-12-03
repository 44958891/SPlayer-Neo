import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";

const mocks = vi.hoisted(() => ({
  enterFn: vi.fn(),
  leaveFn: vi.fn(),
  notifyStateFn: vi.fn(),
  notifyEndedFn: vi.fn(),
  updateMetadataFn: vi.fn(),
}));

vi.mock("@/services/mvPlaybackSession", () => ({
  enterMvPlayback: mocks.enterFn,
  leaveMvPlayback: mocks.leaveFn,
  notifyMvVideoState: mocks.notifyStateFn,
  notifyMvVideoEnded: mocks.notifyEndedFn,
  updateMvMetadata: mocks.updateMetadataFn,
}));

import { useMvPlaybackSession } from "./useMvPlaybackSession";

/** 构造 MV 身份 */
const mv = { vid: "v1", title: "MV v1", artists: [{ name: "歌手甲" }] };
const controls = { play: () => {}, pause: () => {} };

const tokenOf = (generation: number) => ({ generation });

beforeEach(() => {
  mocks.enterFn.mockReset();
  mocks.leaveFn.mockReset().mockResolvedValue(undefined);
  mocks.notifyStateFn.mockReset();
  mocks.notifyEndedFn.mockReset();
  mocks.updateMetadataFn.mockReset().mockResolvedValue(undefined);
});

describe("useMvPlaybackSession", () => {
  it("enter 转发元数据（artists 映射为名字数组）并返回令牌；leave 携带令牌", async () => {
    mocks.enterFn.mockResolvedValue(tokenOf(1));
    const session = useMvPlaybackSession();
    const token = await session.enter(mv, controls);
    expect(token).toEqual({ generation: 1 });
    expect(mocks.enterFn).toHaveBeenCalledWith(
      { vid: "v1", title: "MV v1", artists: ["歌手甲"] },
      controls,
    );
    await session.leave();
    expect(mocks.leaveFn).toHaveBeenCalledWith({ generation: 1 });
  });

  it("deferred A 未决时 B 以相同代次先完成：A 晚到不得 leave 杀掉 B 会话", async () => {
    let releaseA!: (value: { generation: number } | null) => void;
    mocks.enterFn
      .mockReturnValueOnce(
        new Promise<{ generation: number } | null>((resolve) => {
          releaseA = resolve;
        }),
      )
      .mockResolvedValueOnce(tokenOf(7));
    const session = useMvPlaybackSession();
    const pendingA = session.enter(mv, controls);
    await flushPromises();
    const tokenB = await session.enter(mv, controls);
    expect(tokenB).toEqual({ generation: 7 });
    releaseA(tokenOf(7));
    const tokenA = await pendingA;
    await flushPromises();
    // A 被取代且非被放弃：不得调用 leave（同代次会误杀 B）
    expect(tokenA).toBeNull();
    expect(mocks.leaveFn).not.toHaveBeenCalled();
    // 当前令牌仍是 B 的
    await session.leave();
    expect(mocks.leaveFn).toHaveBeenCalledTimes(1);
    expect(mocks.leaveFn).toHaveBeenCalledWith({ generation: 7 });
  });

  it("A/B 不同代次乱序：被取代的 A 也不在此处 leave，由服务新 enter 接管", async () => {
    let releaseA!: (value: { generation: number } | null) => void;
    mocks.enterFn
      .mockReturnValueOnce(
        new Promise<{ generation: number } | null>((resolve) => {
          releaseA = resolve;
        }),
      )
      .mockResolvedValueOnce(tokenOf(2));
    const session = useMvPlaybackSession();
    void session.enter(mv, controls);
    await session.enter(mv, controls);
    releaseA(tokenOf(1));
    await flushPromises();
    expect(mocks.leaveFn).not.toHaveBeenCalled();
  });

  it("leave 发生在 enter 在途时：晚完成的令牌立即释放防 gate 遗留", async () => {
    let releaseA!: (value: { generation: number }) => void;
    mocks.enterFn.mockReturnValueOnce(
      new Promise<{ generation: number }>((resolve) => {
        releaseA = resolve;
      }),
    );
    const session = useMvPlaybackSession();
    const pendingA = session.enter(mv, controls);
    await flushPromises();
    await session.leave();
    releaseA(tokenOf(9));
    const tokenA = await pendingA;
    await flushPromises();
    expect(tokenA).toBeNull();
    expect(mocks.leaveFn).toHaveBeenCalledWith({ generation: 9 });
  });

  it("被互斥拒绝（enter 返回 null）时返回 null 且不持有令牌", async () => {
    mocks.enterFn.mockResolvedValue(null);
    const session = useMvPlaybackSession();
    const token = await session.enter(mv, controls);
    expect(token).toBeNull();
    await session.leave();
    expect(mocks.leaveFn).not.toHaveBeenCalled();
  });

  it("notifyState/notifyEnded/syncMetadata 转发服务层", async () => {
    const session = useMvPlaybackSession();
    session.notifyState({ playing: true, positionMs: 1000, durationMs: 60000 });
    expect(mocks.notifyStateFn).toHaveBeenCalledWith({
      playing: true,
      positionMs: 1000,
      durationMs: 60000,
    });
    session.notifyEnded();
    expect(mocks.notifyEndedFn).toHaveBeenCalledTimes(1);
    await session.syncMetadata(mv);
    expect(mocks.updateMetadataFn).toHaveBeenCalledWith({
      vid: "v1",
      title: "MV v1",
      artists: ["歌手甲"],
    });
  });
});
