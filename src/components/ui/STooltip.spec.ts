/* eslint-disable vue/one-component-per-file -- reka 替身组件集中声明在本文件内，属测试脚手架而非业务组件 */
import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, withDirectives } from "vue";
import { vTooltip } from "@/directives/tooltip";
import STooltip from "./STooltip.vue";

// 测试结束自动卸载全部挂载实例，保证互斥计数正确释放
enableAutoUnmount(afterEach);

/**
 * TooltipProvider 替身：暴露 delayDuration 供断言默认延迟
 */
const TooltipProviderStub = defineComponent({
  props: { delayDuration: { type: Number, default: undefined } },
  template: `<div data-test="provider" :data-delay="delayDuration"><slot /></div>`,
});

/**
 * TooltipTrigger 替身：直接渲染触发内容
 */
const TooltipTriggerStub = defineComponent({
  template: `<div data-test="trigger"><slot /></div>`,
});

/**
 * TooltipPortal 替身：不传送，就地渲染
 */
const TooltipPortalStub = defineComponent({
  template: `<div data-test="portal"><slot /></div>`,
});

/**
 * TooltipContent 替身：透传父级 class 便于断言共享皮肤类
 */
const TooltipContentStub = defineComponent({
  template: `<div data-test="content"><slot /></div>`,
});

/**
 * TooltipRoot 替身：mounted 时模拟打开，点击模拟关闭
 */
const TooltipRootStub = defineComponent({
  props: { disabled: { type: Boolean, default: false } },
  emits: ["update:open"],
  mounted() {
    if (!this.disabled) this.$emit("update:open", true);
  },
  template: `<div data-test="root" @click="$emit('update:open', false)"><slot /></div>`,
});

const mountTooltip = (content = "组件提示") =>
  mount(STooltip, {
    props: { content },
    global: {
      directives: { tooltip: vTooltip },
      components: {
        TooltipProvider: TooltipProviderStub,
        TooltipRoot: TooltipRootStub,
        TooltipTrigger: TooltipTriggerStub,
        TooltipPortal: TooltipPortalStub,
        TooltipContent: TooltipContentStub,
      },
    },
  });

const mountHost = () => {
  const Host = defineComponent({
    render() {
      return withDirectives(h("div", { class: "tip-host" }, "t"), [[vTooltip, "指令提示"]]);
    },
  });
  return mount(Host, {
    attachTo: document.body,
    global: { directives: { tooltip: vTooltip } },
  });
};

const layerVisible = (): boolean =>
  document.getElementById("s-tooltip-layer")?.classList.contains("s-tooltip--visible") ?? false;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
});

afterEach(() => {
  document.getElementById("s-tooltip-layer")?.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("STooltip 共享视觉与互斥", () => {
  it("默认延迟 300ms，内容沿用共享皮肤类", () => {
    const wrapper = mountTooltip();
    const provider = wrapper.find('[data-test="provider"]');
    expect(provider.attributes("data-delay")).toBe("300");
    const content = wrapper.find('[data-test="content"]');
    expect(content.classes()).toContain("s-tooltip");
    expect(content.text()).toBe("组件提示");
  });

  it("显式 delay 覆盖默认值", () => {
    const wrapper = mount(STooltip, {
      props: { content: "x", delay: 120 },
      global: {
        directives: { tooltip: vTooltip },
        components: {
          TooltipProvider: TooltipProviderStub,
          TooltipRoot: TooltipRootStub,
          TooltipTrigger: TooltipTriggerStub,
          TooltipPortal: TooltipPortalStub,
          TooltipContent: TooltipContentStub,
        },
      },
    });
    expect(wrapper.find('[data-test="provider"]').attributes("data-delay")).toBe("120");
  });

  it("组件浮层打开时抑制共享指令浮层，关闭后恢复", async () => {
    const tooltip = mountTooltip();
    // Root 替身 mounted 即派发 open，抑制应已生效
    const host = mountHost();
    await host.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(layerVisible()).toBe(false);

    // Root 替身点击模拟关闭浮层
    await tooltip.find('[data-test="root"]').trigger("click");
    vi.advanceTimersByTime(300);
    await host.trigger("mouseenter");
    vi.advanceTimersByTime(300);
    expect(layerVisible()).toBe(true);
    expect(host.element.getAttribute("aria-describedby")).toContain("s-tooltip-layer");
  });
});
