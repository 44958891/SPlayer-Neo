import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => ({
  status: {
    currentTrack: null as Track | null,
    currentPlaybackContext: undefined,
    playIndex: 0,
    shuffleMode: "off",
    repeatMode: "list",
    fmMode: false,
    heartMode: false,
    abLoop: { enable: false },
    duration: 240_000,
    position: 0,
    lyricOffsetMs: 0,
    speed: 1,
    trackLoading: false,
    transitioning: false,
    isPlaying: true,
    state: "playing",
    currentSource: null as string | null,
  },
  fmStart: vi.fn(),
  fmNext: vi.fn(),
  resolve: vi.fn(),
  load: vi.fn(),
  seek: vi.fn(),
  play: vi.fn(),
  stop: vi.fn(),
  handleError: vi.fn(),
  record: vi.fn(),
}));

vi.mock("./events", () => ({ handleEvent: vi.fn() }));
vi.mock("./fm", () => ({ start: mocks.fmStart, next: mocks.fmNext, dislikeCurrent: vi.fn() }));
vi.mock("./stats", () => ({ installPlayStats: vi.fn(), onTrackEnded: vi.fn() }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    system: { player: { autoPlay: true, rememberLastTrack: true } },
    player: {
      transitionMode: "off",
      transitionPreference: "standard",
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
    track: null,
    detail: undefined,
    setTrack: vi.fn(),
    setPlaybackContext: vi.fn(),
    enrichTrack: vi.fn(),
    updateLyricIndex: vi.fn(),
    setLyric: vi.fn(),
    setPlaybackQuality: vi.fn(),
  }),
}));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: vi.fn() }));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: vi.fn() }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: mocks.record }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: () => ({ applyTrackUpdates: vi.fn() }) }));
vi.mock("@/stores/queue", () => ({
  // 私人 FM 不写队列：队列长度恒为 0，失败兜底不能拿它当停播阈值
  queue: { value: [] as Track[] },
  queueLength: { value: 0 },
  setQueue: vi.fn(),
  updateQueueTracks: vi.fn(),
}));
vi.mock("@/services/playback", () => ({
  reset: vi.fn(),
  setCurrentTime: vi.fn(),
  getCurrentTime: vi.fn(() => 0),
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
  handleError: mocks.handleError,
  isSkippableError: () => true,
}));
vi.mock("@/utils/preset/skipKeywords", () => ({ shouldSkipKeywordTrack: () => false }));
vi.mock("@/i18n", () => ({
  default: { global: { t: (value: string) => value, te: () => true } },
}));

const fmTrack = (id: string): Track => ({
  id,
  source: "netease",
  title: `FM ${id}`,
  artists: [],
  duration: 200_000,
});

describe("失败兜底与播完重播", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    Object.assign(window, {
      api: {
        player: {
          load: mocks.load,
          seek: mocks.seek,
          play: mocks.play,
          stop: mocks.stop,
          pause: vi.fn(),
          syncPlayMode: vi.fn(),
          getStreamInfo: vi.fn(),
        },
      },
    });
    mocks.status.fmMode = false;
    mocks.status.state = "playing";
    mocks.status.position = 0;
    mocks.status.currentTrack = null;
    mocks.resolve.mockResolvedValue({
      source: "https://music/stream",
      fromCache: false,
      provider: "official",
      playbackSource: { provider: "official" as const },
    });
    // 音源加载一律失败，驱动单曲级失败兜底
    mocks.load.mockResolvedValue({ success: false, error: "NETWORK_ERROR" });
    mocks.seek.mockResolvedValue({ success: true });
    mocks.play.mockResolvedValue({ success: true });
    mocks.stop.mockResolvedValue({ success: true });
    await import("./index");
  });

  it("私人 FM 队列为空时单次失败不停播，继续取下一首", async () => {
    const { playPersonalFm } = await import("./index");
    mocks.status.fmMode = true;
    mocks.fmStart.mockResolvedValue(fmTrack("fm-1"));
    mocks.fmNext.mockResolvedValue(fmTrack("fm-2"));
    await playPersonalFm();
    expect(mocks.handleError).not.toHaveBeenCalledWith(ErrorCode.MAX_CONSECUTIVE_FAILURES);
    await vi.advanceTimersByTimeAsync(1000);
    // 节流后继续 FM 下一首：旧逻辑首败即 onQueueEnded，永远不会推进
    expect(mocks.fmNext).toHaveBeenCalled();
  });

  it("私人 FM 连续失败达到硬上限才停播并提示", async () => {
    const { playPersonalFm } = await import("./index");
    mocks.status.fmMode = true;
    mocks.fmStart.mockResolvedValue(fmTrack("fm-1"));
    mocks.fmNext.mockResolvedValue(fmTrack("fm-2"));
    await playPersonalFm();
    expect(mocks.handleError).not.toHaveBeenCalledWith(ErrorCode.MAX_CONSECUTIVE_FAILURES);
    // 连续推进到第 5 次失败（首次 + 4 次跳曲失败）
    for (let round = 0; round < 6; round++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(mocks.stop).toHaveBeenCalled();
    expect(mocks.handleError).toHaveBeenCalledWith(ErrorCode.MAX_CONSECUTIVE_FAILURES);
    // 停播后不再继续取 FM 下一首
    const nextCallsAfterStop = mocks.fmNext.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.fmNext.mock.calls.length).toBe(nextCallsAfterStop);
  });

  it("队列播完后从曲尾重播回到开头，不立即再次结束", async () => {
    const { play } = await import("./index");
    const ended = fmTrack("ended-1");
    mocks.status.currentTrack = ended;
    mocks.status.state = "stopped";
    mocks.status.duration = 240_000;
    mocks.status.position = 240_000;
    mocks.load.mockResolvedValue({
      success: true,
      data: { detail: {}, mediaInfo: { duration: 240_000 } },
    });
    await play();
    // 记忆位置已到曲尾：重播不 seek 回曲尾，从头加载播放
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.load).toHaveBeenCalled();
  });

  it("曲中恢复播放仍按记忆位置续播", async () => {
    const { play } = await import("./index");
    const mid = fmTrack("mid-1");
    mocks.status.currentTrack = mid;
    mocks.status.state = "stopped";
    mocks.status.duration = 240_000;
    mocks.status.position = 66_000;
    mocks.load.mockResolvedValue({
      success: true,
      data: { detail: {}, mediaInfo: { duration: 240_000 } },
    });
    await play();
    expect(mocks.seek).toHaveBeenCalledWith(66_000);
  });
});
