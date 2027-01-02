import { mount } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { describe, expect, it, vi } from "vitest";
import CoverCard from "./CoverCard.vue";

describe("封面卡片右键事件", () => {
  it("通知歌手选择并将原生事件传递给外层菜单触发器", async () => {
    const open = vi.fn();
    const select = vi.fn();
    const host = defineComponent({
      render: () =>
        h("div", { onContextmenu: open }, [
          h(CoverCard, {
            item: { id: "tank", title: "Tank", trackCount: 3 },
            type: "artist",
            onContextmenu: select,
          }),
        ]),
    });
    const wrapper = mount(host, { global: { stubs: { SImg: true } } });
    await wrapper.findComponent(CoverCard).trigger("contextmenu");
    expect(select).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(select.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0]);
    wrapper.unmount();
  });
});
