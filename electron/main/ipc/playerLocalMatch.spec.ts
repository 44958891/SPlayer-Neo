import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcResponse, LoadResult } from "@shared/types/player";

/** 播放器加载类通道的响应形态，data 在成功分支必存在 */
type LoadResultResponse = IpcResponse<LoadResult> & { data: LoadResult };

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  transition: vi.fn(),
  load: vi.fn(),
  play: vi.fn(),
  stop: vi.fn(),
  seek: vi.fn(),
  metadata: vi.fn(),
  scrobbleLoaded: vi.fn(),
  fetchBytes: vi.fn(),
  downloadedFileInfo: vi.fn(),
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
    play: mocks.play,
    stop: mocks.stop,
    seek: mocks.seek,
    getDuration: () => 10,
    getPosition: () => 5,
    getSpeed: () => 1,
    getVolume: () => 1,
    getCoverRaw: () => null,
    getStatus: () => ({ state: "playing" }),
  };
  return {
    getPlayer: () => player,
    onPlayerCreated: vi.fn(),
    onPlayerReset: vi.fn(),
    resetPlayer: vi.fn(),
  };
});
vi.mock("@main/services/playerPreload", () => ({
  prepareNextTrack: vi.fn(),
  cancelPreparedTrack: vi.fn(),
  takeTransitionReady: vi.fn(),
  setCurrentTransitionRange: vi.fn(),
  getTransitionEndMs: (end: number) => end,
}));
vi.mock("@main/utils/logger", () => ({
  playerLog: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/services/media", () => ({
  setMetadata: mocks.metadata,
  setPlayState: vi.fn(),
  setTimeline: vi.fn(),
  setVolume: vi.fn(),
  setRate: vi.fn(),
  onEvent: vi.fn(),
}));
vi.mock("@main/services/nowPlaying", () => ({
  prepareTransition: vi.fn(),
  onPlayStateChange: vi.fn(),
  onPosition: vi.fn(),
  onSpeedChange: vi.fn(),
}));
vi.mock("@main/services/device", () => ({
  cancelPendingReinit: vi.fn(),
  setPauseOnDeviceSwitch: vi.fn(),
  startDeviceMonitoring: vi.fn(),
  stopDeviceMonitoring: vi.fn(),
  requestReinit: vi.fn(),
}));
vi.mock("@main/utils/broadcast", () => ({ sendToMain: vi.fn() }));
vi.mock("@main/server/broadcast", () => ({ wsBroadcast: vi.fn() }));
vi.mock("@main/utils/encoding", () => ({ readFileAutoEncoding: vi.fn() }));
vi.mock("@main/utils/protocol", () => ({ toCacheUrl: () => undefined }));
vi.mock("@main/utils/config", () => ({ appName: "SPlayer", getSongCacheDir: () => "cache" }));
vi.mock("@main/utils/fetchBytes", () => ({ fetchBytes: mocks.fetchBytes }));
vi.mock("@main/utils/powerBlocker", () => ({
  updatePowerBlocker: vi.fn(),
  releasePowerBlocker: vi.fn(),
}));
vi.mock("@main/services/lastfm", () => ({
  onTrackLoaded: vi.fn(),
  onState: vi.fn(),
  onPosition: vi.fn(),
  onEnded: vi.fn(),
}));
vi.mock("@main/services/neteaseScrobble", () => ({
  onTrackLoaded: mocks.scrobbleLoaded,
  onState: vi.fn(),
  onPosition: vi.fn(),
  onEnded: vi.fn(),
}));
vi.mock("@main/services/streaming/playback", () => ({
  prepareStreamingPlayback: vi.fn(),
  startStreamingPlayback: vi.fn(),
  stopStreamingPlayback: vi.fn(),
  onStreamingState: vi.fn(),
  onStreamingPosition: vi.fn(),
  onStreamingSeek: vi.fn(),
}));
vi.mock("@main/services/streaming/adapters/resolve", () => ({
  invalidateStreamingSession: vi.fn(),
}));
vi.mock("@main/services/songCache", () => ({ invalidate: vi.fn() }));
vi.mock("@main/services/downloadManager", () => ({
  lookupDownloadedFileInfoByPath: mocks.downloadedFileInfo,
}));
vi.mock("@main/services/thumbar", () => ({ getThumbar: () => null }));
vi.mock("@main/services/tray", () => ({
  setTraySongName: vi.fn(),
  setTrayPlayState: vi.fn(),
  setTrayPlayMode: vi.fn(),
  setTrayLikeState: vi.fn(),
}));
vi.mock("@main/services/thumbnail", () => ({ setTaskbarThumbnailCover: vi.fn() }));
vi.mock("@main/window", () => ({ getMainWindow: () => null, setTaskbarProgress: vi.fn() }));
vi.mock("@main/store", () => ({ store: { get: () => false } }));

/** 引擎解码返回的本地文件真实参数 */
const decoded = {
  title: "Decoded",
  duration: 10,
  artist: "",
  album: "",
  originalSampleRate: 44100,
  channels: 2,
  bitsPerSample: 24,
  bitRate: 1000000,
  codec: "flac",
  embeddedLyric: "[00:01.00]x",
  externalLyrics: [],
};

/** 在线权威曲目（听在线歌单时命中的同一首歌） */
const onlineTrack = {
  id: "3527101",
  source: "netease",
  title: "在线同曲",
  artists: [{ id: "a1", name: "在线歌手" }],
  album: { id: "al1", name: "在线专辑" },
  duration: 251000,
  cover: "https://img.example/cover.jpg",
};

/** 本轮命中的本地 CUE 分轨元数据 */
const cueLocalTrack = {
  id: "local-1",
  source: "local",
  title: "本地分轨",
  artists: [{ name: "本地歌手" }],
  duration: 120000,
  path: "D:/music/album.flac",
  cuePath: "D:/music/album.cue",
  cueAudioPath: "D:/music/album.flac",
  cueStartMs: 60000,
  cueEndMs: 180000,
};

/** 本轮命中的本地整曲（已下载文件）元数据 */
const plainLocalTrack = {
  id: "local-2",
  source: "local",
  title: "下载同曲",
  artists: [],
  duration: 251000,
  path: "D:/dl/song.flac",
};

/** 调用注册后的 IPC 处理器，加载类通道返回带类型的响应 */
const invoke = (name: string, ...args: unknown[]): Promise<LoadResultResponse> =>
  mocks.handlers.get(name)!(null, ...args) as Promise<LoadResultResponse>;

describe("在线 meta 携带本地命中 localTrack 的主进程采信规则", () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.handlers.clear();
    mocks.seek.mockResolvedValue(undefined);
    mocks.play.mockResolvedValue(undefined);
    mocks.load.mockResolvedValue(decoded);
    mocks.transition.mockResolvedValue(decoded);
    mocks.fetchBytes.mockReset().mockResolvedValue(null);
    mocks.downloadedFileInfo.mockReset().mockResolvedValue(null);
    const { registerPlayerIpc } = await import("./player");
    registerPlayerIpc();
  });

  it("localTrack 路径与音源一致时按 CUE 分轨建立搜索范围、真实时长与展示时间", async () => {
    const result = await invoke("player:load", "D:/music/album.flac", {
      meta: onlineTrack,
      localTrack: cueLocalTrack,
      context: { originId: "pl1", originType: "playlist", originName: "在线歌单" },
      qualitySelection: "netease:hires",
    });
    // 预载起点由 preloader 负责，这里只验证引擎按 CUE 暂停加载并定位分轨起点
    expect(mocks.load).toHaveBeenCalledWith("D:/music/album.flac", false, undefined);
    expect(mocks.seek).toHaveBeenCalledWith(60);
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      success: true,
      data: {
        mediaInfo: {
          duration: 120000,
          quality: { sampleRate: 44100, bitsPerSample: 24, codec: "flac" },
        },
      },
    });
    // 分轨结束边界同样约束后续进度与交接
    const status = await invoke("player:getStatus");
    expect(status).toMatchObject({ success: true, data: { duration: 120000 } });
  });

  it("在线身份与听歌上报保持权威 meta，CUE 字段不并入在线曲目也不套用在线音质目标", async () => {
    const context = { originId: "pl1", originType: "playlist", originName: "在线歌单" };
    const result = await invoke("player:load", "D:/music/album.flac", {
      meta: onlineTrack,
      localTrack: cueLocalTrack,
      context,
      qualitySelection: "netease:hires",
    });
    expect(mocks.metadata).toHaveBeenCalledWith(
      expect.objectContaining({ title: "在线同曲", album: "在线专辑" }),
    );
    expect(mocks.scrobbleLoaded).toHaveBeenCalledWith(
      onlineTrack,
      context,
      expect.any(Number),
      true,
    );
    // 本地直读按真实解码文件展示档位，不生成在线目标的校验结果
    expect(result.data.detail.playbackQuality).toBeUndefined();
    // CUE 分轨不查下载记录，档位依据为空且播放方式声明为本地
    expect(mocks.downloadedFileInfo).not.toHaveBeenCalled();
    expect(result.data.detail.qualityProvenance).toBeUndefined();
    expect(result.data.detail.playbackSource).toMatchObject({ provider: "local" });
  });

  it("localTrack 路径与本次音源不符时按纯在线处理，不套用 CUE 范围", async () => {
    const result = await invoke("player:load", "D:/music/other.flac", {
      meta: onlineTrack,
      localTrack: cueLocalTrack,
      qualitySelection: "netease:hires",
    });
    expect(mocks.load).toHaveBeenCalledWith("D:/music/other.flac", true, undefined);
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      data: {
        detail: { playbackSource: undefined, qualityProvenance: undefined },
        mediaInfo: { duration: 10000 },
      },
    });
    expect(mocks.metadata).toHaveBeenCalledWith(expect.objectContaining({ title: "在线同曲" }));
  });

  it("远程音源一律忽略 localTrack，不给远程 URL 套 CUE", async () => {
    const result = await invoke("player:load", "https://cdn/song.flac", {
      meta: onlineTrack,
      localTrack: cueLocalTrack,
      qualitySelection: "netease:hires",
    });
    expect(mocks.load).toHaveBeenCalledWith("https://cdn/song.flac", true, undefined);
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.downloadedFileInfo).not.toHaveBeenCalled();
    expect(result.data.mediaInfo.duration).toBe(10000);
    expect(result.data.detail.playbackSource).toBeUndefined();
  });

  it.each([
    ["NaN 起点", Number.NaN, 180000],
    ["Infinity 终点", 60000, Number.POSITIVE_INFINITY],
    ["负起点", -1000, 180000],
  ])(
    "无效 CUE 范围（%s）不生效，按整曲加载不触发原生 seek",
    async (_label, cueStartMs, cueEndMs) => {
      const result = await invoke("player:load", "D:/music/album.flac", {
        meta: onlineTrack,
        localTrack: { ...cueLocalTrack, cueStartMs, cueEndMs },
      });
      expect(mocks.load).toHaveBeenCalledWith("D:/music/album.flac", true, undefined);
      expect(mocks.seek).not.toHaveBeenCalled();
      expect(result.data.mediaInfo.duration).toBe(10000);
    },
  );

  it("自定义协议、file URI 与相对路径一律不当作本地音源，忽略 localTrack", async () => {
    for (const source of [
      "ftp://host/song.flac",
      "custom-scheme://song",
      "file:///D:/music/album.flac",
      "album.flac",
    ]) {
      const result = await invoke("player:load", source, {
        meta: onlineTrack,
        localTrack: cueLocalTrack,
      });
      expect(mocks.load).toHaveBeenLastCalledWith(source, true, undefined);
      expect(mocks.seek).not.toHaveBeenCalled();
      expect(mocks.downloadedFileInfo).not.toHaveBeenCalled();
      expect(result.data.mediaInfo.duration).toBe(10000);
      expect(result.data.detail.playbackSource).toBeUndefined();
    }
  });

  it("POSIX 绝对路径同样识别为本地音源，正常走本地命中分支", async () => {
    const result = await invoke("player:load", "/music/dl/song.flac", {
      meta: onlineTrack,
      localTrack: { ...plainLocalTrack, path: "/music/dl/song.flac" },
    });
    expect(mocks.downloadedFileInfo).toHaveBeenCalledWith("/music/dl/song.flac");
    expect(result.data.detail.playbackSource).toMatchObject({ provider: "local" });
    expect(result.data.mediaInfo.duration).toBe(10000);
  });

  it("非 CUE 本地命中继承真实下载档位依据，播放方式声明为本地且不做在线音质校验", async () => {
    const provenance = {
      provider: "plugin",
      pluginId: "p1",
      platform: "netease",
      nativeTier: "flac",
      level: "lossless",
      evidence: "plugin",
    };
    mocks.downloadedFileInfo.mockResolvedValueOnce({
      path: "D:/dl/song.flac",
      qualityProvenance: provenance,
    });
    const result = await invoke("player:load", "D:/dl/song.flac", {
      meta: onlineTrack,
      localTrack: plainLocalTrack,
      qualitySelection: "netease:hires",
    });
    expect(mocks.downloadedFileInfo).toHaveBeenCalledWith("D:/dl/song.flac");
    expect(result.data.detail.qualityProvenance).toEqual(provenance);
    expect(result.data.detail.playbackSource).toEqual({
      provider: "local",
      originProvider: "plugin",
      pluginId: "p1",
    });
    expect(result.data.detail.playbackQuality).toBeUndefined();
    expect(mocks.scrobbleLoaded).toHaveBeenCalledWith(
      onlineTrack,
      undefined,
      expect.any(Number),
      true,
    );
  });

  it("交接消费本地命中：CUE 结束边界来自 localTrack，路径不符时忽略并回退整曲时长", async () => {
    const hit = await invoke(
      "player:transitionPrepared",
      "slot",
      "D:/music/album.flac",
      5000,
      "standard",
      { meta: onlineTrack, localTrack: cueLocalTrack },
    );
    // cueEndMs 180000 → 180 秒；此时当前曲无 CUE，剩余 5 秒、终点为引擎时长 10 秒
    expect(mocks.transition).toHaveBeenCalledWith(
      "slot",
      "D:/music/album.flac",
      5,
      "standard",
      180,
      10,
      undefined,
    );
    expect(hit.data.mediaInfo.duration).toBe(120000);
    // 路径不符：不传 CUE 结束边界，交接后展示整曲解码时长
    const miss = await invoke(
      "player:transitionPrepared",
      "slot",
      "D:/music/other.flac",
      5000,
      "standard",
      { meta: onlineTrack, localTrack: cueLocalTrack },
    );
    expect(mocks.transition).toHaveBeenLastCalledWith(
      "slot",
      "D:/music/other.flac",
      expect.any(Number),
      "standard",
      undefined,
      expect.any(Number),
      undefined,
    );
    expect(miss.data.mediaInfo.duration).toBe(10000);
  });

  it("本地队列 meta 自带 CUE 字段的原行为保持，不依赖 localTrack", async () => {
    const result = await invoke("player:load", "D:/music/album.flac", {
      meta: {
        id: "lq",
        source: "local",
        title: "队列分轨",
        artists: [],
        duration: 120000,
        cuePath: "D:/music/album.cue",
        cueAudioPath: "D:/music/album.flac",
        cueStartMs: 60000,
        cueEndMs: 180000,
      },
    });
    expect(mocks.load).toHaveBeenCalledWith("D:/music/album.flac", false, undefined);
    expect(mocks.seek).toHaveBeenCalledWith(60);
    expect(result.data.mediaInfo.duration).toBe(120000);
    expect(result.data.detail.playbackSource).toMatchObject({ provider: "local" });
    expect(mocks.downloadedFileInfo).not.toHaveBeenCalled();
  });
});
