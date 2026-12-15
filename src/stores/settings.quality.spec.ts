import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import piniaPluginPersistedstate from "pinia-plugin-persistedstate";
import { createApp, nextTick } from "vue";

/** 持久化回归反复创建应用容器，复用同一个空根组件 */
const PersistedSettingsRoot = { render: () => null };
import { getPlaybackQualityPreference } from "@shared/utils/playbackQualityPreferences";
import { useSettingsStore } from "./settings";

/** settings store 初始化会订阅窗口 IPC 并拉取开关状态，测试环境补最小桩件 */
const noop = (): void => undefined;
Object.assign(window, {
  api: {
    desktopLyric: { onConfigChange: vi.fn(() => noop) },
    dynamicIsland: { onConfigChange: vi.fn(() => noop) },
    window: {
      onDesktopLyricVisibilityChange: vi.fn(() => noop),
      onDynamicIslandVisibilityChange: vi.fn(() => noop),
      onTaskbarLyricVisibilityChange: vi.fn(() => noop),
      isDesktopLyricOpen: vi.fn(() => Promise.resolve(false)),
      isDynamicIslandOpen: vi.fn(() => Promise.resolve(false)),
      isTaskbarLyricOpen: vi.fn(() => Promise.resolve(false)),
    },
    config: { getAll: vi.fn(() => Promise.resolve({})), set: vi.fn(() => Promise.resolve()) },
  },
});

/**
 * 以持久化插件建 pinia，并在 hydrate 前写入旧版存档
 * 插件仅经 app.use 安装时才从待装队列刷入 pinia._p（无 app 的裸 pinia 不生效），
 * 与应用启动路径一致地挂载到空 app 上
 */
const setupWithStorage = (player: Record<string, unknown>): void => {
  localStorage.clear();
  localStorage.setItem("settings", JSON.stringify({ player }));
  const pinia = createPinia();
  pinia.use(piniaPluginPersistedstate);
  createApp(PersistedSettingsRoot).use(pinia);
  setActivePinia(pinia);
};

describe("settings store 各平台播放音质迁移", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("旧全局 songQualitySelection 只迁入归属平台，旧全局字段删除", () => {
    setupWithStorage({ songLevel: "lossless", songQualitySelection: "netease:jymaster" });
    const settings = useSettingsStore();
    expect(settings.player.qualityByPlatform).toEqual({
      netease: { level: "jymaster", selection: "netease:jymaster" },
    });
    const legacy = settings.player as unknown as Record<string, unknown>;
    expect(legacy.songLevel).toBeUndefined();
    expect(legacy.songQualitySelection).toBeUndefined();
    // 未配置平台读 HQ 缺省；本地来源不消费任何平台偏好
    expect(getPlaybackQualityPreference(settings.player, "kuwo")).toEqual({ level: "hq" });
    expect(getPlaybackQualityPreference(settings.player, "local")).toEqual({ level: "hq" });
  });

  it("已存 qualityByPlatform 条目优先，旧全局不覆盖；旧别名随迁移升级", () => {
    setupWithStorage({
      songQualitySelection: "qqmusic:jymaster",
      qualityByPlatform: { netease: { level: "lossless", selection: "netease:lossless" } },
    });
    const settings = useSettingsStore();
    expect(settings.player.qualityByPlatform).toEqual({
      netease: { level: "lossless", selection: "netease:lossless" },
      qqmusic: { level: "jymaster", selection: "qqmusic:master" },
    });
  });

  it("无旧具体选择时不迁移任何平台，默认 qualityByPlatform 为空对象", () => {
    setupWithStorage({ songLevel: "hi-res" });
    const settings = useSettingsStore();
    expect(settings.player.qualityByPlatform).toEqual({});
    expect(getPlaybackQualityPreference(settings.player, "netease")).toEqual({ level: "hq" });
    expect(getPlaybackQualityPreference(settings.player, "plugin")).toEqual({ level: "hq" });
  });

  it("非法条目与跨平台选择清除，退休同平台选择保留供显式失败", () => {
    setupWithStorage({
      qualityByPlatform: {
        kuwo: { level: "sky", selection: "netease:sky" },
        migu: { level: "hi-res", selection: "migu:migu-master" },
        qqmusic: { level: "nope" },
      },
    });
    const settings = useSettingsStore();
    expect(settings.player.qualityByPlatform).toEqual({
      migu: { level: "hq", selection: "migu:migu-master" },
    });
    expect(getPlaybackQualityPreference(settings.player, "migu")).toEqual({
      level: "hq",
      selection: "migu:migu-master",
    });
  });

  it("写当前平台独立偏好互不影响其他平台", () => {
    setupWithStorage({
      qualityByPlatform: { netease: { level: "hi-res", selection: "netease:hires" } },
    });
    const settings = useSettingsStore();
    settings.player.qualityByPlatform.kuwo = { level: "lossless", selection: "kuwo:flac" };
    expect(getPlaybackQualityPreference(settings.player, "kuwo")).toEqual({
      level: "lossless",
      selection: "kuwo:flac",
    });
    expect(getPlaybackQualityPreference(settings.player, "netease")).toEqual({
      level: "hi-res",
      selection: "netease:hires",
    });
  });

  it("重启后五平台播放音质原样恢复，写回不含旧全局字段", async () => {
    // 首次启动：插件随 app 安装后创建 store，写入五个平台各自的真实目录选择
    localStorage.clear();
    const pinia = createPinia();
    pinia.use(piniaPluginPersistedstate);
    createApp(PersistedSettingsRoot).use(pinia);
    setActivePinia(pinia);
    const settings = useSettingsStore();
    const fivePlatforms: typeof settings.player.qualityByPlatform = {
      netease: { level: "jymaster", selection: "netease:jymaster" },
      qqmusic: { level: "jymaster", selection: "qqmusic:master" },
      kugou: { level: "lossless", selection: "kugou:flac" },
      kuwo: { level: "lossless", selection: "kuwo:flac" },
      migu: { level: "lossless", selection: "migu:SQ" },
    };
    settings.player.qualityByPlatform = { ...fivePlatforms };
    await nextTick();

    // 持久化写回：只含 qualityByPlatform，无 songLevel/songQualitySelection 残留
    const persisted = JSON.parse(localStorage.getItem("settings") ?? "{}") as {
      player?: Record<string, unknown>;
    };
    expect(persisted.player?.qualityByPlatform).toEqual(fivePlatforms);
    expect(persisted.player?.songLevel).toBeUndefined();
    expect(persisted.player?.songQualitySelection).toBeUndefined();

    // 重启：不清 storage，新 pinia + app 重新 hydrate，五值原样恢复
    const revivedPinia = createPinia();
    revivedPinia.use(piniaPluginPersistedstate);
    createApp(PersistedSettingsRoot).use(revivedPinia);
    setActivePinia(revivedPinia);
    const revived = useSettingsStore();
    expect(revived.player.qualityByPlatform).toEqual(fivePlatforms);

    // 重启后改咪咕：网易配置保持不动
    revived.player.qualityByPlatform.migu = { level: "hq", selection: "migu:HQ" };
    expect(getPlaybackQualityPreference(revived.player, "migu")).toEqual({
      level: "hq",
      selection: "migu:HQ",
    });
    expect(getPlaybackQualityPreference(revived.player, "netease")).toEqual({
      level: "jymaster",
      selection: "netease:jymaster",
    });
  });
});
