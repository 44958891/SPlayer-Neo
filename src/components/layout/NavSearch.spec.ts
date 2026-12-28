import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, nextTick, reactive, ref } from "vue";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "vue-i18n";
import type { LibraryQuickSearchResult } from "@shared/types/library";
import zhCN from "@/i18n/locales/zh-CN.json";
import NavSearch from "./NavSearch.vue";

const mocks = vi.hoisted(() => ({
  routerPush: vi.fn(),
  routeRaw: { name: "home", query: {} } as { name: string; query: Record<string, string> },
  statusRaw: { searchOpen: true },
  dataRaw: { searchHistory: [] as string[] },
  addSearchHistory: vi.fn(),
  playNow: vi.fn(),
  navigateToArtist: vi.fn(),
  navigateToAlbum: vi.fn(),
  localResult: {
    tracks: [],
    albums: [],
    artists: [],
  } as LibraryQuickSearchResult,
}));

vi.mock("vue-router", () => ({
  useRoute: () => reactive(mocks.routeRaw),
  useRouter: () => ({ push: mocks.routerPush }),
}));

vi.mock("@/stores/status", () => ({ useStatusStore: () => reactive(mocks.statusRaw) }));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    system: { download: { enabled: true }, streaming: { enabled: true } },
  }),
}));

// 设置弹窗单例连带 schema→主题→material-color-utilities，测试环境无需真实 schema
vi.mock("@/settings/useSettingsDialog", () => ({
  useSettingsDialog: () => ({ show: vi.fn() }),
}));

vi.mock("@/stores/hotkey", () => ({
  useHotkeyStore: () => ({ bindings: {} }),
}));

vi.mock("@/stores/data", () => ({
  useDataStore: () => ({
    ...reactive(mocks.dataRaw),
    addSearchHistory: mocks.addSearchHistory,
    removeSearchHistory: vi.fn(),
    clearSearchHistory: vi.fn(),
  }),
}));

vi.mock("@/apis/search/hot", () => ({ getHotSearches: vi.fn().mockResolvedValue([]) }));

vi.mock("@/apis/search/suggest", () => ({
  getSearchSuggest: vi
    .fn()
    .mockResolvedValue({ songs: [], albums: [], artists: [], playlists: [] }),
}));

vi.mock("@/apis/song/netease", () => ({ songsByIds: vi.fn().mockResolvedValue([]) }));

vi.mock("@/utils/link", () => ({ parseMusicLink: vi.fn().mockReturnValue(null) }));

vi.mock("@/utils/navigate", () => ({
  navigateToAlbum: mocks.navigateToAlbum,
  navigateToArtist: mocks.navigateToArtist,
  navigateToPlaylist: vi.fn(),
}));

vi.mock("@/core/player", () => ({ playNow: mocks.playNow }));

vi.mock("@/composables/useLocalQuickSearch", () => ({
  useLocalQuickSearch: () => ({ localResult: ref(mocks.localResult) }),
}));

// 命令模式经 useSearchCommands 间接引入，模块顶层读取 window.api，需替换为静态平台标记
vi.mock("@/utils/config", () => ({ isMac: false, isWin: true }));

const SDialogStub = defineComponent({
  name: "SDialog",
  props: { open: { type: Boolean, default: false } },
  emits: ["update:open"],
  template: '<div class="sdialog-stub"><slot v-if="open"/></div>',
});

const NavSearchInputStub = defineComponent({
  name: "NavSearchInput",
  props: { modelValue: { type: String, default: "" } },
  emits: ["update:modelValue", "keydown", "search"],
  template: `<input class="nav-input-stub" :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" @keydown="$emit('keydown', $event)" />`,
});

const mountNav = () =>
  mount(NavSearch, {
    global: {
      plugins: [
        createI18n({
          legacy: false,
          locale: "zh-CN",
          messages: { "zh-CN": zhCN },
          missingWarn: false,
          fallbackWarn: false,
        }),
      ],
      stubs: {
        SDialog: SDialogStub,
        NavSearchInput: NavSearchInputStub,
        RecognitionDialog: true,
        SButton: true,
        STag: true,
        SDivider: true,
        IconLucideSearch: true,
        IconLucideZap: true,
        IconLucideArrowRight: true,
        IconLucideMusic: true,
        IconLucideUser: true,
        IconLucideDisc: true,
        IconLucideListMusic: true,
        IconLucideHistory: true,
        IconLucideTrash2: true,
        IconLucideFlame: true,
        IconLucideAudioWaveform: true,
      },
    },
  });

const localTrack = {
  id: "t1",
  source: "local" as const,
  path: "C:\\m\\a.flac",
  title: "本地之歌",
  artists: [{ id: "a", name: "本地歌手" }],
  duration: 1000,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.playNow.mockResolvedValue(undefined);
  mocks.statusRaw.searchOpen = true;
  mocks.dataRaw.searchHistory = [];
  mocks.localResult.tracks = [];
  mocks.localResult.albums = [];
  mocks.localResult.artists = [];
  window.ResizeObserver ??= class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  } as unknown as typeof ResizeObserver;
});

describe("NavSearch 顶栏搜索窗", () => {
  it("键盘 Enter 无高亮时提交关键词并跳转搜索页", async () => {
    const wrapper = mountNav();
    await flushPromises();
    const input = wrapper.find("input.nav-input-stub");
    await input.setValue("周杰");
    await nextTick();
    await input.trigger("keydown", { key: "Enter" });
    await nextTick();

    expect(mocks.addSearchHistory).toHaveBeenCalledWith("周杰");
    expect(mocks.routerPush).toHaveBeenCalledWith(
      expect.objectContaining({ name: "search", query: expect.objectContaining({ q: "周杰" }) }),
    );
    expect(mocks.statusRaw.searchOpen).toBe(false);
  });

  it("本地歌曲条目走本地播放并关闭弹窗", async () => {
    mocks.localResult.tracks = [localTrack];
    const wrapper = mountNav();
    await flushPromises();
    await wrapper.find("input.nav-input-stub").setValue("本地");
    await nextTick();

    const row = wrapper.find('[data-search-id="song-local-song-t1"]');
    expect(row.exists()).toBe(true);
    expect(row.text()).toContain("本地之歌");
    expect(row.text()).toContain("本地");
    await row.trigger("click");
    await nextTick();

    expect(mocks.playNow).toHaveBeenCalledWith(localTrack);
    expect(mocks.addSearchHistory).toHaveBeenCalledWith("本地");
    expect(mocks.statusRaw.searchOpen).toBe(false);
    expect(mocks.navigateToArtist).not.toHaveBeenCalled();
  });

  it("本地歌手条目走歌手页路由", async () => {
    mocks.localResult.artists = [{ name: "本地歌手", trackCount: 3 }];
    const wrapper = mountNav();
    await flushPromises();
    await wrapper.find("input.nav-input-stub").setValue("本地");
    await nextTick();

    await wrapper.find('[data-search-id="artist-local-artist-本地歌手"]').trigger("click");
    await nextTick();

    expect(mocks.navigateToArtist).toHaveBeenCalledWith("本地歌手");
    expect(mocks.playNow).not.toHaveBeenCalled();
  });

  it("本地专辑条目走专辑页路由", async () => {
    mocks.localResult.albums = [{ name: "本地专辑", artist: "本地歌手", trackCount: 3 }];
    const wrapper = mountNav();
    await flushPromises();
    await wrapper.find("input.nav-input-stub").setValue("本地");
    await nextTick();

    await wrapper.find('[data-search-id="album-local-album-本地专辑"]').trigger("click");
    await nextTick();

    expect(mocks.navigateToAlbum).toHaveBeenCalledWith("本地专辑");
    expect(mocks.playNow).not.toHaveBeenCalled();
  });
});
