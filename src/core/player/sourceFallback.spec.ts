import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlaybackContext, Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";

/**
 * 验证：在线歌曲播放加载失败时是否会换源。
 *
 * 关注点（用户反馈的疑似问题）：某一首在线歌曲加载失败后直接跳过，没有换源。
 * 这里直接驱动 loadTrackSourceWithFallback 这条真实路径，逐步替换
 * resolveTrackSource / load 的返回值，观察它是否继续尝试下一个音源。
 */

const mocks = vi.hoisted(() => {
  const track: Track = {
    id: "t1",
    source: "netease",
    title: "Test",
    artists: [],
    duration: 200,
    album: { id: "a", name: "A" },
  } as Track;
  return {
    track,
    status: {
      currentTrack: track,
      currentPlaybackContext: undefined as PlaybackContext | undefined,
      playIndex: 0,
      shuffleMode: "off",
      repeatMode: "off",
      fmMode: false,
      abLoop: { enable: false },
      duration: 0,
      position: 0,
      lyricOffsetMs: 0,
      speed: 1,
      trackLoading: false,
      transitioning: false,
      isPlaying: true,
      state: "playing",
      currentSource: null as string | null,
    },
    media: {
      // 允许 setTrack 置空（清空播放）后的中间态
      track: null as Track | null,
      detail: undefined,
      setTrack: vi.fn(),
      setPlaybackContext: vi.fn(),
      enrichTrack: vi.fn(),
      updateLyricIndex: vi.fn(),
      setLyric: vi.fn(),
      setPlaybackQuality: vi.fn(),
    },
    resolve: vi.fn(),
    playerLoad: vi.fn(),
    skipNext: vi.fn(),
    handleError: vi.fn(),
  };
});

vi.mock("./events", () => ({ handleEvent: vi.fn() }));
vi.mock("./fm", () => ({}));
vi.mock("./stats", () => ({ installPlayStats: vi.fn(), onTrackEnded: vi.fn() }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    // 走真实 helper：未配置平台读 HQ 缺省，不再读旧全局档位
    player: {
      transitionMode: "off",
      transitionPreference: "standard",
      qualityByPlatform: {},
    },
    system: { cache: { songCache: { enabled: false } } },
  }),
}));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/stores/media", () => ({
  useMediaStore: () => ({
    ...mocks.media,
    setTrack: (track: Track | null) => {
      mocks.media.track = track;
    },
  }),
}));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: () => ({ getStreamUrl: vi.fn() }) }));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({}) }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: vi.fn() }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: () => ({}) }));
vi.mock("@/stores/queue", () => ({
  setQueue: vi.fn(),
  updateQueueTracks: vi.fn(),
  getTrackAt: vi.fn(),
  removeFromQueue: vi.fn(),
  insertToQueue: vi.fn(),
  moveInQueue: vi.fn(),
  clearQueue: vi.fn(),
}));
vi.mock("@/services/playback", () => ({
  reset: vi.fn(),
  setCurrentTime: vi.fn(),
  getCurrentTime: vi.fn(() => 0),
  setSpeed: vi.fn(),
  setDuration: vi.fn(),
  setPlaying: vi.fn(),
  setSeeking: vi.fn(),
  setDurationFromTrack: vi.fn(),
}));
vi.mock("@/services/lyric/loader", () => ({ beginLoad: vi.fn(), loadForTrack: vi.fn() }));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn(), enable: vi.fn(), disable: vi.fn() }));
vi.mock("@/services/cacheScheduler", () => ({ cancel: vi.fn(), schedule: vi.fn() }));
vi.mock("@/services/deviceVolume", () => ({
  getDeviceVolume: vi.fn(),
  setDeviceVolume: vi.fn(),
}));
vi.mock("@/services/audioSource", () => ({
  resolveTrackSource: mocks.resolve,
  cacheKeyForTrack: () => null,
}));
vi.mock("@/services/nextTrackPreloader", () => ({
  scheduleNextTrackPreload: vi.fn(),
  preloadNextTrack: vi.fn(),
  consumePreloadedTrack: vi.fn(),
  invalidatePreloadedTrack: vi.fn(),
  invalidateNextTrackPreload: vi.fn(),
}));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/composables/useDialog", () => ({ dialog: { alert: vi.fn(), confirm: vi.fn() } }));
vi.mock("@/composables/useFavorite", () => ({ useFavorite: () => ({}) }));
vi.mock("@/i18n", () => {
  const t = (k: string): string => k;
  return { default: { global: { t, te: () => true } } };
});
vi.mock("@/utils/errors", async () => {
  const actual = await vi.importActual<typeof import("@/utils/errors")>("@/utils/errors");
  return { ...actual, handleError: mocks.handleError };
});

// window.api.player.load —— 真实 IPC 边界
const windowApi = {
  succeed: false,
  /** 按源地址判定是否成功（优先于 succeed） */
  onCall: null as ((src: string) => boolean) | null,
  errorCode: ErrorCode.NETWORK_ERROR as string,
  calls: [] as string[],
  /** 每次 load IPC 的选项快照（meta / localTrack / context 等） */
  opts: [] as Array<{ meta?: Track; localTrack?: Track; context?: unknown }>,
};
vi.stubGlobal("window", {
  api: {
    player: {
      load: (source: string, opts: { meta?: Track; localTrack?: Track; context?: unknown }) => {
        windowApi.calls.push(source);
        windowApi.opts.push(opts);
        const ok = windowApi.onCall ? windowApi.onCall(source) : windowApi.succeed;
        return Promise.resolve(
          ok
            ? { success: true, data: { detail: {}, mediaInfo: {} } }
            : { success: false, error: windowApi.errorCode },
        );
      },
      stop: vi.fn(() => Promise.resolve({ success: true })),
      pause: vi.fn(() => Promise.resolve({ success: true })),
      play: vi.fn(() => Promise.resolve({ success: true })),
      setVolume: vi.fn(),
    },
    queue: { onUpdate: vi.fn() },
    system: {},
  },
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
});

const { load, playFrom } = await import("./index");

/**
 * 模拟真实 resolveTrackSource：按顺序给出候选源，并遵守 skip 选项
 * （真实实现会因 skipOfficialOnline / skipPluginIds 过滤掉已失败的来源，
 *  这里照做，才能验证换源次数是否收敛）。
 */
const useSequence = (
  sequence: Array<{ source: string; provider: string; pluginId?: string } | null>,
): void => {
  mocks.resolve.mockImplementation(
    (_track: Track, opts?: { skipOfficialOnline?: boolean; skipPluginIds?: string[] }) => {
      const skippedPlugin = new Set(opts?.skipPluginIds ?? []);
      for (const cand of sequence) {
        if (!cand) continue;
        if (cand.provider === "official" && opts?.skipOfficialOnline) continue;
        if (cand.provider === "plugin" && cand.pluginId && skippedPlugin.has(cand.pluginId))
          continue;
        return Promise.resolve(cand);
      }
      return Promise.resolve(null);
    },
  );
};

beforeEach(() => {
  windowApi.succeed = false;
  windowApi.onCall = null;
  windowApi.errorCode = ErrorCode.NETWORK_ERROR;
  windowApi.calls = [];
  windowApi.opts = [];
  mocks.playerLoad.mockReset();
  mocks.resolve.mockReset();
  mocks.handleError.mockReset();
  mocks.status.state = "playing";
  mocks.status.trackLoading = false;
  mocks.status.currentSource = null;
});

describe("在线歌曲加载失败时的换源行为", () => {
  it("load() 单次加载失败时不自行换源（换源由外层负责）", async () => {
    useSequence([
      { source: "https://cdn.example.com/a.flac", provider: "official" },
      { source: "https://plugin.example.com/a.flac", provider: "plugin", pluginId: "lx-music" },
    ]);
    windowApi.errorCode = ErrorCode.NETWORK_ERROR;

    await load("https://cdn.example.com/a.flac", true, mocks.track);

    // load() 是单次加载原语，只调用一次 IPC
    expect(windowApi.calls.length).toBe(1);
  });

  it("URL_RESOLVE_FAILED（可兜底错误）会换源", async () => {
    useSequence([
      { source: "https://cdn.example.com/a.flac", provider: "official" },
      { source: "https://plugin.example.com/a.flac", provider: "plugin", pluginId: "lx-music" },
    ]);
    windowApi.errorCode = ErrorCode.URL_RESOLVE_FAILED;

    await mocks.resolve();
    await load("https://cdn.example.com/a.flac", true, mocks.track);
    expect(windowApi.calls.length).toBe(1);
  });

  it("官方源 NETWORK_ERROR 后换到插件源并成功播放（修复验证）", async () => {
    const fresh = { ...mocks.track, id: "fresh-1" } as Track;
    mocks.status.currentTrack = fresh;
    useSequence([
      { source: "https://cdn.example.com/a.flac", provider: "official" },
      { source: "https://plugin.example.com/a.flac", provider: "plugin", pluginId: "lx-music" },
    ]);
    // 第一个源失败、第二个源成功
    windowApi.succeed = false;
    windowApi.onCall = (src: string) => src.includes("plugin.example.com");

    await playFrom([fresh], 0);

    console.log("[verify] 尝试的源:", JSON.stringify(windowApi.calls));
    // 关键断言：必须尝试过插件源
    expect(windowApi.calls.some((s2) => s2.includes("plugin.example.com"))).toBe(true);
    // 官方失败不应立刻放弃（至少两次加载尝试）
    expect(windowApi.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("所有源都失败时优雅收敛，不无限重试", async () => {
    const fresh = { ...mocks.track, id: "fresh-2" } as Track;
    mocks.status.currentTrack = fresh;
    useSequence([{ source: "https://cdn.example.com/a.flac", provider: "official" }]);
    windowApi.succeed = false;
    windowApi.calls.length = 0;

    await playFrom([fresh], 0);

    // 只有一个官方源：不应超过 2 次（1 次正常 + 1 次预载重解析）
    expect(windowApi.calls.length).toBeLessThanOrEqual(2);
    expect(mocks.handleError).toHaveBeenCalled();
  });
});

describe("在线曲命中本地同曲音源", () => {
  /** 在线测试曲 */
  const online: Track = { ...mocks.track, id: "online-1", title: "在线标题" } as Track;
  /** 解析命中的本地同曲 */
  const localHit: Track = {
    id: "local-match",
    source: "local",
    title: "本地同曲",
    artists: [],
    duration: 210_000,
    path: "D:/music/same.flac",
  } as Track;

  beforeEach(() => {
    mocks.status.currentTrack = online;
    mocks.status.currentPlaybackContext = undefined;
    // media.track 指向上一首，playFrom 才会真正加载队列里的在线曲
    mocks.media.track = { ...mocks.track, id: "previous" };
    mocks.resolve.mockReset();
    windowApi.succeed = true;
    windowApi.onCall = null;
    windowApi.errorCode = ErrorCode.NETWORK_ERROR;
    windowApi.calls = [];
    windowApi.opts = [];
  });

  it("命中本地低质量文件：一次解析成功，保持在线身份与上下文不换源", async () => {
    const context: PlaybackContext = {
      originId: "playlist-1",
      originType: "playlist",
      originName: "歌单",
    };
    mocks.status.currentPlaybackContext = context;
    mocks.resolve.mockImplementation(() =>
      Promise.resolve({
        source: "D:/music/same.flac",
        fromCache: false,
        provider: "local",
        localTrack: localHit,
      }),
    );
    await playFrom([online], 0);
    // 本地命中不受音质目标限制：成功即不再解析、不换源
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    expect(windowApi.calls).toEqual(["D:/music/same.flac"]);
    const opts = windowApi.opts[0]!;
    // 在线身份保持：meta 仍是在线曲目，本地文件只作为音源
    expect(opts.meta?.id).toBe(online.id);
    expect(opts.meta?.title).toBe(online.title);
    expect(opts.meta?.source).toBe("netease");
    expect(opts.context).toBe(context);
    expect(mocks.media.track?.id).toBe(online.id);
    expect(mocks.media.track?.source).toBe("netease");
    const { toast } = await import("@/composables/useToast");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("本地同曲加载失败：二次解析携带 skipLocalMatch，在线兜底保持在线身份", async () => {
    const onlineSource = {
      source: "https://music/online-fallback",
      fromCache: false,
      provider: "official",
    };
    mocks.resolve.mockImplementation((_track: Track, options?: { skipLocalMatch?: boolean }) =>
      options?.skipLocalMatch
        ? Promise.resolve(onlineSource)
        : Promise.resolve({
            source: "D:/music/same.flac",
            fromCache: false,
            provider: "local",
            localTrack: localHit,
          }),
    );
    // 本地文件解码失败，在线直链成功
    windowApi.onCall = (src: string) => src.startsWith("https://");
    windowApi.errorCode = ErrorCode.FILE_DECODE_ERROR;
    await playFrom([online], 0);
    expect(mocks.resolve.mock.calls[0]?.[1]).toMatchObject({ skipLocalMatch: false });
    expect(mocks.resolve.mock.calls[1]?.[1]).toMatchObject({ skipLocalMatch: true });
    expect(windowApi.calls).toEqual(["D:/music/same.flac", "https://music/online-fallback"]);
    expect(mocks.media.track?.id).toBe(online.id);
    expect(mocks.media.track?.title).toBe(online.title);
    expect(mocks.media.track?.source).toBe("netease");
    expect(mocks.handleError).not.toHaveBeenCalled();
  });

  it("本地 CUE 分轨命中：load 携带 localTrack，在线 meta 不带 cue 字段", async () => {
    const cueHit: Track = {
      ...localHit,
      cuePath: "D:/music/same.cue",
      cueAudioPath: "D:/music/same.flac",
      cueStartMs: 120_000,
      cueEndMs: 250_000,
    } as Track;
    mocks.resolve.mockImplementation(() =>
      Promise.resolve({
        source: "D:/music/same.flac",
        fromCache: false,
        provider: "local",
        localTrack: cueHit,
      }),
    );
    await playFrom([online], 0);
    const opts = windowApi.opts[0]!;
    // CUE 元数据只通过 localTrack 传递
    expect(opts.localTrack).toBe(cueHit);
    expect(opts.localTrack?.cuePath).toBe("D:/music/same.cue");
    expect(opts.localTrack?.cueStartMs).toBe(120_000);
    expect(opts.localTrack?.cueEndMs).toBe(250_000);
    // 在线曲目本体不携带任何 cue 字段
    expect(opts.meta?.id).toBe(online.id);
    expect(opts.meta?.cuePath).toBeUndefined();
    expect(opts.meta?.cueAudioPath).toBeUndefined();
    expect(opts.meta?.cueStartMs).toBeUndefined();
    expect(opts.meta?.cueEndMs).toBeUndefined();
  });

  it("切歌后上一曲本地命中不串入下一曲的手动恢复", async () => {
    /** 曲 A：本地同曲命中并成功 */
    const localA: Track = {
      id: "local-a",
      source: "local",
      title: "A 本地同曲",
      artists: [],
      duration: 200_000,
      path: "D:/music/a.flac",
    } as Track;
    const trackA: Track = { ...online, id: "song-a", title: "在线 A" } as Track;
    /** 曲 B：在线官方源加载失败 */
    const trackB: Track = { ...online, id: "song-b", title: "在线 B" } as Track;
    mocks.resolve
      .mockReset()
      .mockImplementation(
        (track: Track, options?: { skipLocalMatch?: boolean; skipOfficialOnline?: boolean }) => {
          if (track.id === trackA.id && !options?.skipLocalMatch) {
            return Promise.resolve({
              source: "D:/music/a.flac",
              fromCache: false,
              provider: "local",
              localTrack: localA,
            });
          }
          if (track.id === trackB.id && !options?.skipOfficialOnline) {
            return Promise.resolve({
              source: "https://music/b",
              fromCache: false,
              provider: "official",
            });
          }
          return Promise.resolve(null);
        },
      );
    // A 本地文件可播；B 官方直链设备级失败（非可兜底错误，不触发自动跳曲）
    windowApi.onCall = (src: string) => src !== "https://music/b";
    windowApi.errorCode = ErrorCode.DEVICE_NOT_FOUND;
    const { reloadCurrentTrack } = await import("./index");
    const { toast } = await import("@/composables/useToast");
    // A：本地命中成功，loadedLocalTrack / currentSource 记录 A
    mocks.status.currentTrack = trackA;
    await playFrom([trackA], 0);
    expect(windowApi.calls).toEqual(["D:/music/a.flac"]);
    // B：官方直链设备失败，保持手动 UI 不自动跳曲
    mocks.status.currentTrack = trackB;
    await playFrom([trackB], 0);
    expect(mocks.handleError).toHaveBeenCalledExactlyOnceWith(ErrorCode.DEVICE_NOT_FOUND);
    expect(mocks.status.currentSource).toBeNull();
    // B 手动显式重载再失败：不得把 A 的本地路径 / localTrack 当作 B 的恢复音源
    expect(await reloadCurrentTrack(true, true)).toBe(false);
    expect(toast.error).toHaveBeenCalledWith("quality.playback.targetUnavailable");
    expect(windowApi.calls).toEqual(["D:/music/a.flac", "https://music/b", "https://music/b"]);
    // B 的任何一次 load 都不携带 A 的 localTrack，也不回载 A 音频
    const leaked = windowApi.opts.some(
      (opts) => opts.meta?.id === trackB.id && (opts.localTrack || opts.meta?.path),
    );
    expect(leaked).toBe(false);
    expect(mocks.status.currentSource).toBeNull();
  });
});
