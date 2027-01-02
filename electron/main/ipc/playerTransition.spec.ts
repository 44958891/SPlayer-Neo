import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  reset: [] as Array<() => void>,
  transition: vi.fn(),
  load: vi.fn(),
  stop: vi.fn(),
  seek: vi.fn(),
  play: vi.fn(),
  metadata: vi.fn(),
  prepareTransition: vi.fn(),
  cancel: vi.fn(),
  streamingPrepare: vi.fn(),
  streamingStart: vi.fn(),
  streamingStop: vi.fn(),
  downloadedFileInfo: vi.fn(),
  sendToMain: vi.fn(),
  status: vi.fn((): { state: string; position?: number; duration?: number } => ({
    state: "playing",
  })),
  created: [] as Array<(inst: unknown) => void>,
  instance: null as unknown,
  eventHandler: null as
    ((event: { type: string; reason?: string; position?: number }) => void) | null,
  taskbarProgress: vi.fn(),
  mediaEvent: (_event: { type: string; positionMs?: number }) => {},
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, callback: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(name, callback),
    on: vi.fn(),
  },
  powerMonitor: { on: vi.fn() },
  app: { on: vi.fn() },
}));
vi.mock("@main/services/engine", () => {
  const player = {
    transitionToPrepared: mocks.transition,
    load: mocks.load,
    stop: mocks.stop,
    seek: mocks.seek,
    play: mocks.play,
    getDuration: () => 10,
    getPosition: () => 5,
    getSpeed: () => 1,
    getVolume: () => 1,
    getCoverRaw: () => null,
    getStatus: mocks.status,
    onEvent: (callback: (event: { type: string; reason?: string; position?: number }) => void) => {
      mocks.eventHandler = callback;
    },
  };
  return {
    getPlayer: () => player,
    onPlayerCreated: (callback: (inst: unknown) => void) => {
      mocks.created.push(callback);
      callback(player);
    },
    onPlayerReset: (callback: () => void) => mocks.reset.push(callback),
    resetPlayer: () => mocks.reset.forEach((callback) => callback()),
  };
});
vi.mock("@main/services/playerPreload", () => ({
  prepareNextTrack: vi.fn(),
  cancelPreparedTrack: mocks.cancel,
  takeTransitionReady: vi.fn(),
  setCurrentTransitionRange: vi.fn(),
  getTransitionEndMs: (end: number) => end,
}));
vi.mock("@main/utils/logger", () => ({
  playerLog: { info: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/services/media", () => ({
  setMetadata: mocks.metadata,
  setPlayState: vi.fn(),
  setTimeline: vi.fn(),
  onEvent: (callback: typeof mocks.mediaEvent) => {
    mocks.mediaEvent = callback;
  },
}));
vi.mock("@main/services/nowPlaying", () => ({ prepareTransition: mocks.prepareTransition }));
vi.mock("@main/services/device", () => ({
  cancelPendingReinit: vi.fn(),
  startDeviceMonitoring: vi.fn(),
  stopDeviceMonitoring: vi.fn(),
}));
vi.mock("@main/utils/broadcast", () => ({ sendToMain: mocks.sendToMain }));
vi.mock("@main/server/broadcast", () => ({ wsBroadcast: vi.fn() }));
vi.mock("@main/utils/encoding", () => ({}));
vi.mock("@main/utils/protocol", () => ({ toCacheUrl: () => undefined }));
vi.mock("@main/utils/config", () => ({ appName: "SPlayer", getSongCacheDir: () => "cache" }));
vi.mock("@main/utils/fetchBytes", () => ({}));
vi.mock("@main/utils/powerBlocker", () => ({}));
vi.mock("@main/services/lastfm", () => ({ onTrackLoaded: vi.fn(), onState: vi.fn() }));
vi.mock("@main/services/neteaseScrobble", () => ({ onTrackLoaded: vi.fn(), onState: vi.fn() }));
vi.mock("@main/services/streaming/playback", () => ({
  prepareStreamingPlayback: mocks.streamingPrepare,
  startStreamingPlayback: mocks.streamingStart,
  stopStreamingPlayback: mocks.streamingStop,
  onStreamingSeek: vi.fn(),
}));
vi.mock("@main/services/streaming/adapters/resolve", () => ({
  invalidateStreamingSession: vi.fn(),
}));
vi.mock("@main/services/songCache", () => ({}));
vi.mock("@main/services/downloadManager", () => ({
  lookupDownloadedFileInfoByPath: mocks.downloadedFileInfo,
}));
vi.mock("@main/services/thumbar", () => ({ getThumbar: () => null }));
vi.mock("@main/services/tray", () => ({ setTraySongName: vi.fn(), setTrayPlayState: vi.fn() }));
vi.mock("@main/services/thumbnail", () => ({ setTaskbarThumbnailCover: vi.fn() }));
vi.mock("@main/window", () => ({
  getMainWindow: () => null,
  setTaskbarProgress: mocks.taskbarProgress,
}));
vi.mock("@main/store", () => ({ store: { get: () => false } }));

const meta = { title: "Next", duration: 10, artist: "", album: "" };
const options = { meta: { id: "next", title: "Next", source: "local", artists: [] } };

/**
 * 调用注册后的 IPC 处理器，验证原生响应提交顺序
 * @param name - IPC 通道
 * @param args - 通道参数
 * @returns 处理器返回值
 */
const invoke = (name: string, ...args: unknown[]) => mocks.handlers.get(name)!(null, ...args);

describe("交接响应的主进程竞态保护", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.handlers.clear();
    mocks.reset.length = 0;
    mocks.seek.mockResolvedValue(undefined);
    mocks.play.mockResolvedValue(undefined);
    mocks.load.mockResolvedValue(meta);
    mocks.streamingPrepare.mockReset().mockResolvedValue(undefined);
    mocks.downloadedFileInfo.mockReset().mockResolvedValue(null);
    mocks.streamingStop.mockResolvedValue(undefined);
    mocks.status.mockReturnValue({ state: "playing" });
    mocks.created.length = 0;
    mocks.eventHandler = null;
    const { registerPlayerIpc } = await import("./player");
    registerPlayerIpc();
  });

  it.each(["player:load", "player:transitionPrepared"])(
    "%s来源只回传白名单且不受请求档位证据影响",
    async (channel) => {
      mocks.transition.mockResolvedValue(meta);
      const loadOptions = {
        meta: { ...options.meta, source: "netease" },
        playbackSource: {
          provider: "cache",
          originProvider: "plugin",
          pluginId: "actual",
          url: "secret",
          path: "secret",
          pluginManifest: { name: "Current", version: "2.0", keys: "secret" },
        },
        qualityProvenance: { provider: "plugin", pluginId: "actual", evidence: "request" },
      };
      const result = await (channel === "player:load"
        ? invoke(channel, "C:/cache/song.bin", loadOptions)
        : invoke(channel, "slot", "C:/cache/song.bin", 1000, "standard", loadOptions));
      expect(result).toMatchObject({
        success: true,
        data: {
          detail: {
            playbackSource: {
              provider: "cache",
              originProvider: "plugin",
              pluginId: "actual",
              pluginManifest: { name: "Current", version: "2.0" },
            },
          },
        },
      });
      expect(JSON.stringify(result)).not.toContain("secret");
    },
  );

  it("本地文件没有下载记录时丢弃目录或传入的插件历史", async () => {
    const result = await invoke("player:load", "C:/local/song.flac", {
      ...options,
      playbackSource: { provider: "plugin", pluginId: "stale" },
    });
    expect(result).toMatchObject({
      success: true,
      data: { detail: { playbackSource: { provider: "local" } } },
    });
    expect(JSON.stringify(result)).not.toContain("stale");
  });

  it("本次取链的来源随解码结果返回，不能继承目录中的旧来源", async () => {
    const stale = {
      provider: "official",
      platform: "netease",
      nativeTier: "jymaster",
      level: "jymaster",
      evidence: "response",
    };
    const current = {
      provider: "plugin",
      pluginId: "p",
      platform: "qqmusic",
      nativeTier: "臻品母带2.0",
      level: "jymaster",
      evidence: "plugin",
    };
    const result = await invoke("player:load", "https://cdn/song.flac", {
      meta: { ...options.meta, source: "netease", qualityProvenance: stale },
      qualityProvenance: current,
    });
    expect(result).toMatchObject({
      success: true,
      data: { detail: { qualityProvenance: current }, mediaInfo: { qualityProvenance: current } },
    });
    const next = await invoke("player:load", "https://cdn/unknown.flac", {
      meta: { ...options.meta, source: "netease", qualityProvenance: stale },
    });
    expect(next).toMatchObject({
      success: true,
      data: { detail: { qualityProvenance: undefined } },
    });
  });

  it("音质验证使用解码器原始参数，输出位深不参与判定", async () => {
    mocks.load.mockResolvedValueOnce({
      ...meta,
      originalSampleRate: 48000,
      channels: 2,
      bitsPerSample: 16,
      bitRate: 900000,
      codec: "flac",
    });
    const result = await invoke("player:load", "https://cdn/low.flac", {
      meta: { ...options.meta, source: "migu" },
      qualitySelection: "migu:migu-premium",
      qualityProvenance: {
        provider: "plugin",
        platform: "migu",
        nativeTier: "flac",
        level: "lossless",
        evidence: "plugin",
        platformEvidence: "source",
        requestedSelection: "migu:migu-premium",
        requestedTier: "hires",
      },
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        detail: {
          quality: { sampleRate: 48000, bitsPerSample: 16, codec: "flac" },
          playbackQuality: {
            selection: "migu:hires",
            state: "below",
            actualLevel: "lossless",
          },
        },
      },
    });
  });

  it("QQ 的已确认 Hi-Res 原始 192kHz 参数和目标一并返回，不生成品牌母带目标", async () => {
    mocks.load.mockResolvedValueOnce({
      ...meta,
      originalSampleRate: 192000,
      channels: 2,
      bitsPerSample: 24,
      bitRate: 6000000,
      codec: "flac",
    });
    const result = await invoke("player:load", "https://cdn/hires.flac", {
      meta: { ...options.meta, source: "qqmusic" },
      qualitySelection: "qqmusic:AI00",
      qualityProvenance: {
        provider: "official",
        platform: "qqmusic",
        nativeTier: "AI00",
        level: "hi-res",
        evidence: "filename",
      },
    });
    expect(result).toMatchObject({
      success: true,
      data: {
        detail: {
          quality: { sampleRate: 192000 },
          playbackQuality: { selection: "qqmusic:AI00", state: "met" },
        },
      },
    });
  });

  it("本地文件只继承当前路径验证成功的下载来源，CUE 分轨和失配文件清除旧标识", async () => {
    const provenance = {
      provider: "plugin",
      pluginId: "p",
      platform: "kuwo",
      nativeTier: "至臻母带",
      evidence: "plugin",
    };
    mocks.downloadedFileInfo.mockResolvedValueOnce({
      path: "next.wav",
      qualityProvenance: provenance,
    });
    expect(await invoke("player:load", "next.wav", options)).toMatchObject({
      success: true,
      data: { detail: { qualityProvenance: provenance } },
    });
    expect(
      await invoke("player:load", "replaced.wav", {
        meta: { ...options.meta, qualityProvenance: provenance },
      }),
    ).toMatchObject({ success: true, data: { detail: { qualityProvenance: undefined } } });
    mocks.downloadedFileInfo.mockClear();
    expect(
      await invoke("player:load", "album.flac", {
        meta: { ...options.meta, cuePath: "album.cue", qualityProvenance: provenance },
      }),
    ).toMatchObject({ success: true, data: { detail: { qualityProvenance: undefined } } });
    expect(mocks.downloadedFileInfo).not.toHaveBeenCalled();
  });

  it.each(["停止", "跳转", "重置", "加载新曲", "系统停止", "系统跳转"])(
    "%s 后不提交迟到的交接元数据",
    async (action) => {
      let finish!: (value: unknown) => void;
      mocks.transition.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const pending = invoke(
        "player:transitionPrepared",
        "slot",
        "next.wav",
        5000,
        "standard",
        options,
      );
      if (action === "系统停止") mocks.mediaEvent({ type: "Stop" });
      if (action === "系统跳转") mocks.mediaEvent({ type: "Seek", positionMs: 1000 });
      if (action === "停止") await invoke("player:stop");
      if (action === "跳转") await invoke("player:seek", 1000);
      if (action === "重置") mocks.reset.forEach((callback) => callback());
      if (action === "加载新曲") await invoke("player:load", "chosen.wav", {});
      mocks.metadata.mockClear();
      finish(meta);
      expect(await pending).toEqual({ success: false });
      expect(mocks.metadata).not.toHaveBeenCalled();
      expect(mocks.prepareTransition).not.toHaveBeenCalled();
    },
  );

  it("停止后忽略旧交接错误，避免渲染端误触发下一曲", async () => {
    let reject!: (error: Error) => void;
    mocks.transition.mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    const pending = invoke(
      "player:transitionPrepared",
      "slot",
      "next.wav",
      5000,
      "standard",
      options,
    );
    await invoke("player:stop");
    reject(new Error("旧交接超时"));
    expect(await pending).toEqual({ success: false });
  });

  it("仍有效的交接正常更新媒体元数据", async () => {
    mocks.transition.mockResolvedValueOnce(meta);
    expect(
      await invoke("player:transitionPrepared", "slot", "next.wav", 5000, "standard", options),
    ).toMatchObject({ success: true, data: { playback: { state: "playing" } } });
    expect(mocks.metadata).toHaveBeenCalledOnce();
    expect(mocks.prepareTransition).toHaveBeenCalledOnce();
  });

  it("流媒体加载由主进程解析地址，解码成功后才绑定播放会话", async () => {
    mocks.streamingPrepare.mockResolvedValueOnce({
      url: "https://server/audio",
      sessionId: "new-play",
    });
    const track = {
      id: "server:song",
      originalId: "song",
      serverId: "server",
      source: "streaming",
      title: "歌曲",
      artists: [],
      duration: 10000,
    };
    expect(await invoke("player:load", "streaming://server/song", { meta: track })).toMatchObject({
      success: true,
    });
    expect(mocks.load).toHaveBeenCalledWith("https://server/audio", true, undefined);
    expect(mocks.streamingStart).toHaveBeenCalledWith(
      track,
      { url: "https://server/audio", sessionId: "new-play" },
      10000,
      true,
    );
  });

  it("停止时作废尚未完成的流媒体地址解析，不能产生迟到播放会话", async () => {
    let finish!: (value: unknown) => void;
    mocks.streamingPrepare.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const track = {
      id: "server:song",
      originalId: "song",
      serverId: "server",
      source: "streaming",
      title: "歌曲",
      artists: [],
      duration: 10000,
    };
    const pending = invoke("player:load", "streaming://server/song", { meta: track });
    await invoke("player:stop");
    finish({ url: "https://server/audio", sessionId: "old-play" });
    expect(await pending).toMatchObject({ success: false });
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.streamingStart).not.toHaveBeenCalled();
  });

  it("加载失败响应携带原生 HTTP 状态码", async () => {
    mocks.load.mockRejectedValueOnce(new Error("[HttpStatus:403] Forbidden"));
    const result = await invoke("player:load", "https://cdn/song.flac", {
      meta: { ...options.meta, source: "netease" },
    });
    expect(result).toMatchObject({ success: false, httpStatus: 403 });
  });

  it("错误文本不含状态码时不伪造 httpStatus 字段", async () => {
    mocks.load.mockRejectedValueOnce(new Error("decode failed"));
    const result = await invoke("player:load", "C:/local/broken.flac", {});
    expect(result).toMatchObject({ success: false });
    expect(result).not.toHaveProperty("httpStatus");
  });

  it("sourceError 事件携带解析出的 HTTP 状态码", () => {
    expect(mocks.eventHandler).toBeTypeOf("function");
    mocks.sendToMain.mockClear();
    mocks.eventHandler!({
      type: "sourceError",
      reason: "[HttpStatus:503] upstream unavailable",
      position: 1.5,
    });
    const event = mocks.sendToMain.mock.calls
      .map(([channel, payload]) => (channel === "player:event" ? payload : null))
      .find((payload) => payload != null && (payload as { type?: string }).type === "sourceError");
    expect(event).toMatchObject({
      type: "sourceError",
      data: { error: "[HttpStatus:503] upstream unavailable", httpStatus: 503 },
    });
  });

  it("SMTC 停止后清除 CUE 分轨映射，状态快照回归整轨时间", async () => {
    mocks.status.mockReturnValue({ state: "playing", position: 65, duration: 180 });
    const cueOptions = {
      meta: { id: "cue-track", title: "Cue", source: "local", artists: [] },
      localTrack: {
        id: "cue-track",
        title: "Cue",
        source: "local",
        artists: [],
        cueAudioPath: "C:/music/album.flac",
        cueStartMs: 60000,
        cueEndMs: 180000,
      },
    };
    const loadResult = await invoke("player:load", "C:/music/album.flac", cueOptions);
    expect(loadResult).toMatchObject({ success: true });
    expect(await invoke("player:getStatus")).toMatchObject({
      success: true,
      data: { position: 5000, duration: 120000 },
    });
    mocks.mediaEvent({ type: "Stop" });
    expect(await invoke("player:getStatus")).toMatchObject({
      success: true,
      data: { position: 65000, duration: 180000 },
    });
  });
});
