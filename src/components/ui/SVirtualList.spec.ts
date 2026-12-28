import { describe, expect, it, vi, beforeEach } from "vitest";
import { nextTick } from "vue";
import { mount } from "@vue/test-utils";
import SVirtualList from "./SVirtualList.vue";

// happy-dom 可能缺少 ResizeObserver，补齐 mock 实现避免 useElementSize 崩溃
if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
    ResizeObserverStub as unknown as typeof ResizeObserver;
}

interface TestItem {
  id: string;
}

/** 构造列表数据 */
const makeItems = (count: number): TestItem[] =>
  Array.from({ length: count }, (_, index) => ({ id: `item-${index}` }));

const mountList = (items: TestItem[], props: Record<string, unknown> = {}, stickySlot = false) =>
  mount(SVirtualList<TestItem>, {
    props: {
      items,
      itemHeight: 88,
      itemFixed: false,
      ...props,
    },
    slots: {
      // 行高固定 88px，与回退测量路径的估算高度一致，避免 debounce 测量引入抖动
      default: `<template #default="{ item }"><div class="row" style="height: 88px">{{ item.id }}</div></template>`,
      ...(stickySlot ? { sticky: `<div data-testid="sticky">sticky-band</div>` } : {}),
    },
  });

/** 断言默认插槽真实渲染了歌曲行 DOM */
const expectRowsRendered = (wrapper: ReturnType<typeof mountList>, count: number) => {
  const rows = wrapper.findAll(".row");
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThanOrEqual(count);
  expect(rows[0].text()).toBe("item-0");
};

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("SVirtualList 精确高度模式", () => {
  it("使用 exactItemHeights 计算总高度与项顶部偏移", async () => {
    const wrapper = mountList(makeItems(5), {
      exactItemHeights: [124, 88, 88, 124, 88],
    });
    await nextTick();
    const vm = wrapper.vm as unknown as {
      getItemTop: (index: number) => number;
    };
    expect(wrapper.find('div[style*="height: 512px"]').exists()).toBe(true);
    expectRowsRendered(wrapper, 5);
    expect(vm.getItemTop(0)).toBe(0);
    expect(vm.getItemTop(1)).toBe(124);
    expect(vm.getItemTop(3)).toBe(300);
    wrapper.unmount();
  });

  it("exactItemHeights 长度不符时回退定高路径", async () => {
    const wrapper = mountList(makeItems(3), {
      exactItemHeights: [124],
    });
    await nextTick();
    expect(wrapper.find('div[style*="height: 264px"]').exists()).toBe(true);
    expectRowsRendered(wrapper, 3);
    const vm = wrapper.vm as unknown as { getItemTop: (index: number) => number };
    expect(vm.getItemTop(2)).toBe(176);
    wrapper.unmount();
  });

  it("exactItemHeights 变更后重算总高度", async () => {
    const wrapper = mountList(makeItems(3), {
      exactItemHeights: [124, 88, 88],
    });
    await nextTick();
    expect(wrapper.find('div[style*="height: 300px"]').exists()).toBe(true);
    expectRowsRendered(wrapper, 3);
    await wrapper.setProps({ exactItemHeights: [124, 88, 150] });
    await nextTick();
    expect(wrapper.find('div[style*="height: 362px"]').exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("SVirtualList 吸顶层", () => {
  it("sticky slot 渲染在滚动容器外的绝对定位 overlay 内", () => {
    const wrapper = mountList(makeItems(3), {}, true);
    const sticky = wrapper.find('[data-testid="sticky"]');
    expect(sticky.exists()).toBe(true);
    const overlayClasses = sticky.element.parentElement?.className ?? "";
    expect(overlayClasses).toContain("pointer-events-none");
    expect(overlayClasses).toContain("absolute");
    // 吸顶层在滚动容器（overflow-y-auto）之外
    expect(sticky.element.closest(".overflow-y-auto")).toBeNull();
    expectRowsRendered(wrapper, 3);
    wrapper.unmount();
  });

  it("未提供 sticky slot 时不渲染 overlay", () => {
    const wrapper = mountList(makeItems(2));
    expect(wrapper.find(".pointer-events-none.absolute").exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("SVirtualList 滚动", () => {
  it("真实滚动容器触发 scroll 后同步滚动位置并向外 emit", async () => {
    const wrapper = mountList(makeItems(10));
    const container = wrapper.find(".overflow-y-auto");
    (container.element as HTMLElement).scrollTop = 212;
    await container.trigger("scroll");
    // 滚动处理经 requestAnimationFrame 节流，等待一帧
    await new Promise((resolve) => setTimeout(resolve, 30));
    const vm = wrapper.vm as unknown as { getScrollTop: () => number };
    expect(vm.getScrollTop()).toBe(212);
    expect(wrapper.emitted("scroll")).toHaveLength(1);
    wrapper.unmount();
  });
});
