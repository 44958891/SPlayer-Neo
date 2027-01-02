import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track, TrackDetail } from "@shared/types/player";

const routerReplace = vi.fn();
vi.mock("@/router", () => ({
  default: {
    replace: (...args: unknown[]) => routerReplace(...args),
    options: { history: { state: { back: "/" } } },
  },
}));

const mocks = vi.hoisted(() => {
  const media = {
    track: null as Track | null,
    detail: undefined as TrackDetail | undefined,
    playbackContext: undefined,
    setTrack: vi.fn(),
    setPlaybackContext: vi.fn(),
    enrichTrack: vi.fn(),
    updateLyricIndex: vi.fn(),
    setLyric: vi.fn(),
    setPlaybackQuality: vi.fn(),
  };
  return {
    media,
    status: {
      currentTrack: null as Track | null,
      currentPlaybackContext: undefined,
      playIndex: 0,
      shuffleMode: "off",
      repeatMode: "list",
      fmMode: false,
      abLoop: { enable: false },
      duration: 240_000,
      position: 66_000,
      lyricOffsetMs: 0,
      speed: 1,
      trackLoading: false,
      transitioning: false,
      isPlaying: true,
      state: "playing",
      currentSource: "https://music/current",
      volume: 0.5,
      isPlayerExpanded: false,
    },
    resolve: vi.fn(),
    load: vi.fn(),
    seek: vi.fn(),
    play: vi.fn(),
    stop: vi.fn(),
    mvEnter: vi.fn(),
    mvLeave: vi.fn(),
    getCurrentTime: vi.fn(() => 0),
    setCurrentTime: vi.fn(),
    record: vi.fn(),
  };
});

vi.mock("./events", () => ({ handleEvent: vi.fn() }));
vi.mock("./fm", () => ({}));
vi.mock("./stats", () => ({ installPlayStats: vi.fn(), onTrackEnded: vi.fn() }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    system: { player: { autoPlay: false, rememberLastTrack: false } },
    player: {
      transitionMode: "off",
      transitionPreference: "standard",
      // 各平台独立播放音质偏好；未配置平台由真实 helper 读 HQ 缺省
      qualityByPlatform: {},
    },
  }),
}));
vi.mock("@/stores/status", () => ({
  useStatusStore: () => mocks.status,
  flushPersistedPosition: vi.fn(),
}));
vi.mock("@/stores/media", () => ({
  useMediaStore: () => ({
    ...mocks.media,
    setTrack: (track: Track | null) => {
      mocks.media.track = track;
    },
  }),
}));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: vi.fn() }));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: vi.fn() }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: mocks.record }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: () => ({ applyTrackUpdates: vi.fn() }) }));
vi.mock("@/stores/queue", () => ({
  queue: { value: [] as Track[] },
  queueLength: { value: 0 },
  setQueue: vi.fn(),
  updateQueueTracks: vi.fn(),
}));
vi.mock("@/services/playback", () => ({
  reset: vi.fn(),
  setCurrentTime: mocks.setCurrentTime,
  getCurrentTime: mocks.getCurrentTime,
  setSpeed: vi.fn(),
  setDuration: vi.fn(),
  setPlaying: vi.fn(),
  setSeeking: vi.fn(),
}));
vi.mock("@/services/lyric/loader", () => ({ beginLoad: vi.fn(), loadForTrack: vi.fn() }));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn(), checkLoop: vi.fn() }));
vi.mock("@/services/cacheScheduler", () => ({ cancel: vi.fn(), schedule: vi.fn() }));
vi.mock("@/services/deviceVolume", () => ({ getDeviceVolume: vi.fn(), setDeviceVolume: vi.fn() }));
vi.mock("@/services/audioSource", () => ({ resolveTrackSource: mocks.resolve }));
vi.mock("@/services/nextTrackPreloader", () => ({
  invalidateNextTrackPreload: vi.fn(),
  consumePreloadedTrack: vi.fn(() => null),
  beginPreparedTransition: vi.fn(() => null),
  finishPreparedTransition: vi.fn(),
  disposeNextTrackPreload: vi.fn(),
  installNextTrackPreloadWatchers: vi.fn(),
  scheduleNextTrackPreload: vi.fn(),
}));
vi.mock("@/composables/useFavorite", () => ({ useFavorite: vi.fn() }));
vi.mock("@/composables/useToast", () => ({
  toast: { info: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@shared/utils/playbackQuality", () => ({ assessPlaybackQuality: vi.fn() }));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/utils/errors", () => ({
  handleError: vi.fn(),
  isSkippableError: () => false,
}));
vi.mock("@/utils/preset/skipKeywords", () => ({ shouldSkipKeywordTrack: () => false }));
vi.mock("@/i18n", () => ({
  default: { global: { t: (value: string) => value, te: () => true } },
}));

/** 在线测试曲目 */
const onlineTrack: Track = {
  id: "qm-1",
  source: "netease",
  title: "在线曲",
  artists: [{ name: "歌手" }],
  duration: 240_000,
};

describe("MV 独占恢复（core/player gateway）", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    Object.assign(window, {
      api: {
        player: {
          load: mocks.load,
          seek: mocks.seek,
          play: mocks.play,
          stop: mocks.stop,
          pause: vi.fn(),
          mvEnter: mocks.mvEnter,
          mvLeave: mocks.mvLeave,
        },
      },
    });
    await import("./index");
    mocks.media.track = onlineTrack;
    mocks.status.currentTrack = onlineTrack;
    mocks.status.isPlaying = true;
    mocks.status.state = "playing";
    mocks.status.position = 66_000;
    mocks.load.mockResolvedValue({
      success: true,
      data: { detail: {}, mediaInfo: { duration: 240_000 } },
    });
    mocks.seek.mockResolvedValue({ success: true });
    mocks.play.mockResolvedValue({ success: true });
    mocks.stop.mockResolvedValue({ success: true });
    mocks.resolve.mockResolvedValue({
      source: "https://music/restore",
      fromCache: false,
      provider: "official",
      playbackSource: { provider: "official" as const },
    });
  });

  it("在线曲独占恢复：显式按快照进度 seek 并续播", async () => {
    const { enterMvPlayback, leaveMvPlayback } = await import("@/services/mvPlaybackSession");
    mocks.mvEnter.mockResolvedValue({
      success: true,
      data: {
        generation: 1,
        shared: false,
        volume: 0.5,
        snapshot: { positionMs: 66_000, playing: true, volume: 0.5, track: onlineTrack },
      },
    });
    // 快照先于独占 stop：此刻插值时间仍是 66s
    mocks.getCurrentTime.mockReturnValue(66_000);
    const token = await enterMvPlayback(
      { vid: "v1", title: "MV", artists: ["歌手"] },
      { play: vi.fn(), pause: vi.fn() },
    );
    // 独占 stop 后引擎/插值时间归零
    mocks.status.position = 0;
    mocks.status.isPlaying = false;
    mocks.status.state = "stopped";
    mocks.getCurrentTime.mockReturnValue(0);

    await leaveMvPlayback(token!);

    // 必须显式回到快照进度 66s，而不是归零后的 0
    expect(mocks.seek).toHaveBeenCalledWith(66_000);
    expect(mocks.load).toHaveBeenCalledWith("https://music/restore", expect.any(Object));
    expect(mocks.play).toHaveBeenCalled();
  });

  it("恢复在途期间新 MV 会话进入：中止恢复且不触碰音频", async () => {
    const { enterMvPlayback, leaveMvPlayback } = await import("@/services/mvPlaybackSession");
    mocks.mvEnter
      .mockResolvedValueOnce({
        success: true,
        data: {
          generation: 2,
          shared: false,
          volume: 0.5,
          snapshot: { positionMs: 66_000, playing: true, volume: 0.5, track: onlineTrack },
        },
      })
      .mockResolvedValue({
        success: true,
        data: {
          generation: 3,
          shared: true,
          volume: 0.5,
          snapshot: { positionMs: 66_000, playing: true, volume: 0.5, track: onlineTrack },
        },
      });
    const token = await enterMvPlayback(
      { vid: "v2", title: "MV1", artists: [] },
      { play: vi.fn(), pause: vi.fn() },
    );
    // 恢复的 load IPC 延迟期间新 MV 页面进入
    let releaseLoad!: () => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLoad = () =>
            resolve({ success: true, data: { detail: {}, mediaInfo: { duration: 240_000 } } });
        }),
    );
    const leaving = leaveMvPlayback(token!);
    await new Promise((resolve) => setTimeout(resolve, 1));
    const { isActiveMvSession } = await import("@/services/mvPlaybackSession");
    await enterMvPlayback(
      { vid: "v3", title: "MV2", artists: [] },
      { play: vi.fn(), pause: vi.fn() },
    );
    expect(isActiveMvSession()).toBe(true);
    releaseLoad();
    await leaving;

    // 中止后不得 seek/续播，新会话门控不被旧恢复解除
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.play).not.toHaveBeenCalled();
    // A 的 mvLeave 先于 B 发起（此时 ownerSeq 仍指向 A），resume 按快照播放状态；
    // 恢复被跳过由"mvLeave 在途新会话进入"判定完成
    expect(mocks.mvLeave).toHaveBeenLastCalledWith(2, 1, true);
  });

  it("本地曲独占恢复：按 path 重载并 seek 回快照进度", async () => {
    const { enterMvPlayback, leaveMvPlayback } = await import("@/services/mvPlaybackSession");
    const localTrack: Track = {
      id: "local-1",
      source: "local",
      title: "本地曲",
      artists: [],
      duration: 200_000,
      path: "D:/music/local.flac",
    };
    mocks.media.track = localTrack;
    mocks.status.currentTrack = localTrack;
    mocks.mvEnter.mockResolvedValue({
      success: true,
      data: {
        generation: 4,
        shared: false,
        volume: 0.5,
        snapshot: { positionMs: 30_000, playing: false, volume: 0.5, track: localTrack },
      },
    });
    mocks.getCurrentTime.mockReturnValue(30_000);
    // 快照时处于暂停态：恢复后不续播
    mocks.status.isPlaying = false;
    mocks.status.state = "paused";
    const token = await enterMvPlayback(
      { vid: "v4", title: "MV", artists: [] },
      { play: vi.fn(), pause: vi.fn() },
    );
    mocks.status.state = "stopped";
    mocks.getCurrentTime.mockReturnValue(0);

    await leaveMvPlayback(token!);

    expect(mocks.load).toHaveBeenLastCalledWith("D:/music/local.flac", expect.anything());
    expect(mocks.seek).toHaveBeenCalledWith(30_000);
    // 快照时未播放：不续播
    expect(mocks.play).not.toHaveBeenCalled();
  });
});
