import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import type { Track } from "@shared/types/player";

const historyBack = vi.fn();
const historyReplaceState = vi.fn();

import type { MvRestoreRequest } from "./mvPlaybackSession";
import {
  applyMvTransport,
  disposeMvPlaybackSession,
  enterMvPlayback,
  leaveMvPlayback,
  notifyMvVideoEnded,
  notifyMvVideoState,
  noteUserAudioAction,
  registerMvAudioGateway,
  registerMvOpEpoch,
  isActiveMvSession,
} from "./mvPlaybackSession";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";

/** 构造测试曲目 */
const makeTrack = (overrides: Partial<Track> = {}): Track => ({
  id: "qm-001",
  source: "qqmusic",
  title: "测试曲",
  artists: [{ name: "歌手A" }],
  duration: 240_000,
  ...overrides,
});

/** window.api.player 的 MV 相关 mock */
const playerMock = {
  mvEnter: vi.fn(),
  mvLeave: vi.fn(),
  mvUpdateState: vi.fn(),
};

/** 订阅替身：返回取消函数 */
const noopSubscription = () => () => {};

/** settings 店初始化所需的完整 window.api 桩 */
const api = {
  config: { getAll: vi.fn(async () => ({})), set: vi.fn() },
  desktopLyric: { onConfigChange: vi.fn(noopSubscription) },
  dynamicIsland: { onConfigChange: vi.fn(noopSubscription) },
  window: {
    onDesktopLyricVisibilityChange: vi.fn(noopSubscription),
    onDynamicIslandVisibilityChange: vi.fn(noopSubscription),
    onTaskbarLyricVisibilityChange: vi.fn(noopSubscription),
    isDesktopLyricOpen: vi.fn(async () => false),
    isDynamicIslandOpen: vi.fn(async () => false),
    isTaskbarLyricOpen: vi.fn(async () => false),
  },
  player: playerMock,
};

let restoreFn: (request: MvRestoreRequest) => Promise<boolean>;

/** 可控的播放操作代次源 */
let epochValue = 0;
registerMvOpEpoch(() => epochValue);

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  // deferred mvLeave 实现不得跨用例泄漏
  playerMock.mvEnter.mockReset();
  playerMock.mvLeave.mockReset();
  playerMock.mvUpdateState.mockReset();
  historyBack.mockReset();
  vi.spyOn(window.history, "back").mockImplementation(historyBack);
  historyReplaceState.mockReset();
  vi.spyOn(window.history, "replaceState").mockImplementation(historyReplaceState);
  historyReplaceState({ back: "/library" }, "");
  epochValue = 0;
  disposeMvPlaybackSession();
  Object.defineProperty(window, "api", { configurable: true, value: api });
  restoreFn = vi.fn<(request: MvRestoreRequest) => Promise<boolean>>(async () => true);
  registerMvAudioGateway({ restore: restoreFn });
  useStatusStore().$patch({ state: "playing" as const, volume: 0.6 });
});

/** 默认视频控制集合 */
const controls = () => ({ play: vi.fn(), pause: vi.fn() });

/** mvEnter 成功响应（主进程权威快照） */
const enterOk = (
  generation: number,
  shared: boolean,
  track: Track | null,
  overrides: Partial<{ positionMs: number; playing: boolean; volume: number }> = {},
) => ({
  success: true,
  data: {
    generation,
    shared,
    volume: overrides.volume ?? 0.6,
    snapshot: {
      positionMs: overrides.positionMs ?? 66_000,
      playing: overrides.playing ?? true,
      volume: overrides.volume ?? 0.6,
      track,
    },
  },
});

describe("mvPlaybackSession", () => {
  it("共享模式进入：快照曲目并收起全屏播放器", async () => {
    const media = useMediaStore();
    const track = makeTrack();
    media.setTrack(track, null);
    const status = useStatusStore();
    status.isPlayerExpanded = true;
    playerMock.mvEnter.mockResolvedValue(enterOk(100, true, track, { positionMs: 0 }));

    const token = await enterMvPlayback({ vid: "v1", title: "MV", artists: ["歌手A"] }, controls());

    expect(token?.generation).toBe(100);
    expect(token?.ownerId).toBe(1);
    expect(token?.initialVolume).toBe(0.6);
    expect(playerMock.mvEnter).toHaveBeenCalledWith(
      { vid: "v1", title: "MV", artists: ["歌手A"] },
      track,
      token?.ownerId,
    );
    expect(status.isPlayerExpanded).toBe(false);
    expect(isActiveMvSession()).toBe(true);
  });

  it("进入失败返回 null 且不建立会话", async () => {
    playerMock.mvEnter.mockResolvedValue({ success: false });
    const token = await enterMvPlayback({ vid: "v1", title: "MV", artists: [] }, controls());
    expect(token).toBeNull();
    expect(isActiveMvSession()).toBe(false);
  });

  it("恢复以主进程权威快照为准：IPC 在途的 stop 广播不污染进度", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    const status = useStatusStore();
    playerMock.mvEnter.mockImplementation(async () => {
      // 模拟独占模式主进程 stop 后广播 stopped/position 0（此时渲染层读数不可信）
      status.$patch({ state: "stopped" as const });
      status.position = 0;
      return enterOk(5, false, media.track);
    });
    const token = await enterMvPlayback({ vid: "v2", title: "MV", artists: [] }, controls());

    await leaveMvPlayback(token);

    expect(restoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ positionMs: 66_000, autoPlay: true }),
    );
  });

  it("独占离开：先等 mvLeave 确认，再执行 gateway 恢复", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter.mockResolvedValue(enterOk(7, false, media.track));
    const token = await enterMvPlayback({ vid: "v4", title: "MV", artists: [] }, controls());

    const order: string[] = [];
    let releaseLeave!: () => void;
    playerMock.mvLeave.mockImplementation(
      () =>
        new Promise((resolve) => {
          order.push("mvLeave-start");
          releaseLeave = () => {
            order.push("mvLeave-done");
            resolve({ success: true });
          };
        }),
    );
    const leaving = leaveMvPlayback(token);
    await Promise.resolve();
    expect(restoreFn).not.toHaveBeenCalled();
    releaseLeave();
    await leaving;

    expect(order).toEqual(["mvLeave-start", "mvLeave-done"]);
    expect(playerMock.mvLeave).toHaveBeenCalledWith(7, token!.ownerId, true);
    expect(restoreFn).toHaveBeenCalledTimes(1);
  });

  it("快照播放中离开（共享）：mvLeave resume=true 且不走 gateway", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter.mockResolvedValue(enterOk(8, true, media.track));
    const token = await enterMvPlayback({ vid: "v5", title: "MV", artists: [] }, controls());

    await leaveMvPlayback(token);

    expect(playerMock.mvLeave).toHaveBeenCalledWith(8, token!.ownerId, true);
    expect(restoreFn).not.toHaveBeenCalled();
  });

  it("真实用户切曲后快照失效：离开不恢复也不续播", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter.mockResolvedValue(enterOk(9, false, media.track));
    const token = await enterMvPlayback({ vid: "v6", title: "MV", artists: [] }, controls());

    noteUserAudioAction();
    expect(historyBack).toHaveBeenCalled();

    await leaveMvPlayback(token);

    expect(playerMock.mvLeave).toHaveBeenCalledWith(9, token!.ownerId, false);
    expect(restoreFn).not.toHaveBeenCalled();
  });

  it("IPC 在途期间的用户音频操作：放弃进入并解除门控", async () => {
    playerMock.mvEnter.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve(enterOk(6, true, null, { positionMs: 0 })), 5),
        ),
    );
    const pending = enterMvPlayback({ vid: "v3", title: "MV", artists: [] }, controls());
    noteUserAudioAction();
    const token = await pending;

    expect(token).toBeNull();
    expect(historyBack).toHaveBeenCalled();
    expect(playerMock.mvLeave).toHaveBeenCalledWith(6, expect.any(Number), false);
    expect(isActiveMvSession()).toBe(false);
  });

  it("mvLeave 在途期间新会话进入：旧恢复不执行", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter
      .mockResolvedValueOnce(enterOk(10, false, media.track))
      .mockResolvedValue(enterOk(11, true, media.track, { positionMs: 0 }));
    const oldToken = await enterMvPlayback({ vid: "v7", title: "MV1", artists: [] }, controls());

    let releaseLeave!: () => void;
    playerMock.mvLeave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLeave = () => resolve({ success: true });
        }),
    );
    const leaving = leaveMvPlayback(oldToken);
    await new Promise((resolve) => setTimeout(resolve, 1));
    // 旧 mvLeave 在途时新 MV 页面进入
    const newToken = await enterMvPlayback({ vid: "v8", title: "MV2", artists: [] }, controls());
    expect(newToken).not.toBeNull();
    releaseLeave();
    await leaving;

    expect(restoreFn).not.toHaveBeenCalled();
  });

  it("mvLeave 在途期间用户音频操作（代次推进）：放弃恢复", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter.mockResolvedValue(enterOk(20, false, media.track));
    const token = await enterMvPlayback({ vid: "v20", title: "MV", artists: [] }, controls());

    let releaseLeave!: () => void;
    playerMock.mvLeave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLeave = () => resolve({ success: true });
        }),
    );
    const leaving = leaveMvPlayback(token);
    await new Promise((resolve) => setTimeout(resolve, 1));
    // 用户在离开在途期间切曲：播放操作代次推进
    epochValue += 1;
    releaseLeave();
    await leaving;

    expect(restoreFn).not.toHaveBeenCalled();
  });

  it("会话不存在时离开仅兜底解除门控", async () => {
    await leaveMvPlayback({ generation: 42, ownerId: 42, initialVolume: 0.5 });
    expect(playerMock.mvLeave).toHaveBeenCalledWith(42, 42, false);
    expect(restoreFn).not.toHaveBeenCalled();
  });

  it("null 令牌直接返回", async () => {
    await leaveMvPlayback(null);
    expect(playerMock.mvLeave).not.toHaveBeenCalled();
  });

  it("外部 owner 的令牌不触碰仍活跃的会话", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter.mockResolvedValue(enterOk(12, true, media.track, { positionMs: 0 }));
    await enterMvPlayback({ vid: "v9", title: "MV", artists: [] }, controls());

    // 同代次但 ownerId 不同：迟到的旧页面清理
    await leaveMvPlayback({ generation: 12, ownerId: 999, initialVolume: 0.5 });

    expect(playerMock.mvLeave).not.toHaveBeenCalled();
    expect(isActiveMvSession()).toBe(true);
  });

  it("同代次并发 owner（A 先返回、B 后返回）：B 接管沿用首次快照，A 桥清理被拒，B leave 恢复原进度音量", async () => {
    const media = useMediaStore();
    const track = makeTrack();
    media.setTrack(track, null);
    let resolveA!: (value: ReturnType<typeof enterOk>) => void;
    let resolveB!: (value: ReturnType<typeof enterOk>) => void;
    playerMock.mvEnter
      .mockImplementationOnce(() => new Promise((r) => (resolveA = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveB = r)));

    // A 先发起，IPC 未返回即"卸载"（桥在令牌就绪后补偿 leave）；B 随后发起，主进程幂等放行同代次
    const enteringA = enterMvPlayback({ vid: "va", title: "MV1", artists: [] }, controls());
    const enteringB = enterMvPlayback({ vid: "vb", title: "MV2", artists: [] }, controls());

    resolveA(enterOk(1, false, track));
    const tokenA = await enteringA;
    resolveB(enterOk(1, false, track));
    const tokenB = await enteringB;

    // ownerSeq 跨用例累计：断言相对顺序（A 先发起，B 晚一个序号）
    expect(tokenB!.ownerId - tokenA!.ownerId).toBe(1);
    expect(tokenB?.initialVolume).toBe(0.6);

    // A 的卸载桥补偿清理：B 已完成接管，owner 检查直接拦截，不触碰门控
    await leaveMvPlayback(tokenA);
    expect(playerMock.mvLeave).not.toHaveBeenCalled();
    expect(restoreFn).not.toHaveBeenCalled();
    expect(isActiveMvSession()).toBe(true);

    // B 正常离开：按首次权威快照（66s/播放中/音量 0.6）恢复
    await leaveMvPlayback(tokenB);
    expect(playerMock.mvLeave).toHaveBeenCalledTimes(1);
    expect(playerMock.mvLeave).toHaveBeenCalledWith(1, tokenB!.ownerId, true);
    expect(restoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ positionMs: 66_000, autoPlay: true }),
    );
  });

  it("同代次并发 owner 反序（B 先返回、A 后返回）：A 得惰性令牌不触碰，B leave 恢复原进度", async () => {
    const media = useMediaStore();
    const track = makeTrack();
    media.setTrack(track, null);
    let resolveA!: (value: ReturnType<typeof enterOk>) => void;
    let resolveB!: (value: ReturnType<typeof enterOk>) => void;
    playerMock.mvEnter
      .mockImplementationOnce(() => new Promise((r) => (resolveA = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveB = r)));

    const enteringA = enterMvPlayback({ vid: "va", title: "MV1", artists: [] }, controls());
    const enteringB = enterMvPlayback({ vid: "vb", title: "MV2", artists: [] }, controls());

    // B 的 IPC 先返回并接管
    resolveB(enterOk(1, false, track));
    const tokenB = await enteringB;

    // A 的 IPC 后返回：晚到的旧请求只拿惰性令牌
    resolveA(enterOk(1, false, track));
    const tokenA = await enteringA;
    expect(tokenB!.ownerId - tokenA!.ownerId).toBe(1);

    await leaveMvPlayback(tokenA);
    expect(playerMock.mvLeave).not.toHaveBeenCalled();
    expect(restoreFn).not.toHaveBeenCalled();

    await leaveMvPlayback(tokenB);
    expect(playerMock.mvLeave).toHaveBeenCalledWith(1, tokenB!.ownerId, true);
    expect(restoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ positionMs: 66_000, autoPlay: true }),
    );
  });

  it("A 已持有会话而 B 请求在途时 A 桥离开：不恢复音频，B 完成后仍按原快照收尾", async () => {
    const media = useMediaStore();
    const track = makeTrack();
    media.setTrack(track, null);
    let resolveA!: (value: ReturnType<typeof enterOk>) => void;
    let resolveB!: (value: ReturnType<typeof enterOk>) => void;
    playerMock.mvEnter
      .mockImplementationOnce(() => new Promise((r) => (resolveA = r)))
      .mockImplementationOnce(() => new Promise((r) => (resolveB = r)));

    // A 完成并成为当前 owner
    const enteringA = enterMvPlayback({ vid: "va", title: "MV1", artists: [] }, controls());
    resolveA(enterOk(1, false, track));
    const tokenA = await enteringA;
    expect(tokenA).not.toBeNull();

    // B 请求已发起（ownerSeq 推进）但 IPC 在途
    const enteringB = enterMvPlayback({ vid: "vb", title: "MV2", artists: [] }, controls());

    // A 的桥此刻离开：只解除门控（resume=false），不恢复音频
    await leaveMvPlayback(tokenA);
    expect(playerMock.mvLeave).toHaveBeenCalledWith(1, tokenA!.ownerId, false);
    expect(restoreFn).not.toHaveBeenCalled();
    // B 仍在进入，旧音频恢复必须继续被阻止
    expect(isActiveMvSession()).toBe(true);

    // B 完成：主进程幂等放行同代次，权威快照仍是首次原曲状态
    resolveB(enterOk(1, false, track));
    const tokenB = await enteringB;
    expect(tokenB).not.toBeNull();
    expect(tokenB!.ownerId - tokenA!.ownerId).toBe(1);
    expect(isActiveMvSession()).toBe(true);

    // B 收尾：按原曲快照恢复
    await leaveMvPlayback(tokenB);
    expect(playerMock.mvLeave).toHaveBeenLastCalledWith(1, tokenB!.ownerId, true);
    expect(restoreFn).toHaveBeenCalledWith(
      expect.objectContaining({ positionMs: 66_000, autoPlay: true }),
    );
  });

  it("路由内切 vid 幂等：沿用原代次并换绑新 controls", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter
      .mockResolvedValueOnce(enterOk(13, true, media.track, { positionMs: 0 }))
      .mockResolvedValue(enterOk(13, true, media.track, { positionMs: 0 }));
    const oldControls = controls();
    const token = await enterMvPlayback({ vid: "v10", title: "MV1", artists: [] }, oldControls);
    const newControls = controls();
    const again = await enterMvPlayback({ vid: "v11", title: "MV2", artists: [] }, newControls);

    // 同代次重入换绑为最新请求的 owner
    expect(again!.ownerId - token!.ownerId).toBe(1);
    expect(again?.generation).toBe(token?.generation);
    // 反向控制走新 controls：旧集合不被调用
    applyMvTransport(true);
    expect(newControls.play).toHaveBeenCalledTimes(1);
    expect(oldControls.play).not.toHaveBeenCalled();
  });

  it("无会话时视频状态上报为 noop", () => {
    notifyMvVideoState({ playing: true, positionMs: 1_000, durationMs: 30_000 });
    notifyMvVideoEnded();
    expect(playerMock.mvUpdateState).not.toHaveBeenCalled();
  });

  it("有会话时视频状态经 mvUpdateState 同步，播完转暂停", async () => {
    const media = useMediaStore();
    media.setTrack(makeTrack(), null);
    playerMock.mvEnter.mockResolvedValue(enterOk(14, true, media.track, { positionMs: 0 }));
    await enterMvPlayback({ vid: "v12", title: "MV", artists: [] }, controls());

    notifyMvVideoState({ playing: true, positionMs: 1_500, durationMs: 30_000 });
    notifyMvVideoEnded();

    expect(playerMock.mvUpdateState).toHaveBeenNthCalledWith(1, true, 1_500, 30_000);
    expect(playerMock.mvUpdateState).toHaveBeenNthCalledWith(2, false, 0, 0);
  });
  it("旧页面enter先返回并立刻清理时，不解除新页面已接管的主进程owner", async () => {
    const track = makeTrack();
    useMediaStore().setTrack(track, null);
    let resolveA!: (value: ReturnType<typeof enterOk>) => void;
    let resolveB!: (value: ReturnType<typeof enterOk>) => void;
    let mainOwner = 0;
    let gate = false;
    playerMock.mvEnter.mockImplementation((_mv, _track, owner: number) => {
      mainOwner = owner;
      gate = true;
      return new Promise((resolve) => {
        if (!resolveA) resolveA = resolve;
        else resolveB = resolve;
      });
    });
    playerMock.mvLeave.mockImplementation(async (_generation, owner: number) => {
      if (owner === mainOwner) gate = false;
      return { success: true };
    });
    const a = enterMvPlayback({ vid: "old", title: "old", artists: [] }, controls());
    const b = enterMvPlayback({ vid: "new", title: "new", artists: [] }, controls());
    resolveA(enterOk(44, false, track));
    const aToken = await a;
    await leaveMvPlayback(aToken);
    expect(gate).toBe(true);
    expect(restoreFn).not.toHaveBeenCalled();
    resolveB(enterOk(44, false, track));
    const bToken = await b;
    expect(bToken?.initialVolume).toBe(0.6);
    await leaveMvPlayback(bToken);
    expect(gate).toBe(false);
    expect(restoreFn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ positionMs: 66_000, autoPlay: true }),
    );
  });

  it("旧leave等待期间启动但尚未完成的新enter也能阻止旧音频恢复", async () => {
    const track = makeTrack();
    useMediaStore().setTrack(track, null);
    playerMock.mvEnter.mockResolvedValueOnce(enterOk(50, false, track));
    const old = await enterMvPlayback({ vid: "old", title: "old", artists: [] }, controls());
    let finishLeave!: () => void;
    playerMock.mvLeave.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLeave = () => resolve({ success: true });
        }),
    );
    const leaving = leaveMvPlayback(old);
    let finishEnter!: (value: ReturnType<typeof enterOk>) => void;
    playerMock.mvEnter.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishEnter = resolve;
        }),
    );
    const entering = enterMvPlayback({ vid: "new", title: "new", artists: [] }, controls());
    finishLeave();
    await leaving;
    expect(restoreFn).not.toHaveBeenCalled();
    finishEnter(enterOk(51, true, track));
    const token = await entering;
    expect(token?.generation).toBe(51);
  });
});
