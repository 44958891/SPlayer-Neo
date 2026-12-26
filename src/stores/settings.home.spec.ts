import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import piniaPluginPersistedstate from "pinia-plugin-persistedstate";
import { createApp, nextTick } from "vue";

/** 持久化回归反复创建应用容器，复用同一个空根组件 */
const PersistedSettingsRoot = { render: () => null };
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
 * 以持久化插件建 pinia，并在 hydrate 前写入存档
 * 插件仅经 app.use 安装时才从待装队列刷入 pinia._p，与应用启动路径一致地挂载到空 app 上
 * @param stored - 预置的存档对象
 */
const setupWithStorage = (stored: Record<string, unknown>): void => {
  localStorage.clear();
  localStorage.setItem("settings", JSON.stringify(stored));
  const pinia = createPinia();
  pinia.use(piniaPluginPersistedstate);
  createApp(PersistedSettingsRoot).use(pinia);
  setActivePinia(pinia);
};

/** 模拟重启：不清 storage，新建 pinia + app 重新 hydrate */
const revive = (): ReturnType<typeof useSettingsStore> => {
  const pinia = createPinia();
  pinia.use(piniaPluginPersistedstate);
  createApp(PersistedSettingsRoot).use(pinia);
  setActivePinia(pinia);
  return useSettingsStore();
};

describe("settings store 首页发现风格持久化", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("合法风格随存档恢复，重启后原样保留", async () => {
    setupWithStorage({});
    const settings = useSettingsStore();
    expect(settings.home.discoveryGenre).toBe("all");
    settings.home.discoveryGenre = "jazz";
    await nextTick();
    const persisted = JSON.parse(localStorage.getItem("settings") ?? "{}") as {
      home?: { discoveryGenre?: unknown };
    };
    expect(persisted.home?.discoveryGenre).toBe("jazz");
    expect(revive().home.discoveryGenre).toBe("jazz");
  });

  it("非法持久值回退全部，且 home 对象结构不被破坏", () => {
    setupWithStorage({ home: { discoveryGenre: "soda" } });
    const settings = useSettingsStore();
    expect(settings.home.discoveryGenre).toBe("all");
    // 非字符串与未知 key 同样回退
    localStorage.setItem("settings", JSON.stringify({ home: { discoveryGenre: 42 } }));
    expect(revive().home.discoveryGenre).toBe("all");
  });

  it("存档 home 为 null 时回退默认对象，可继续正常写入并持久化", async () => {
    setupWithStorage({ home: null });
    const settings = useSettingsStore();
    expect(settings.home).toEqual({ discoveryGenre: "all" });
    settings.home.discoveryGenre = "rock";
    await nextTick();
    const persisted = JSON.parse(localStorage.getItem("settings") ?? "{}") as {
      home?: { discoveryGenre?: unknown };
    };
    expect(persisted.home?.discoveryGenre).toBe("rock");
    expect(revive().home.discoveryGenre).toBe("rock");
  });
});
