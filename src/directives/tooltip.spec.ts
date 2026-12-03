/* eslint-disable vue/one-component-per-file -- 测试替身组件集中声明在本文件内，属测试脚手架而非业务组件 */
import { mount } from "@vue/test-utils";
import type { VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, withDirectives } from "vue";
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { vTooltip } from "./tooltip";
import SButton from "@/components/ui/SButton.vue";
import SDialog from "@/components/ui/SDialog.vue";

/** 共享浮层查询 */
const layer = () => document.getElementById("s-tooltip-layer");
/** 浮层是否处于可见态 */
const visible = (): boolean => layer()?.classList.contains("s-tooltip--visible") ?? false;

/**
 * 构造带 v-tooltip 的最简触发组件
 * @param value - 指令绑定值
 */
const TipHost = (value: () => unknown) =>
  defineComponent({
    render() {
      return withDirectives(h("div", { class: "tip-target" }, "target"), [[vTooltip, value()]]);
    },
  });

/** 挂载一个带提示的触发元素（attachTo 保证 isConnected，指令才会调度显示） */
const mountTip = (value: unknown): VueWrapper =>
  mount(
    TipHost(() => value),
    {
      attachTo: document.body,
    },
  );

let wrapper: VueWrapper | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  // 同步执行 RAF，保证淡入类名即时可断言
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.getElementById("s-tooltip-layer")?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("v-tooltip 显示与清理", () => {
  it("hover 后按默认 300ms 延迟显示，aria-describedby 同步挂载", async () => {
    wrapper = mountTip("提示文本");
    await wrapper.trigger("mouseenter");
    expect(layer()).toBeNull();
    vi.advanceTimersByTime(299);
    expect(layer()).toBeNull();
    vi.advanceTimersByTime(1);
    expect(visible()).toBe(true);
    expect(layer()?.textContent).toBe("提示文本");
    expect(wrapper.element.getAttribute("aria-describedby")).toContain("s-tooltip-layer");
  });

  it("leave 立即隐藏并清掉自己的 aria-describedby token", async () => {
    wrapper = mountTip("文本");
    wrapper.element.setAttribute("aria-describedby", "other-desc");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    await wrapper.trigger("mouseleave");
    expect(visible()).toBe(false);
    expect(wrapper.element.getAttribute("aria-describedby")).toBe("other-desc");
    vi.advanceTimersByTime(200);
    expect(layer()).toBeNull();
  });

  it("Esc / 窗口滚动 / 失焦都会立即收起", async () => {
    wrapper = mountTip("文本");
    const show = async () => {
      await wrapper!.trigger("mouseenter");
      vi.advanceTimersByTime(300);
    };

    await show();
    expect(visible()).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(visible()).toBe(false);

    await show();
    window.dispatchEvent(new Event("scroll"));
    expect(visible()).toBe(false);

    await show();
    window.dispatchEvent(new Event("blur"));
    expect(visible()).toBe(false);
  });

  it("按下收起后同目标不复现，移开重新进入才恢复", async () => {
    wrapper = mountTip("文本");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
    await wrapper.trigger("pointerdown");
    expect(visible()).toBe(false);
    vi.advanceTimersByTime(600);
    expect(visible()).toBe(false);
    await wrapper.trigger("mouseleave");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
  });

  it("真实 button 的 pointerdown 后紧随 focusin 保持抑制，按住期间不复现，移开再进入可显示", async () => {
    wrapper = mountTip("文本");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
    // 真实浏览器中 pointerdown 会立即聚焦按钮，此处复现 pointerdown → focusin 序列
    await wrapper.trigger("pointerdown");
    await wrapper.trigger("focusin");
    vi.advanceTimersByTime(600);
    expect(visible()).toBe(false);
    // 指针真正移开后重新进入，抑制解除并恢复显示
    await wrapper.trigger("mouseleave");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
  });

  it("键盘 focus 可正常显示（无 pointerPressed 时不抑制）", async () => {
    wrapper = mountTip("文本");
    await wrapper.trigger("focusin");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
    await wrapper.trigger("focusout");
    expect(visible()).toBe(false);
  });

  it("卸载时收起并摘出浮层", async () => {
    wrapper = mountTip("文本");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
    wrapper.unmount();
    wrapper = null;
    vi.advanceTimersByTime(200);
    expect(layer()).toBeNull();
  });
});

describe("v-tooltip 绑定值", () => {
  it("对象形式支持 placement 与自定义 delay", async () => {
    wrapper = mountTip({ content: "靠右", placement: "right", delay: 0 });
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(0);
    expect(visible()).toBe(true);
    expect(layer()?.dataset.placement).toBe("right");
  });

  it("falsy 与 disabled 不显示", async () => {
    const source = { value: undefined as unknown };
    wrapper = mount(
      TipHost(() => source.value),
      { attachTo: document.body },
    );
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(layer()).toBeNull();

    source.value = { content: "x", disabled: true };
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(layer()).toBeNull();
  });

  it("值更新即时刷新活动浮层，更新为禁用取消待显示", async () => {
    const tip = ref<string | undefined>("旧内容");
    wrapper = mount(
      TipHost(() => tip.value),
      { attachTo: document.body },
    );
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(layer()?.textContent).toBe("旧内容");

    tip.value = "新内容";
    await nextTick();
    expect(layer()?.textContent).toBe("新内容");

    await wrapper.trigger("mouseleave");
    await wrapper.trigger("mouseenter");
    tip.value = undefined;
    await nextTick();
    vi.advanceTimersByTime(300);
    expect(layer()).toBeNull();
  });
});

describe("v-tooltip 边缘避让", () => {
  it("上方无空间时翻转到下方", async () => {
    wrapper = mountTip("文本");
    vi.spyOn(wrapper.element, "getBoundingClientRect").mockReturnValue({
      top: 4,
      bottom: 24,
      left: 100,
      right: 140,
      width: 40,
      height: 20,
      x: 100,
      y: 4,
      toJSON: () => ({}),
    } as DOMRect);
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(layer()?.dataset.placement).toBe("bottom");
  });

  it("视口边缘钳制不出屏，两轴都收敛", async () => {
    wrapper = mountTip("很长的提示文本用于撑宽浮层测量");
    vi.spyOn(wrapper.element, "getBoundingClientRect").mockReturnValue({
      top: 700,
      bottom: 720,
      left: 0,
      right: 30,
      width: 30,
      height: 20,
      x: 0,
      y: 700,
      toJSON: () => ({}),
    } as DOMRect);
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    // happy-dom 浮层尺寸为零宽，断言坐标收敛在视口内
    expect(Number(layer()?.style.left.replace("px", ""))).toBeGreaterThanOrEqual(0);
    expect(Number(layer()?.style.top.replace("px", ""))).toBeGreaterThanOrEqual(0);
  });
});

describe("v-tooltip 与真实 SDialog 生命周期", () => {
  it("焦点提示在 open=false 后 400ms 内随内容卸载清理，body 无残留 tooltip", async () => {
    const Host = defineComponent({
      components: { SDialog, SButton },
      data: () => ({ open: true }),
      template: `
        <SDialog :open="open" title="演示" @update:open="open = $event">
          <button v-tooltip="'对话框内提示'" data-test="inner" class="inner-tip">内嵌按钮</button>
          <template #footer>
            <SButton data-test="close" @click="open = false">关闭</SButton>
          </template>
        </SDialog>
      `,
    });
    wrapper = mount(Host, {
      attachTo: document.body,
      global: {
        directives: { tooltip: vTooltip },
        components: {
          DialogRoot,
          DialogPortal,
          DialogOverlay,
          DialogContent,
          DialogTitle,
          DialogDescription,
          DialogClose,
        },
        stubs: { IconLucideX: { template: "<svg />" } },
      },
    });
    await nextTick();
    await nextTick();

    const btn = document.body.querySelector('[data-test="inner"]') as HTMLElement;
    const closeBtn = document.body.querySelector('[data-test="close"]') as HTMLElement;
    expect(btn).toBeTruthy();
    btn.focus();
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
    expect(btn.getAttribute("aria-describedby")).toContain("s-tooltip-layer");

    closeBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(visible()).toBe(false);
    closeBtn.dispatchEvent(new Event("click", { bubbles: true }));
    await nextTick();
    await nextTick();
    vi.advanceTimersByTime(400);
    expect(document.querySelectorAll('[role="tooltip"]').length).toBe(0);
    expect(btn.getAttribute("aria-describedby")).toBeNull();
  });
});

describe("v-tooltip 与组件浮层互斥", () => {
  it("组件浮层打开期间抑制指令浮层，关闭后恢复", async () => {
    const { holdComponentTooltip, releaseComponentTooltip } = await import("./tooltip");
    wrapper = mountTip("文本");

    await wrapper.trigger("mouseenter");
    holdComponentTooltip();
    vi.advanceTimersByTime(300);
    expect(layer()).toBeNull();

    releaseComponentTooltip();
    vi.advanceTimersByTime(300);
    expect(layer()).toBeNull();

    await wrapper.trigger("mouseleave");
    await wrapper.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(visible()).toBe(true);
  });
});

describe("v-tooltip 原生 title", () => {
  it("挂载时移除残留原生 title，避免双重提示", () => {
    const Host = defineComponent({
      render() {
        return withDirectives(h("div", { class: "tip-target", title: "原生提示" }), [
          [vTooltip, "文本"],
        ]);
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    expect(wrapper.element.hasAttribute("title")).toBe(false);
  });
});
