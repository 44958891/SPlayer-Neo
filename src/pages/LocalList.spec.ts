import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, KeepAlive, type Component } from "vue";
import { createPinia } from "pinia";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { createI18n } from "vue-i18n";
import { beforeEach, describe, expect, it, vi } from "vitest";
import zhCN from "@/i18n/locales/zh-CN.json";
import { useLibraryStore } from "@/stores/library";
import LocalList from "./LocalList.vue";

const api = vi.hoisted(() => ({ artists: vi.fn(), albums: vi.fn(), refresh: vi.fn() }));
vi.mock("@/stores/library", async () => {
  const { defineStore } = await import("pinia");
  return {
    useLibraryStore: defineStore("local-list-test", {
      state: () => ({ tracks: [] as unknown[], artistAvatars: {} }),
      actions: {
        getArtistList: () => api.artists(),
        getAlbumList: () => api.albums(),
        getArtistAvatarRecord: () => undefined,
      },
    }),
  };
});
vi.mock("@/services/artistAvatarResolver", () => ({
  cancelQueue: vi.fn(),
  enqueueMissing: vi.fn(),
  lookupRecords: vi.fn().mockResolvedValue({}),
  prioritizeVisible: vi.fn(),
  refreshRecord: api.refresh,
  setLocked: vi.fn(),
}));
vi.mock("@/composables/useToast", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/utils/navigate", () => ({ navigateToAlbum: vi.fn(), navigateToArtist: vi.fn() }));
vi.mock("@/components/list/CoverList.vue", () => ({
  default: {
    name: "CoverList",
    props: ["items"],
    template: '<div class="covers">{{ items.map(i => i.title).join("|") }}</div>',
  },
}));
vi.mock("@/components/library/ArtistAvatarDialog.vue", () => ({
  default: { template: "<div />" },
}));

beforeEach(() => {
  vi.clearAllMocks();
  api.artists.mockResolvedValue([{ name: "旧歌手", trackCount: 1 }]);
  api.albums.mockResolvedValue([{ name: "旧专辑", trackCount: 1 }]);
});

describe("本地聚合列表刷新", () => {
  for (const mode of ["artist", "album"] as const) {
    it(`${mode} 在曲库变化和缓存回页后更新列表`, async () => {
      const pinia = createPinia();
      const other = defineComponent({ render: () => h("div", "other") });
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: "/", component: other },
          { path: "/list", name: `${mode}-list`, component: LocalList },
        ],
      });
      await router.push("/");
      await router.isReady();
      const host = defineComponent({
        render: () =>
          h(
            RouterView,
            {},
            {
              default: ({ Component: page }: { Component: Component }) =>
                h(KeepAlive, {}, { default: () => h(page) }),
            },
          ),
      });
      const wrapper = mount(host, {
        global: {
          plugins: [
            pinia,
            router,
            createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } }),
          ],
          stubs: {
            SInput: {
              name: "SInput",
              props: ["modelValue"],
              emits: ["update:modelValue"],
              template: "<input />",
            },
            SSelect: true,
            SDropdownMenu: true,
            SButton: true,
            SContextMenu: {
              name: "SContextMenu",
              props: ["items"],
              template: "<div><slot /></div>",
            },
          },
        },
      });
      await router.push("/list");
      await flushPromises();
      const getter = mode === "artist" ? api.artists : api.albums;
      expect(wrapper.get(".covers").text()).toContain(mode === "artist" ? "旧歌手" : "旧专辑");
      if (mode === "artist") {
        const covers = wrapper.findComponent({ name: "CoverList" });
        const menu = wrapper.findComponent({ name: "SContextMenu" });
        covers.vm.$emit("contextmenu", { id: "Tank", title: "Tank" });
        await flushPromises();
        expect(menu.props("items").map((item: { key: string }) => item.key)).toEqual([
          "refresh",
          "change",
          "lock",
        ]);
        menu.vm.$emit("select", "refresh");
        await flushPromises();
        expect(api.refresh).toHaveBeenCalledWith("Tank");
      }
      {
        const search = wrapper.findComponent({ name: "SInput" });
        const calls = getter.mock.calls.length;
        search.vm.$emit("update:modelValue", "不存在");
        await flushPromises();
        expect(wrapper.find(".covers").exists()).toBe(false);
        expect(wrapper.findComponent({ name: "SInput" }).exists()).toBe(true);
        expect(getter.mock.calls.length).toBe(calls);
        search.vm.$emit("update:modelValue", mode === "artist" ? "旧歌手" : "旧专辑");
        await flushPromises();
        expect(wrapper.get(".covers").text()).toBe(mode === "artist" ? "旧歌手" : "旧专辑");
        search.vm.$emit("update:modelValue", "");
        await flushPromises();
      }
      getter.mockResolvedValue([{ name: "更新后", trackCount: 2 }]);
      useLibraryStore(pinia).tracks = [{}] as never[];
      await flushPromises();
      expect(wrapper.get(".covers").text()).toBe("更新后");
      await router.push("/");
      getter.mockResolvedValue([]);
      await router.push("/list");
      await flushPromises();
      expect(wrapper.find(".covers").exists()).toBe(false);
      expect(wrapper.text()).toContain("暂无本地内容");
      wrapper.unmount();
    });
  }
});
