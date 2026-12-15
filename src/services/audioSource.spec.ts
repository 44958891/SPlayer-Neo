import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => ({
  netease: vi.fn(),
  qqmusic: vi.fn(),
  kugou: vi.fn(),
  kuwo: vi.fn(),
  error: vi.fn(),
  pluginResolveUrl: vi.fn(),
  pluginProbeUrl: vi.fn(),
  pluginsHealth: vi.fn(),
  pluginsHealthReport: vi.fn(),
  findLocalPlaybackTrack: vi.fn(),
  // 每平台独立偏好走 getter 动态读 mocks，测试内改某平台档位即时生效
  qualityByPlatform: {} as Record<string, { level: string; selection?: string } | undefined>,
  pluginsList: [] as unknown[],
  lookup: vi.fn(),
  cacheLookup: vi.fn(),
  settings: {
    get player() {
      return {
        qualityByPlatform: mocks.qualityByPlatform,
        allowTrialPlay: false,
      };
    },
    system: { cache: { songCache: { enabled: false } } },
  },
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mocks.settings,
}));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ list: mocks.pluginsList }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ isLoggedIn: false }) }));
vi.mock("@/services/localPlayback", () => ({
  findLocalPlaybackTrack: mocks.findLocalPlaybackTrack,
}));
vi.mock("@/apis/song/netease", () => ({ resolveNeteaseUrl: mocks.netease }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: mocks.qqmusic }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: mocks.kugou }));
vi.mock("@/apis/song/kuwo", () => ({ resolveKuwoUrl: mocks.kuwo }));
vi.mock("@/utils/errors", () => ({ handleError: mocks.error }));
import { resolveByPluginBest, resolveTrackSource } from "./audioSource";

/** 可用的网易云 musicUrl 插件 */
const WY_PLUGIN = {
  manifest: { id: "plugin-a" },
  enabled: true,
  status: { state: "ready", sources: { wy: { actions: ["musicUrl"] } } },
};

/** 可用的酷狗 musicUrl 插件（独立插件来源曲目用） */
const KG_PLUGIN = {
  manifest: { id: "plugin-kg" },
  enabled: true,
  status: { state: "ready", sources: { kg: { actions: ["musicUrl"] } } },
};

describe("官方降档时优先插件", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
    };
  });

  it("官方直链档位达标时不调用插件", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("official");
    expect(res?.level).toBe("hi-res");
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("官方静默降档、插件承诺更高档位时改用插件", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/master.flac",
      quality: "jymaster",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("plugin");
    expect(res?.pluginId).toBe("plugin-a");
    expect(res?.level).toBe("jymaster");
  });

  it("插件档位不及官方降档结果时保留官方直链", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/lossless.flac",
      quality: "lossless",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("official");
    expect(res?.source).toBe("https://x/hires.flac");
    expect(res?.level).toBe("hi-res");
  });

  it("QQ 官方最高仅 hi-res，母带请求走插件", async () => {
    mocks.qualityByPlatform = { qqmusic: { level: "jymaster" } };
    mocks.pluginsList = [
      {
        manifest: { id: "plugin-tx" },
        enabled: true,
        status: { state: "ready", sources: { tx: { actions: ["musicUrl"] } } },
      },
    ];
    mocks.qqmusic.mockResolvedValueOnce({
      available: true,
      url: "https://qq/hires.flac",
      isTrial: false,
      level: "hi-res",
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/tx-master.flac",
      quality: "jymaster",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "qqmusic", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("jymaster");
  });
});

describe("优先播放下载文件", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    Object.assign(window, {
      api: {
        plugins: { resolveUrl: mocks.pluginResolveUrl },
        download: { lookup: mocks.lookup },
        cache: { song: { lookup: mocks.cacheLookup } },
      },
    });
  });

  it("远端流媒体只返回身份占位符，凭据和播放会话由主进程解析", async () => {
    const result = await resolveTrackSource({
      id: "server:remote",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "歌曲",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("streaming://server/remote");
  });
  it("命中下载后跳过缓存和在线地址解析", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.lookup.mockResolvedValueOnce("C:/downloads/song.flac");
    const track: Track = { id: "1", title: "test", source: "netease", artists: [], duration: 1000 };
    expect(await resolveTrackSource(track)).toEqual({
      source: "C:/downloads/song.flac",
      fromCache: false,
      provider: "download",
      playbackSource: { provider: "download" },
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({ source: "netease", id: "1" });
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
  });

  it("流媒体下载按服务器身份查询，并跳过远端地址解析", async () => {
    mocks.lookup.mockResolvedValueOnce("C:/downloads/stream.flac");
    await resolveTrackSource({
      id: "song",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "stream",
      artists: [],
      duration: 1000,
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      source: "streaming",
      id: "song",
      serverId: "server",
      originalId: "remote",
    });
  });

  it("下载查询异常时继续在线解析", async () => {
    mocks.lookup.mockRejectedValueOnce(new Error("database error"));
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://music/song",
      isTrial: false,
    });
    const result = await resolveTrackSource({
      id: "1",
      source: "netease",
      title: "test",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("https://music/song");
    expect(mocks.netease).toHaveBeenCalledOnce();
  });
});

describe("音源解析失败原因", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
  });
  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s API 异常不会被无插件覆盖",
    async (source) => {
      mocks[source].mockRejectedValueOnce(new Error("fetch failed"));
      const onError = vi.fn();
      const track: Track = { id: "1", title: "test", source, artists: [], duration: 1000 };
      expect(await resolveTrackSource(track, { silent: true, onError })).toBeNull();
      expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETWORK_ERROR);
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );
  it("歌曲无版权仍保留单曲错误", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    await resolveTrackSource({
      id: "1",
      title: "test",
      source: "netease",
      artists: [],
      duration: 1000,
    });
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_UNAVAILABLE);
  });
});

describe("插件取链来源证据", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
    };
  });

  it("插件回传原生档位时证据为 plugin", async () => {
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/song.flac",
      quality: "hq",
      nativeTier: "2000k",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("hq");
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      pluginId: "plugin-a",
      sourceKey: "wy",
      nativeTier: "2000k",
      level: "hq",
      evidence: "plugin",
    });
  });

  it("插件只有 requestedTier（LX 请求回显）时降级为 request 证据", async () => {
    mocks.pluginsList = [
      {
        ...WY_PLUGIN,
        manifest: { id: "plugin-a", name: "Current Name", version: "2.0", keys: "hidden" },
      },
    ];
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/song.flac",
      quality: "lossless",
      requestedTier: "flac",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.playbackSource).toEqual({
      provider: "plugin",
      originProvider: "plugin",
      pluginId: "plugin-a",
      pluginManifest: { name: "Current Name", version: "2.0" },
    });
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      pluginId: "plugin-a",
      sourceKey: "wy",
      requestedTier: "flac",
      level: "lossless",
      evidence: "request",
    });
  });

  it("旧插件只回请求换算档位时不虚构响应证据", async () => {
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/song.mp3", quality: "hq" });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      pluginId: "plugin-a",
      sourceKey: "wy",
      level: "hq",
      evidence: "request",
    });
  });

  it("插件显式 actualSource 时映射平台，来源键仍保留请求值", async () => {
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/song.flac",
      quality: "hq",
      actualSource: "kg",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      pluginId: "plugin-a",
      sourceKey: "wy",
      platform: "kugou",
      platformEvidence: "explicit",
      level: "hq",
      evidence: "request",
    });
  });

  it("独立插件曲目结果带档位与来源证据", async () => {
    mocks.pluginsList = [KG_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/kg.flac", quality: "lossless" });
    const res = await resolveTrackSource({
      id: "song-1",
      title: "test",
      source: "plugin",
      artists: [],
      duration: 1000,
      plugin: { pluginId: "plugin-kg", source: "kg", musicInfo: { id: "song-1", name: "test" } },
    });
    expect(res).toEqual({
      source: "https://p/kg.flac",
      fromCache: false,
      provider: "plugin",
      pluginId: "plugin-kg",
      level: "lossless",
      playbackSource: { provider: "plugin", originProvider: "plugin", pluginId: "plugin-kg" },
      qualityProvenance: {
        provider: "plugin",
        pluginId: "plugin-kg",
        sourceKey: "kg",
        level: "lossless",
        evidence: "request",
      },
    });
  });
});

describe("官方降档保留来源证据", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
    };
  });

  it("官方降档直链保留响应证据", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
      qualityProvenance: {
        provider: "official",
        platform: "netease",
        evidence: "response",
        nativeTier: "hires",
        level: "hi-res",
      },
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("official");
    expect(res?.level).toBe("hi-res");
    expect(res?.qualityProvenance).toEqual({
      provider: "official",
      platform: "netease",
      evidence: "response",
      nativeTier: "hires",
      level: "hi-res",
    });
  });

  it("官方降档、插件不及格时兜底直链证据不丢失", async () => {
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
      qualityProvenance: {
        provider: "official",
        platform: "netease",
        evidence: "response",
        nativeTier: "hires",
        level: "hi-res",
      },
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/l.flac", quality: "lossless" });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("official");
    expect(res?.source).toBe("https://x/hires.flac");
    expect(res?.qualityProvenance).toEqual({
      provider: "official",
      platform: "netease",
      evidence: "response",
      nativeTier: "hires",
      level: "hi-res",
    });
  });

  it("官方降档、插件更高档时证据切换为插件", async () => {
    mocks.pluginsList = [WY_PLUGIN];
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
      qualityProvenance: {
        provider: "official",
        platform: "netease",
        evidence: "response",
        nativeTier: "hires",
        level: "hi-res",
      },
    });
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/master.flac",
      quality: "jymaster",
      nativeTier: "master",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("plugin");
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      pluginId: "plugin-a",
      sourceKey: "wy",
      nativeTier: "master",
      level: "jymaster",
      evidence: "plugin",
    });
  });
});

describe("本地文件查询来源信息", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.cacheLookup.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
    mocks.netease.mockResolvedValue({
      available: true,
      url: "https://music/song",
      isTrial: false,
    });
  });

  it("下载 lookupInfo 命中时继承文件保存的来源信息", async () => {
    const lookupInfo = vi.fn().mockResolvedValue({
      path: "C:/downloads/song.flac",
      qualityProvenance: {
        provider: "official",
        platform: "netease",
        evidence: "response",
        nativeTier: "lossless",
        level: "lossless",
      },
    });
    (window as unknown as { api: unknown }).api = {
      download: { lookupInfo },
      cache: { song: { lookup: mocks.cacheLookup } },
    };
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("download");
    expect(res?.source).toBe("C:/downloads/song.flac");
    expect(res?.qualityProvenance).toEqual({
      provider: "official",
      platform: "netease",
      evidence: "response",
      nativeTier: "lossless",
      level: "lossless",
    });
    expect(mocks.netease).not.toHaveBeenCalled();
  });

  it("旧下载查询只回路径时不带来源信息", async () => {
    (window as unknown as { api: unknown }).api = {
      download: { lookup: mocks.lookup },
      cache: { song: { lookup: mocks.cacheLookup } },
    };
    mocks.lookup.mockResolvedValueOnce("C:/downloads/song.flac");
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("download");
    expect(res?.qualityProvenance).toBeUndefined();
    expect(res?.playbackSource).toEqual({ provider: "download" });
  });

  it("缓存 lookupInfo 命中时继承文件保存的来源信息", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    const lookupInfo = vi.fn().mockResolvedValue({
      path: "C:/cache/song.flac",
      qualityProvenance: {
        provider: "plugin",
        pluginId: "plugin-a",
        sourceKey: "wy",
        evidence: "plugin",
        nativeTier: "2000k",
      },
    });
    (window as unknown as { api: unknown }).api = {
      download: { lookup: mocks.lookup },
      cache: { song: { lookupInfo } },
    };
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("cache");
    expect(res?.playbackSource).toEqual({
      provider: "cache",
      originProvider: "plugin",
      pluginId: "plugin-a",
    });
    expect(res?.fromCache).toBe(true);
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      pluginId: "plugin-a",
      sourceKey: "wy",
      evidence: "plugin",
      nativeTier: "2000k",
    });
  });

  it("缓存 lookupInfo 带回非法来源信息时清除", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    const lookupInfo = vi.fn().mockResolvedValue({
      path: "C:/cache/song.flac",
      qualityProvenance: { provider: "spoofed", evidence: "response", junk: true },
    });
    (window as unknown as { api: unknown }).api = {
      download: { lookup: mocks.lookup },
      cache: { song: { lookupInfo } },
    };
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(res?.provider).toBe("cache");
    expect(res?.qualityProvenance).toBeUndefined();
  });
});

describe("具体平台音质选择", () => {
  /** 可用的 QQ musicUrl 插件 */
  const TX_PLUGIN = {
    manifest: { id: "plugin-tx" },
    enabled: true,
    status: { state: "ready", sources: { tx: { actions: ["musicUrl"] } } },
  };
  /** 可用的酷我 musicUrl 插件 */
  const KW_PLUGIN = {
    manifest: { id: "plugin-kw" },
    enabled: true,
    status: { state: "ready", sources: { kw: { actions: ["musicUrl"] } } },
  };
  const QQ_TRACK: Track = {
    id: "1",
    title: "test",
    source: "qqmusic",
    artists: [],
    duration: 1000,
  };
  const KUWO_TRACK: Track = { ...QQ_TRACK, source: "kuwo" };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.cacheLookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
      cache: { song: { lookup: mocks.cacheLookup } },
    };
  });

  it("官方支持的空间音频选择按选项档位请求官方 sky，达标即采用", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://n/sky.flac",
      isTrial: false,
      level: "sky",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true, qualitySelection: "netease:sky" },
    );
    expect(res?.provider).toBe("official");
    expect(res?.level).toBe("sky");
    expect(mocks.netease.mock.calls[0]?.[1]).toBe("sky");
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("QQ 母带统一目标跳过官方通道，旧 4.0 选择归一为规范 master 标识", async () => {
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/master4.flac",
      quality: "jymaster",
    });
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-master-4.0",
    });
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      source: "tx",
      quality: "jymaster",
      qualitySelection: "qqmusic:master",
    });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("jymaster");
    expect(res?.qualitySelection).toBe("qqmusic:master");
  });

  it("QQ 规范 master 选择同样走插件并原样携带统一标识", async () => {
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/master.flac",
      quality: "jymaster",
    });
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:master",
    });
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      source: "tx",
      quality: "jymaster",
      qualitySelection: "qqmusic:master",
    });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("jymaster");
  });

  it("QQ 全景声选择跳过官方通道，插件请求携带选择标识", async () => {
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/atmos.flac", quality: "sky" });
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-spatial",
    });
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      source: "tx",
      quality: "sky",
      qualitySelection: "qqmusic:qq-spatial",
    });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("sky");
  });

  it("全景声选择拿不到时不冒用官方其他品牌档", async () => {
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockRejectedValueOnce(new Error("no atmos"));
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-spatial",
    });
    expect(res).toBeNull();
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ qualitySelection: "qqmusic:qq-spatial" }),
    );
  });

  it("QQ 全景声 plain 与 plus 同属 sky 但缓存键按选择 id 区分", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValue({ url: "https://p/song.flac", quality: "sky" });
    await resolveTrackSource(QQ_TRACK, { silent: true, qualitySelection: "qqmusic:qq-spatial" });
    expect(mocks.cacheLookup).toHaveBeenLastCalledWith("o:qqmusic:1:qqmusic:qq-spatial");
    await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-spatial-2.0",
    });
    expect(mocks.cacheLookup).toHaveBeenLastCalledWith("o:qqmusic:1:qqmusic:qq-spatial-2.0");
  });

  it.each(["kuwo:kuwo-premium-2.0", "kuwo:kuwo-spatial", "kuwo:hires"])(
    "酷我已移除档位选择 %s 显式拒绝，不静默变低档",
    async (qualitySelection) => {
      // 插件在场也不得偷偷换档；官方通道同样不触达
      mocks.pluginsList = [KW_PLUGIN];
      const onError = vi.fn();
      const result = await resolveTrackSource(KUWO_TRACK, {
        silent: true,
        qualitySelection,
        onError,
      });
      expect(result).toBeNull();
      expect(onError).toHaveBeenCalledWith(ErrorCode.URL_RESOLVE_FAILED);
      expect(mocks.kuwo).not.toHaveBeenCalled();
      expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
    },
  );

  it("无法映射的有效音效选择不改成其他平台档位", async () => {
    const onError = vi.fn();
    const result = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "netease:jyeffect",
      onError,
    });
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledWith(ErrorCode.URL_RESOLVE_FAILED);
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it.each(["qqmusic:qq-premium-2.0"])(
    "QQ 已下线选择 %s 显式拒绝，不触达任何音源通道",
    async (qualitySelection) => {
      const onError = vi.fn();
      const result = await resolveTrackSource(QQ_TRACK, {
        silent: true,
        qualitySelection,
        onError,
      });
      expect(result).toBeNull();
      expect(onError).toHaveBeenCalledWith(ErrorCode.URL_RESOLVE_FAILED);
      expect(mocks.qqmusic).not.toHaveBeenCalled();
      expect(mocks.kuwo).not.toHaveBeenCalled();
      expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
    },
  );

  it("QQ 无选择 sky 请求映射具体全景声档，仅走插件不走官方旧通道", async () => {
    mocks.qualityByPlatform = { qqmusic: { level: "sky" } };
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/atmos.flac", quality: "sky" });
    const res = await resolveTrackSource(QQ_TRACK, { silent: true });
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      source: "tx",
      quality: "sky",
      qualitySelection: "qqmusic:qq-spatial",
    });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("sky");
  });

  it("QQ 无选择请求环绕声档时拒绝，不隐式降用其他品牌档", async () => {
    mocks.qualityByPlatform = { qqmusic: { level: "jyeffect" } };
    const onError = vi.fn();
    const result = await resolveTrackSource(QQ_TRACK, { silent: true, onError });
    expect(result).toBeNull();
    expect(onError).toHaveBeenCalledWith(ErrorCode.URL_RESOLVE_FAILED);
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.kuwo).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("skipCache 只跳过缓存读取，缓存写入入口照常返回", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://n/song",
      isTrial: false,
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true, skipCache: true },
    );
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(typeof res?.cacheRequest).toBe("function");
  });

  it("设置保存的具体选择作为默认请求目标", async () => {
    mocks.qualityByPlatform = { qqmusic: { level: "hq", selection: "qqmusic:qq-spatial-2.0" } };
    mocks.pluginsList = [TX_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/atmos.flac", quality: "sky" });
    const res = await resolveTrackSource(QQ_TRACK, { silent: true });
    expect(mocks.qqmusic).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      qualitySelection: "qqmusic:qq-spatial-2.0",
    });
    expect(res?.provider).toBe("plugin");
  });

  it("未保存选择时保持通用档位请求", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://n/song",
      isTrial: false,
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(mocks.netease.mock.calls[0]?.[1]).toBe("hq");
    expect(res?.provider).toBe("official");
  });

  it("独立插件曲目不携带平台音质选择", async () => {
    mocks.pluginsList = [
      {
        manifest: { id: "plugin-kg" },
        enabled: true,
        status: { state: "ready", sources: { kg: { actions: ["musicUrl"] } } },
      },
    ];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/kg.flac", quality: "lossless" });
    await resolveTrackSource({
      id: "song-1",
      title: "test",
      source: "plugin",
      artists: [],
      duration: 1000,
      plugin: { pluginId: "plugin-kg", source: "kg", musicInfo: { id: "song-1", name: "test" } },
    });
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).not.toHaveProperty("qualitySelection");
  });

  it("官方达标结果携带请求的具体选择标识", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://n/sky.flac",
      isTrial: false,
      level: "sky",
    });
    const res = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true, qualitySelection: "netease:sky" },
    );
    expect(res?.qualitySelection).toBe("netease:sky");
    expect(res?.level).toBe("sky");
  });

  it("缓存命中携带请求的具体选择标识", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    const lookupInfo = vi.fn().mockResolvedValue({ path: "C:/cache/song.flac" });
    (window as unknown as { api: unknown }).api = {
      download: { lookup: mocks.lookup },
      cache: { song: { lookupInfo } },
    };
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-spatial",
    });
    expect(res?.provider).toBe("cache");
    expect(res?.qualitySelection).toBe("qqmusic:qq-spatial");
  });

  it("下载命中不携带具体选择标识，provider download 不做音质校验", async () => {
    const lookupInfo = vi.fn().mockResolvedValue({ path: "C:/downloads/song.flac" });
    (window as unknown as { api: unknown }).api = {
      download: { lookupInfo },
      cache: { song: { lookup: mocks.cacheLookup } },
    };
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-spatial-2.0",
    });
    expect(res?.provider).toBe("download");
    expect(res?.qualitySelection).toBeUndefined();
  });
});

describe("显式选择的已知降档防护", () => {
  /** 第二个网易云 musicUrl 插件 */
  const WY_PLUGIN_B = {
    manifest: { id: "plugin-b" },
    enabled: true,
    status: { state: "ready", sources: { wy: { actions: ["musicUrl"] } } },
  };
  const TRACK: Track = {
    id: "1",
    title: "test",
    source: "netease",
    artists: [],
    duration: 1000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
    };
  });

  it("已知降档回执不冒充成功，仍有无声明候选时不采用", async () => {
    mocks.netease.mockResolvedValue({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginsList = [WY_PLUGIN, WY_PLUGIN_B];
    mocks.pluginResolveUrl
      .mockResolvedValueOnce({ url: "https://p/a.flac", quality: "lossless", nativeTier: "flac" })
      .mockResolvedValueOnce({ url: "https://p/b.flac" });
    const res = await resolveTrackSource(TRACK, {
      silent: true,
      qualitySelection: "netease:jymaster",
    });
    expect(res?.pluginId).toBe("plugin-b");
    expect(res?.level).toBeUndefined();
    expect(res?.qualitySelection).toBe("netease:jymaster");
  });

  it("通用请求仍按声明档位取最高者", async () => {
    mocks.netease.mockResolvedValue({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginsList = [WY_PLUGIN, WY_PLUGIN_B];
    mocks.pluginResolveUrl
      .mockResolvedValueOnce({ url: "https://p/a.flac", quality: "lossless", nativeTier: "flac" })
      .mockResolvedValueOnce({ url: "https://p/b.flac" });
    const res = await resolveTrackSource(TRACK, { silent: true });
    expect(res?.pluginId).toBe("plugin-a");
    expect(res?.level).toBe("lossless");
  });

  it("全部候选都已知降档时仍返回最好的可播结果", async () => {
    mocks.netease.mockResolvedValue({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginsList = [WY_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValue({
      url: "https://p/a.flac",
      quality: "lossless",
      nativeTier: "flac",
    });
    const res = await resolveTrackSource(TRACK, {
      silent: true,
      qualitySelection: "netease:jymaster",
    });
    expect(res?.pluginId).toBe("plugin-a");
    expect(res?.level).toBe("lossless");
  });

  it("品牌母带选择按最低物理规格判断已知降档，达标回执保留", async () => {
    const KG_PLUGIN_A = {
      manifest: { id: "kg-a" },
      enabled: true,
      status: { state: "ready", sources: { kg: { actions: ["musicUrl"] } } },
    };
    const KG_PLUGIN_B = {
      manifest: { id: "kg-b" },
      enabled: true,
      status: { state: "ready", sources: { kg: { actions: ["musicUrl"] } } },
    };
    const KUGOU_TRACK: Track = {
      id: "1",
      title: "test",
      source: "kugou",
      artists: [],
      duration: 1000,
    };
    mocks.pluginsList = [KG_PLUGIN_A, KG_PLUGIN_B];
    // 回执 lossless 低于 hi-res 物理下限时不冒充母带，无声明候选仍参与
    mocks.pluginResolveUrl
      .mockResolvedValueOnce({ url: "https://p/a.flac", quality: "lossless", nativeTier: "flac" })
      .mockResolvedValueOnce({ url: "https://p/b.flac" });
    const knownLower = await resolveTrackSource(KUGOU_TRACK, {
      silent: true,
      qualitySelection: "kugou:kugou-master",
    });
    expect(knownLower?.pluginId).toBe("kg-b");
    // 回执 hi-res 已达物理下限时不再视为已知降档
    mocks.pluginResolveUrl
      .mockResolvedValueOnce({ url: "https://p/a2.flac", quality: "hi-res", nativeTier: "high" })
      .mockResolvedValueOnce({ url: "https://p/b2.flac" });
    const atFloor = await resolveTrackSource(KUGOU_TRACK, {
      silent: true,
      qualitySelection: "kugou:kugou-master",
    });
    expect(atFloor?.pluginId).toBe("kg-a");
    expect(atFloor?.level).toBe("hi-res");
  });

  it("显式选择时请求回显的老插件不替换官方降档直链", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
    });
    mocks.pluginsList = [WY_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/x.flac", quality: "jymaster" });
    const res = await resolveTrackSource(TRACK, {
      silent: true,
      qualitySelection: "netease:jymaster",
    });
    expect(res?.provider).toBe("official");
    expect(res?.source).toBe("https://x/hires.flac");
    expect(res?.level).toBe("hi-res");
  });

  it("显式选择时插件档位回执达标才替换官方降档直链", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://x/hires.flac",
      isTrial: false,
      level: "hi-res",
    });
    mocks.pluginsList = [WY_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/master.flac",
      quality: "jymaster",
      nativeTier: "master",
    });
    const res = await resolveTrackSource(TRACK, {
      silent: true,
      qualitySelection: "netease:jymaster",
    });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("jymaster");
    expect(res?.qualityProvenance?.evidence).toBe("plugin");
  });
});

describe("音质声明择优", () => {
  /** 可用 QQ musicUrl 插件工厂 */
  const txPlugin = (id: string) => ({
    manifest: { id },
    enabled: true,
    status: { state: "ready", sources: { tx: { actions: ["musicUrl"] } } },
  });
  /** 可用网易云 musicUrl 插件工厂 */
  const wyPlugin = (id: string) => ({
    manifest: { id },
    enabled: true,
    status: { state: "ready", sources: { wy: { actions: ["musicUrl"] } } },
  });
  const QQ_TRACK: Track = {
    id: "1",
    title: "test",
    source: "qqmusic",
    artists: [],
    duration: 1000,
  };
  const NETEASE_TRACK: Track = { ...QQ_TRACK, source: "netease" };
  /** 探针通过回执（42MB，探针实测体积随接受结果带出） */
  const probeOk = () => ({
    ok: true,
    hard: false,
    message: "",
    sizeBytes: 42_000_000,
    timedOut: false,
  });
  /** EM 类插件回执：母带原生档 + 版本化回执确认 QQ 平台 */
  const emMaster = () => ({
    url: "https://p/em.flac",
    quality: "jymaster",
    nativeTier: "master",
    sourceEvidence: "gzPlayback-v1" as const,
  });
  /** 按插件 id 分发取链响应，未匹配即失败，避免测试间串扰 */
  const dispatchResolve = (byId: Record<string, unknown>): void => {
    mocks.pluginResolveUrl.mockImplementation(async (args: { pluginId: string }) => {
      const res = byId[args.pluginId];
      if (!res) throw new Error(`unexpected plugin: ${args.pluginId}`);
      return res;
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: {
        resolveUrl: mocks.pluginResolveUrl,
        probeUrl: mocks.pluginProbeUrl,
        health: mocks.pluginsHealth,
        healthReport: mocks.pluginsHealthReport,
      },
      download: { lookup: mocks.lookup },
    };
    mocks.pluginsHealth.mockResolvedValue({});
    mocks.pluginsHealthReport.mockResolvedValue(undefined);
    mocks.pluginProbeUrl.mockResolvedValue(probeOk());
  });

  it("显式母带：裸链接请求回执不冒名，确认母带的 EM 按声明择优且元数据完整", async () => {
    // 注册顺序 IKUN 在前：同档位（jymaster）稳定排序本应由 IKUN 胜出，
    // 但其回执只有请求回显（无 nativeTier），显式声明目标下必须让位于真实确认的 EM
    mocks.pluginsList = [txPlugin("ikun"), txPlugin("em")];
    dispatchResolve({ ikun: { url: "https://p/ikun.flac", quality: "jymaster" }, em: emMaster() });
    const res = await resolveByPluginBest(QQ_TRACK, "jymaster", [], true, "qqmusic:master");
    expect(res).toEqual({
      ok: true,
      url: "https://p/em.flac",
      isTrial: false,
      provider: "plugin",
      pluginId: "em",
      level: "jymaster",
      qualityProvenance: {
        provider: "plugin",
        evidence: "plugin",
        platform: "qqmusic",
        pluginId: "em",
        sourceKey: "tx",
        platformEvidence: "source",
        nativeTier: "master",
        level: "jymaster",
      },
      sizeBytes: 42_000_000,
    });
    // 探针通过后回写体检表，后续扫描不再重复无效请求
    expect(mocks.pluginsHealthReport).toHaveBeenCalledWith(
      expect.objectContaining({
        key: expect.stringContaining("em#"),
        entry: expect.objectContaining({ ok: true }),
      }),
    );
  });

  it("全景声 2.0：同档位普通 atmos 回执不冒名，atmos_plus 声明达标者胜出", async () => {
    // 两候选均以版本化回执确认 QQ 平台，仅品牌原生档不同：普通 atmos 不能冒充 2.0
    mocks.pluginsList = [txPlugin("tx-a"), txPlugin("tx-b")];
    dispatchResolve({
      "tx-a": {
        url: "https://p/atmos.flac",
        quality: "sky",
        nativeTier: "atmos",
        sourceEvidence: "gzPlayback-v1",
      },
      "tx-b": {
        url: "https://p/atmos_plus.flac",
        quality: "sky",
        nativeTier: "atmos_plus",
        sourceEvidence: "gzPlayback-v1",
      },
    });
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:qq-spatial-2.0",
    });
    expect(res?.pluginId).toBe("tx-b");
    expect(res?.level).toBe("sky");
    expect(res?.qualitySelection).toBe("qqmusic:qq-spatial-2.0");
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      evidence: "plugin",
      platform: "qqmusic",
      pluginId: "tx-b",
      sourceKey: "tx",
      platformEvidence: "source",
      nativeTier: "atmos_plus",
      level: "sky",
    });
  });

  it("显式母带：跨平台显式回执（actualSource kuwo）不冒名，QQ 来源声明者胜出", async () => {
    mocks.pluginsList = [txPlugin("tx-kw"), txPlugin("tx-qq")];
    dispatchResolve({
      "tx-kw": {
        url: "https://p/kw.flac",
        quality: "jymaster",
        nativeTier: "master",
        actualSource: "kw",
      },
      "tx-qq": emMaster(),
    });
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:master",
    });
    expect(res?.pluginId).toBe("tx-qq");
    expect(res?.source).toBe("https://p/em.flac");
    expect(res?.level).toBe("jymaster");
    expect(res?.qualityProvenance).toEqual({
      provider: "plugin",
      evidence: "plugin",
      platform: "qqmusic",
      pluginId: "tx-qq",
      sourceKey: "tx",
      platformEvidence: "source",
      nativeTier: "master",
      level: "jymaster",
    });
  });

  it("通用目标不按声明择优：同档位保持注册顺序，探针通过即取首者", async () => {
    mocks.pluginsList = [wyPlugin("wy-a"), wyPlugin("wy-b")];
    dispatchResolve({
      "wy-a": { url: "https://p/a.flac", quality: "hq" },
      "wy-b": { url: "https://p/b.flac", quality: "hq", nativeTier: "320k" },
    });
    const res = await resolveByPluginBest(NETEASE_TRACK, "hq", [], true);
    expect(res).toEqual({
      ok: true,
      url: "https://p/a.flac",
      isTrial: false,
      provider: "plugin",
      pluginId: "wy-a",
      level: "hq",
      qualityProvenance: {
        provider: "plugin",
        evidence: "request",
        pluginId: "wy-a",
        sourceKey: "wy",
        level: "hq",
      },
      sizeBytes: 42_000_000,
    });
  });

  it("显式母带无任何声明达标者时保留兜底：同档位按注册顺序取首者", async () => {
    mocks.pluginsList = [txPlugin("tx-a"), txPlugin("tx-b")];
    dispatchResolve({
      "tx-a": { url: "https://p/a.flac", quality: "jymaster" },
      "tx-b": { url: "https://p/b.flac", quality: "jymaster" },
    });
    const res = await resolveTrackSource(QQ_TRACK, {
      silent: true,
      qualitySelection: "qqmusic:master",
    });
    expect(res?.pluginId).toBe("tx-a");
    expect(res?.level).toBe("jymaster");
  });
});

describe("插件能力预过滤", () => {
  /** 带能力声明的 QQ musicUrl 插件工厂 */
  const txPluginWith = (id: string, declaration: Record<string, unknown>) => ({
    manifest: { id },
    enabled: true,
    status: { state: "ready", sources: { tx: { actions: ["musicUrl"], ...declaration } } },
  });
  const QQ_TRACK: Track = {
    id: "1",
    title: "test",
    source: "qqmusic",
    artists: [],
    duration: 1000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
    mocks.lookup.mockReset().mockResolvedValue(null);
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
    };
  });

  it("nativeQualities 声明不含目标档的候选被跳过，匹配者照常请求", async () => {
    mocks.pluginsList = [
      txPluginWith("declared-320", { nativeQualities: ["320k"] }),
      txPluginWith("declared-master", { nativeQualities: ["master"] }),
    ];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/m.flac",
      quality: "jymaster",
    });
    const res = await resolveByPluginBest(QQ_TRACK, "jymaster", [], false, "qqmusic:master");
    expect(res.ok).toBe(true);
    expect(mocks.pluginResolveUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: "declared-master" }),
    );
  });

  it("qualities 通用档声明不含目标档位时同样跳过", async () => {
    mocks.pluginsList = [
      txPluginWith("levels-only", { qualities: ["hq"] }),
      txPluginWith("levels-ok", { qualities: ["hq", "jymaster"] }),
    ];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/m.flac",
      quality: "jymaster",
    });
    const res = await resolveByPluginBest(QQ_TRACK, "jymaster", [], false, "qqmusic:master");
    expect(res.ok).toBe(true);
    expect(mocks.pluginResolveUrl).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ pluginId: "levels-ok" }),
    );
  });

  it("未声明档位的旧插件不被误过滤（IKUN 场景）", async () => {
    mocks.pluginsList = [
      txPluginWith("ikun", {}),
      txPluginWith("declared-320", { nativeQualities: ["320k"] }),
    ];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/ikun.flac",
      quality: "jymaster",
    });
    const res = await resolveByPluginBest(QQ_TRACK, "jymaster", [], false, "qqmusic:master");
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.pluginId).toBe("ikun");
    expect(mocks.pluginResolveUrl).toHaveBeenCalledOnce();
  });

  it("全部候选明确不含目标档时不发请求，返回 PLUGIN_QUALITY_UNSUPPORTED", async () => {
    mocks.pluginsList = [txPluginWith("declared-320", { nativeQualities: ["320k"] })];
    const res = await resolveByPluginBest(QQ_TRACK, "jymaster", [], false, "qqmusic:master");
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.PLUGIN_QUALITY_UNSUPPORTED });
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("通用请求不做能力过滤，声明不全的插件照常尝试", async () => {
    mocks.pluginsList = [txPluginWith("levels-only", { qualities: ["hq" as const] })];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/hq.mp3", quality: "hq" });
    const res = await resolveByPluginBest(QQ_TRACK, "hq");
    expect(res.ok).toBe(true);
    expect(mocks.pluginResolveUrl).toHaveBeenCalledOnce();
  });
});

describe("插件错误分类", () => {
  /** 可用网易云 musicUrl 插件工厂 */
  const wyPlugin = (id: string) => ({
    manifest: { id },
    enabled: true,
    status: { state: "ready", sources: { wy: { actions: ["musicUrl"] } } },
  });
  const NETEASE_TRACK: Track = {
    id: "1",
    title: "test",
    source: "netease",
    artists: [],
    duration: 1000,
  };
  /** 按插件 id 分发取链异常，未匹配即失败，避免测试间串扰 */
  const dispatchReject = (byId: Record<string, string>): void => {
    mocks.pluginResolveUrl.mockImplementation(async (args: { pluginId: string }) => {
      const message = byId[args.pluginId];
      if (message === undefined) throw new Error(`unexpected plugin: ${args.pluginId}`);
      throw new Error(message);
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
    mocks.lookup.mockReset().mockResolvedValue(null);
    (window as unknown as { api: unknown }).api = {
      plugins: {
        resolveUrl: mocks.pluginResolveUrl,
        probeUrl: mocks.pluginProbeUrl,
        health: mocks.pluginsHealth,
        healthReport: mocks.pluginsHealthReport,
      },
      download: { lookup: mocks.lookup },
    };
    mocks.pluginsHealth.mockResolvedValue({});
    mocks.pluginsHealthReport.mockResolvedValue(undefined);
    mocks.pluginProbeUrl.mockResolvedValue({
      ok: true,
      hard: false,
      message: "",
      sizeBytes: 0,
      timedOut: false,
    });
  });

  it("登录态失效归一为 PLUGIN_ACCESS_DENIED 并回调拉黑", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "请先登录后重试" });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.PLUGIN_ACCESS_DENIED });
    expect(onPluginBlocked).toHaveBeenCalledExactlyOnceWith(
      "plugin-a",
      ErrorCode.PLUGIN_ACCESS_DENIED,
    );
    expect(mocks.pluginsHealthReport).toHaveBeenCalled();
  });

  it("额度限流归一为 PLUGIN_RATE_LIMITED 并回调拉黑", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "请求过于频繁，请稍后再试" });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.PLUGIN_RATE_LIMITED });
    expect(onPluginBlocked).toHaveBeenCalledExactlyOnceWith(
      "plugin-a",
      ErrorCode.PLUGIN_RATE_LIMITED,
    );
  });

  it("服务端 500 保持通用失败，不映射权限也不拉黑", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "HTTP 500 Internal Server Error" });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.URL_RESOLVE_FAILED });
    expect(onPluginBlocked).not.toHaveBeenCalled();
  });

  it("VIP 单曲不拉黑插件，保留通用失败码", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "该歌曲需要开通会员或单独购买后收听" });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.URL_RESOLVE_FAILED });
    expect(onPluginBlocked).not.toHaveBeenCalled();
  });

  it("全部候选明确不支持档位时归一为 PLUGIN_QUALITY_UNSUPPORTED", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a"), wyPlugin("plugin-b")];
    dispatchReject({
      "plugin-a": "quality selection netease:hires is not declared by source wy",
      "plugin-b": "quality selection netease:hires is not declared by source wy",
    });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hi-res",
      [],
      false,
      "netease:hires",
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.PLUGIN_QUALITY_UNSUPPORTED });
    expect(onPluginBlocked).not.toHaveBeenCalled();
  });

  it("权限拒绝与档位不支持混排时归一为权限码，仅拉黑权限插件", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a"), wyPlugin("plugin-b")];
    dispatchReject({
      "plugin-a": "请先登录后重试",
      "plugin-b": "quality selection netease:hires is not declared by source wy",
    });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hi-res",
      [],
      false,
      "netease:hires",
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.PLUGIN_ACCESS_DENIED });
    expect(onPluginBlocked).toHaveBeenCalledExactlyOnceWith(
      "plugin-a",
      ErrorCode.PLUGIN_ACCESS_DENIED,
    );
  });

  it.each([
    "获取URL失败, 无权限使用该接口",
    "权限不足，无法获取该音质",
    "无权访问该资源",
    "接口权限校验失败",
    "request failed: access denied",
    "upstream returned Forbidden",
    "凭证失效，请重新登录",
    "cookie 已失效",
    "token expired, please refresh",
  ])("真实权限报错 %s 归一为 PLUGIN_ACCESS_DENIED 并拉黑", async (message) => {
    mocks.pluginsList = [wyPlugin("ikun")];
    dispatchReject({ ikun: message });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.PLUGIN_ACCESS_DENIED });
    expect(onPluginBlocked).toHaveBeenCalledExactlyOnceWith("ikun", ErrorCode.PLUGIN_ACCESS_DENIED);
  });

  it("cookie 内部缓存失败不视为权限，不拉黑插件", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "cookie cache failed" });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.URL_RESOLVE_FAILED });
    expect(onPluginBlocked).not.toHaveBeenCalled();
  });

  it("服务端 503 保持通用失败，不映射权限也不拉黑", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "HTTP 503 Service Unavailable" });
    const onPluginBlocked = vi.fn();
    const res = await resolveByPluginBest(
      NETEASE_TRACK,
      "hq",
      [],
      false,
      undefined,
      onPluginBlocked,
    );
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.URL_RESOLVE_FAILED });
    expect(onPluginBlocked).not.toHaveBeenCalled();
  });

  it("体检表错误文本清洗 URL，不落带密钥的直链", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({
      "plugin-a": "upstream https://api.example.com/limit?key=secret&sig=abc failed",
    });
    await resolveByPluginBest(NETEASE_TRACK, "hq");
    expect(mocks.pluginsHealthReport).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: expect.objectContaining({ ok: false, hard: true, message: "upstream [url] failed" }),
      }),
    );
  });

  it("纯超时全失败归一为 NETWORK_TIMEOUT 且不落体检表", async () => {
    mocks.pluginsList = [wyPlugin("plugin-a")];
    mocks.pluginResolveUrl.mockRejectedValue(new Error("plugin plugin-a request timeout"));
    const res = await resolveByPluginBest(NETEASE_TRACK, "hq");
    expect(res).toEqual({ ok: false, errorCode: ErrorCode.NETWORK_TIMEOUT });
    expect(mocks.pluginsHealthReport).not.toHaveBeenCalled();
  });

  it("resolveTrackSource 透传 onPluginBlocked，插件权限失败优先于官方笼统结论", async () => {
    mocks.netease.mockResolvedValue({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "登录已过期，请重新登录" });
    const onError = vi.fn();
    const onPluginBlocked = vi.fn();
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true, onError, onPluginBlocked });
    expect(res).toBeNull();
    expect(onPluginBlocked).toHaveBeenCalledExactlyOnceWith(
      "plugin-a",
      ErrorCode.PLUGIN_ACCESS_DENIED,
    );
    expect(onError).toHaveBeenCalledWith(ErrorCode.PLUGIN_ACCESS_DENIED);
  });

  it("官方会员结论不掩盖插件额度限流", async () => {
    mocks.netease.mockResolvedValue({
      available: false,
      errorCode: ErrorCode.NETEASE_VIP_REQUIRED,
    });
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "请求过于频繁，请稍后再试" });
    const onError = vi.fn();
    await resolveTrackSource(NETEASE_TRACK, { silent: true, onError });
    expect(onError).toHaveBeenCalledWith(ErrorCode.PLUGIN_RATE_LIMITED);
  });

  it("插件仅通用失败时保留官方单曲级结论", async () => {
    mocks.netease.mockResolvedValue({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginsList = [wyPlugin("plugin-a")];
    dispatchReject({ "plugin-a": "HTTP 500 Internal Server Error" });
    const onError = vi.fn();
    await resolveTrackSource(NETEASE_TRACK, { silent: true, onError });
    expect(onError).toHaveBeenCalledWith(ErrorCode.NETEASE_UNAVAILABLE);
  });
});

describe("每平台独立音质偏好", () => {
  /** 可用的咪咕 musicUrl 插件 */
  const MG_PLUGIN = {
    manifest: { id: "plugin-mg" },
    enabled: true,
    status: { state: "ready", sources: { mg: { actions: ["musicUrl"] } } },
  };
  const MIGU_TRACK: Track = {
    id: "mg-1",
    title: "test",
    source: "migu",
    artists: [],
    duration: 1000,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.pluginsList = [];
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
    };
  });

  it("网易母带偏好不影响咪咕：咪咕按自身缺省 HQ 实际请求", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://n/master.flac",
      isTrial: false,
      level: "jymaster",
    });
    const wy = await resolveTrackSource(
      { id: "1", title: "test", source: "netease", artists: [], duration: 1000 },
      { silent: true },
    );
    expect(wy?.provider).toBe("official");
    expect(mocks.netease.mock.calls[0]?.[1]).toBe("jymaster");
    // 咪咕无自身偏好：缺省 HQ 取链，请求不带网易母带档也不带网易的选择
    mocks.pluginsList = [MG_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({ url: "https://p/mg.flac", quality: "hq" });
    const mg = await resolveTrackSource(MIGU_TRACK, { silent: true });
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      source: "mg",
      quality: "hq",
    });
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).not.toHaveProperty("qualitySelection");
    expect(mg?.provider).toBe("plugin");
    expect(mg?.level).toBe("hq");
  });

  it("咪咕自身 hi-res 偏好按平台目录独立请求，与网易互不影响", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" }, migu: { level: "hi-res" } };
    mocks.pluginsList = [MG_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/mg-hires.flac",
      quality: "hi-res",
    });
    const res = await resolveTrackSource(MIGU_TRACK, { silent: true });
    expect(mocks.pluginResolveUrl.mock.calls[0]?.[0]).toMatchObject({
      source: "mg",
      quality: "hi-res",
    });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("hi-res");
    expect(mocks.netease).not.toHaveBeenCalled();
  });
});

describe("本地库优先匹配", () => {
  const NETEASE_TRACK: Track = {
    id: "1",
    title: "test",
    source: "netease",
    artists: [],
    duration: 1000,
  };
  /** 本地库返回的低码率同名曲目 */
  const LOCAL_TRACK: Track = {
    id: "local-1",
    title: "同名本地曲",
    source: "local",
    artists: [],
    duration: 1000,
    path: "C:/music/same-song.mp3",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.qualityByPlatform = {};
    mocks.findLocalPlaybackTrack.mockReset().mockResolvedValue(null);
    mocks.lookup.mockReset().mockResolvedValue(null);
    mocks.cacheLookup.mockReset().mockResolvedValue(null);
    mocks.settings.system.cache.songCache.enabled = false;
    (window as unknown as { api: unknown }).api = {
      plugins: { resolveUrl: mocks.pluginResolveUrl },
      download: { lookup: mocks.lookup },
      cache: { song: { lookup: mocks.cacheLookup } },
    };
  });

  it("本地低码率文件命中时直接采用，零官方与插件请求并保留 localTrack 元数据", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.findLocalPlaybackTrack.mockResolvedValueOnce(LOCAL_TRACK);
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true });
    expect(res).toEqual({
      source: "C:/music/same-song.mp3",
      fromCache: false,
      provider: "local",
      localTrack: LOCAL_TRACK,
      playbackSource: { provider: "local" },
    });
    expect(mocks.netease).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(res?.cacheRequest).toBeUndefined();
    expect(res?.qualitySelection).toBeUndefined();
    expect(res?.qualityProvenance).toBeUndefined();
  });

  it("CUE 分轨命中时优先使用 cueAudioPath 并保留曲目元数据", async () => {
    const cueTrack: Track = {
      ...LOCAL_TRACK,
      path: "C:/music/wrong-name.mp3",
      cueAudioPath: "C:/music/full.flac",
      cuePath: "C:/music/full.cue",
      cueStartMs: 12_000,
    };
    mocks.findLocalPlaybackTrack.mockResolvedValueOnce(cueTrack);
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true });
    expect(res?.source).toBe("C:/music/full.flac");
    expect(res?.localTrack).toBe(cueTrack);
  });

  it("本地命中优先于已下载文件", async () => {
    mocks.findLocalPlaybackTrack.mockResolvedValueOnce(LOCAL_TRACK);
    mocks.lookup.mockResolvedValueOnce("C:/downloads/song.flac");
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true });
    expect(res?.provider).toBe("local");
    expect(mocks.lookup).not.toHaveBeenCalled();
  });

  it("skipLocalMatch 强制走在线解析，不消费本地命中", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.findLocalPlaybackTrack.mockResolvedValueOnce(LOCAL_TRACK);
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    mocks.pluginsList = [WY_PLUGIN];
    mocks.pluginResolveUrl.mockResolvedValueOnce({
      url: "https://p/master.flac",
      quality: "jymaster",
    });
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true, skipLocalMatch: true });
    expect(res?.provider).toBe("plugin");
    expect(res?.level).toBe("jymaster");
    expect(res?.localTrack).toBeUndefined();
    expect(mocks.netease).toHaveBeenCalledOnce();
    expect(mocks.findLocalPlaybackTrack).not.toHaveBeenCalled();
  });

  it("本地匹配读取失败时继续在线解析", async () => {
    mocks.findLocalPlaybackTrack.mockRejectedValueOnce(new Error("library closed"));
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://music/song",
      isTrial: false,
    });
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true });
    expect(res?.provider).toBe("official");
    expect(mocks.netease).toHaveBeenCalledOnce();
  });

  it("等待本地匹配期间已切歌则静默放弃，零官方与插件请求", async () => {
    let resolveLocal: (track: Track | null) => void = () => {};
    mocks.findLocalPlaybackTrack.mockReturnValueOnce(
      new Promise<Track | null>((resolve) => {
        resolveLocal = resolve;
      }),
    );
    let shouldContinue = true;
    const pending = resolveTrackSource(NETEASE_TRACK, {
      silent: true,
      shouldContinue: () => shouldContinue,
    });
    shouldContinue = false;
    resolveLocal(LOCAL_TRACK);
    expect(await pending).toBeNull();
    expect(mocks.netease).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("开始时 shouldContinue 为 false 即放弃，不查询本地库", async () => {
    const res = await resolveTrackSource(NETEASE_TRACK, {
      silent: true,
      shouldContinue: () => false,
    });
    expect(res).toBeNull();
    expect(mocks.findLocalPlaybackTrack).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("onlyLocalMatch 本地未命中时返回 null 且零任何来源请求", async () => {
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true, onlyLocalMatch: true });
    expect(res).toBeNull();
    expect(mocks.findLocalPlaybackTrack).toHaveBeenCalledOnce();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });

  it("onlyLocalMatch 本地命中即返回，零插件请求", async () => {
    mocks.qualityByPlatform = { netease: { level: "jymaster" } };
    mocks.findLocalPlaybackTrack.mockResolvedValueOnce(LOCAL_TRACK);
    const res = await resolveTrackSource(NETEASE_TRACK, { silent: true, onlyLocalMatch: true });
    expect(res?.provider).toBe("local");
    expect(res?.localTrack).toBe(LOCAL_TRACK);
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
    expect(mocks.pluginResolveUrl).not.toHaveBeenCalled();
  });
});
