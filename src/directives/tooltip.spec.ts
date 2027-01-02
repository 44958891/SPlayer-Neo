import { mount } from "@vue/test-utils";
import type { VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref, withDirectives } from "vue";
import type { VNode } from "vue";
import { vTooltip } from "./tooltip";

/**
 * 构造带 v-tooltip 的最简触发组件
 * @param value - 指令绑定值
 * @param attrs - 附加属性
 * @param children - 子节点内容，默认带可见文本
 */
const TipHost = (
  value: () => unknown,
  attrs: Record<string, unknown> = {},
  children: string | VNode = "target",
) =>
  defineComponent({
    render() {
      return withDirectives(h("div", { class: "tip-target", ...attrs }, children), [
        [vTooltip, value()],
      ]);
    },
  });

let wrapper: VueWrapper | null = null;

/** 断言文档中不存在任何提示层与 tooltip 角色 */
const expectNoLayer = (): void => {
  expect(document.getElementById("s-tooltip-layer")).toBeNull();
  expect(document.querySelectorAll('[role="tooltip"]')).toHaveLength(0);
};

beforeEach(() => {
  // 若实现残留任何延迟显示定时器，推进时间后必然出现提示层，以此证伪
  vi.useFakeTimers();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.useRealTimers();
});

describe("v-tooltip 无浮层", () => {
  it("hover 与 focus 后推进 1s 也不出现提示层，不写 aria-describedby", async () => {
    wrapper = mount(
      TipHost(() => "提示文本"),
      { attachTo: document.body },
    );
    await wrapper.trigger("mouseenter");
    await wrapper.trigger("focusin");
    vi.advanceTimersByTime(1000);
    expectNoLayer();
    expect(wrapper.element.getAttribute("aria-describedby")).toBeNull();
    expect(wrapper.element.getAttribute("title")).toBeNull();
  });

  it("点击与按下不受影响，点击处理器正常触发", async () => {
    const onClick = vi.fn();
    const Host = defineComponent({
      render() {
        return withDirectives(h("button", { class: "tip-btn", onClick }, "按钮"), [
          [vTooltip, "提示"],
        ]);
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    await wrapper.trigger("pointerdown");
    await wrapper.trigger("click");
    expect(onClick).toHaveBeenCalledTimes(1);
    expectNoLayer();
  });

  it("卸载后不残留指令写入的 aria-label", () => {
    wrapper = mount(
      TipHost(() => "文本", {}, h("span", { "aria-hidden": "true" })),
      {
        attachTo: document.body,
      },
    );
    const el = wrapper.element;
    expect(el.getAttribute("aria-label")).toBe("文本");
    wrapper.unmount();
    wrapper = null;
    expect(el.hasAttribute("aria-label")).toBe(false);
    expectNoLayer();
  });
});

describe("v-tooltip 可访问名称", () => {
  it("无任何名称的元素以内容补充 aria-label", () => {
    wrapper = mount(
      TipHost(() => "图标按钮", {}, h("span", { "aria-hidden": "true" })),
      {
        attachTo: document.body,
      },
    );
    expect(wrapper.element.getAttribute("aria-label")).toBe("图标按钮");
  });

  it("有可见文本的元素不再补充 aria-label", () => {
    wrapper = mount(
      TipHost(() => "提示"),
      { attachTo: document.body },
    );
    expect(wrapper.element.getAttribute("aria-label")).toBeNull();
  });

  it("显式 aria-label 与 aria-labelledby 保持原值", () => {
    const labeled = mount(
      TipHost(() => "提示", { "aria-label": "自定义名称" }),
      {
        attachTo: document.body,
      },
    );
    const listedBy = mount(
      TipHost(() => "提示", { "aria-labelledby": "other-id" }),
      {
        attachTo: document.body,
      },
    );
    expect(labeled.element.getAttribute("aria-label")).toBe("自定义名称");
    expect(listedBy.element.getAttribute("aria-labelledby")).toBe("other-id");
    expect(listedBy.element.hasAttribute("aria-label")).toBe(false);
    labeled.unmount();
    listedBy.unmount();
  });

  it("挂载时移除残留原生 title，避免双重提示", () => {
    const Host = defineComponent({
      render() {
        return withDirectives(h("div", { class: "tip-target", title: "原生提示" }, "目标"), [
          [vTooltip, "文本"],
        ]);
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    expect(wrapper.element.hasAttribute("title")).toBe(false);
  });

  it("falsy、空内容与 disabled 都不写名称", () => {
    const empty = mount(
      TipHost(() => undefined, {}, ""),
      { attachTo: document.body },
    );
    const blank = mount(
      TipHost(() => "", {}, ""),
      { attachTo: document.body },
    );
    const disabled = mount(
      TipHost(() => ({ content: "x", disabled: true }), {}, ""),
      {
        attachTo: document.body,
      },
    );
    expect(empty.element.hasAttribute("aria-label")).toBe(false);
    expect(blank.element.hasAttribute("aria-label")).toBe(false);
    expect(disabled.element.hasAttribute("aria-label")).toBe(false);
    empty.unmount();
    blank.unmount();
    disabled.unmount();
  });

  it("内容更新跟随刷新，转禁用后回收指令写入的标签", async () => {
    const tip = ref<{ content: string; disabled?: boolean }>({ content: "旧内容" });
    wrapper = mount(
      TipHost(() => tip.value, {}, ""),
      { attachTo: document.body },
    );
    expect(wrapper.element.getAttribute("aria-label")).toBe("旧内容");

    tip.value = { content: "新内容" };
    await nextTick();
    expect(wrapper.element.getAttribute("aria-label")).toBe("新内容");

    tip.value = { content: "新内容", disabled: true };
    await nextTick();
    expect(wrapper.element.hasAttribute("aria-label")).toBe(false);
  });

  it("外部改写 aria-label 后指令放弃所有权，不覆盖外部名称", async () => {
    const tip = ref("初始名称");
    wrapper = mount(
      TipHost(() => tip.value, {}, ""),
      { attachTo: document.body },
    );
    expect(wrapper.element.getAttribute("aria-label")).toBe("初始名称");

    wrapper.element.setAttribute("aria-label", "外部名称");
    tip.value = "更新内容";
    await nextTick();
    expect(wrapper.element.getAttribute("aria-label")).toBe("外部名称");
  });

  it("补充名称后出现可见文本时回收标签让位文本", async () => {
    const text = ref("");
    const Host = defineComponent({
      render() {
        const children = text.value ? text.value : h("span", { "aria-hidden": "true" });
        return withDirectives(h("div", { class: "tip-target" }, children), [[vTooltip, "提示"]]);
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    expect(wrapper.element.getAttribute("aria-label")).toBe("提示");

    text.value = "现在有文字";
    await nextTick();
    expect(wrapper.element.hasAttribute("aria-label")).toBe(false);
  });

  it("更新时仍剥离动态写入的原生 title", async () => {
    const withTitle = ref(false);
    const Host = defineComponent({
      render() {
        const attrs = withTitle.value ? { title: "动态标题" } : {};
        return withDirectives(h("div", { class: "tip-target", ...attrs }, "目标"), [
          [vTooltip, "提示"],
        ]);
      },
    });
    wrapper = mount(Host, { attachTo: document.body });
    expect(wrapper.element.hasAttribute("title")).toBe(false);

    withTitle.value = true;
    await nextTick();
    expect(wrapper.element.hasAttribute("title")).toBe(false);
  });
});
