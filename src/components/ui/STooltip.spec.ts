import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import type { VNode } from "vue";
import STooltip from "./STooltip.vue";

/** 断言文档与组件树中不存在任何提示层与 tooltip 角色 */
const expectNoLayer = (wrapper: { element: Element }): void => {
  expect(document.getElementById("s-tooltip-layer")).toBeNull();
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
  expect(wrapper.element.querySelector('[role="tooltip"]')).toBeNull();
};

/** mountTooltip 可接收的属性，content 必填 */
type TooltipProps = {
  content: string;
  side?: string;
  align?: string;
  sideOffset?: number;
  delay?: number;
  disabled?: boolean;
};

/**
 * 挂载 STooltip，默认插槽为无名图标按钮
 * @param props - 组件属性
 * @param slot - 默认插槽渲染函数
 */
const mountTooltip = (props: TooltipProps, slot?: () => VNode | VNode[]) =>
  mount(STooltip, {
    props,
    slots: {
      default:
        slot ??
        (() => h("button", { class: "trigger-btn" }, [h("span", { "aria-hidden": "true" })])),
    },
  });

beforeEach(() => {
  // 若实现残留任何延迟显示定时器，推进时间后必然出现提示层，以此证伪
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("STooltip 无浮层渲染", () => {
  it("只渲染插槽触发元素，hover/focus 均无提示层，点击照常触发", async () => {
    const onClick = vi.fn();
    const wrapper = mountTooltip({ content: "组件提示" }, () =>
      h("button", { class: "trigger-btn", onClick }, [h("span", { "aria-hidden": "true" })]),
    );
    const btn = wrapper.find("button.trigger-btn");
    expect(btn.exists()).toBe(true);
    await btn.trigger("mouseenter");
    await btn.trigger("focusin");
    vi.advanceTimersByTime(1000);
    expectNoLayer(wrapper);
    await btn.trigger("click");
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("触发元素结构与类名保持原样，无包裹节点", () => {
    const wrapper = mountTooltip({ content: "x" }, () =>
      h("div", { class: "custom-root other-class" }, "文本"),
    );
    const root = wrapper.find("div.custom-root");
    expect(root.exists()).toBe(true);
    expect(root.classes()).toEqual(["custom-root", "other-class"]);
    expect(root.text()).toBe("文本");
    expect(wrapper.element).toBe(root.element);
  });

  it("非单根插槽原样渲染，不挂名称指令", () => {
    const wrapper = mountTooltip({ content: "x" }, () => [h("span", "a"), h("span", "b")]);
    expect(wrapper.findAll("span")).toHaveLength(2);
    expect(wrapper.find("span").attributes("aria-label")).toBeUndefined();
    expectNoLayer(wrapper);
  });

  it("单根组件插槽的指令转发到组件根元素，无名图标触发器获得名称", () => {
    const IconTrigger = defineComponent({
      render() {
        return h("button", { class: "stub-btn" }, [h("span", { "aria-hidden": "true" })]);
      },
    });
    const wrapper = mountTooltip({ content: "组件提示" }, () => h(IconTrigger));
    expect(wrapper.find("button.stub-btn").attributes("aria-label")).toBe("组件提示");
    expectNoLayer(wrapper);
  });

  it("组件触发器自带显式 aria-label 时保持原值", () => {
    const IconTrigger = defineComponent({
      inheritAttrs: false,
      props: { label: String },
      render() {
        return h("button", { class: "stub-btn", "aria-label": this.label }, [
          h("span", { "aria-hidden": "true" }),
        ]);
      },
    });
    const wrapper = mountTooltip({ content: "组件提示" }, () =>
      h(IconTrigger, { label: "原有名称" }),
    );
    expect(wrapper.find("button.stub-btn").attributes("aria-label")).toBe("原有名称");
  });
});

describe("STooltip 可访问名称", () => {
  it("触发元素无可访问名称时以 content 补充 aria-label", () => {
    const wrapper = mountTooltip({ content: "组件提示" });
    expect(wrapper.find("button.trigger-btn").attributes("aria-label")).toBe("组件提示");
  });

  it("显式 aria-label 不被覆盖", () => {
    const wrapper = mountTooltip({ content: "组件提示" }, () =>
      h("button", { class: "trigger-btn", "aria-label": "原有名称" }),
    );
    expect(wrapper.find("button.trigger-btn").attributes("aria-label")).toBe("原有名称");
  });

  it("disabled 时不补充名称", () => {
    const wrapper = mountTooltip({ content: "x", disabled: true });
    expect(wrapper.find("button.trigger-btn").attributes("aria-label")).toBeUndefined();
  });

  it("content 更新即时刷新可访问名称", async () => {
    const wrapper = mountTooltip({ content: "旧名称" });
    const btn = wrapper.find("button.trigger-btn");
    expect(btn.attributes("aria-label")).toBe("旧名称");
    await wrapper.setProps({ content: "新名称" });
    expect(btn.attributes("aria-label")).toBe("新名称");
  });
});

describe("STooltip 历史参数兼容", () => {
  it("side / align / sideOffset / delay 仍可传入且不报错", () => {
    const wrapper = mountTooltip({
      content: "x",
      side: "bottom",
      align: "end",
      sideOffset: 16,
      delay: 120,
    });
    expect(wrapper.find("button.trigger-btn").exists()).toBe(true);
    expectNoLayer(wrapper);
  });
});
