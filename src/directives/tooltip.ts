import type { Directive } from "vue";

/**
 * v-tooltip 可访问名称指令
 *
 * 全局悬停文字提示已移除：指令不再创建浮层，没有定时器与全局监听。
 * 仅保留两条约定：挂载时剥离原生 title（历史迁移约定，避免双重提示）；
 * 元素没有任何可访问名称时以提示内容补充 aria-label，
 * 显式 aria-label / aria-labelledby 与可见文本一律不动。
 * 视觉皮肤 .s-tooltip 仍供 SSlider 气泡等载体使用，见 src/styles/tooltip.css
 *
 * 用法：
 *   v-tooltip="'文本'"
 *   v-tooltip="{ content: '文本', disabled: false }"
 *   v-tooltip="false"  — 不补充名称
 */

/** 历史提示方位，仅为旧对象绑定值保留类型兼容 */
export type TooltipPlacement = "top" | "bottom" | "left" | "right";

/** v-tooltip 对象形式绑定值 */
export interface TooltipOptions {
  /** 提示内容，同时作为可访问名称来源 */
  content: string;
  /** 历史弹出方位，无效果，仅保留类型兼容 */
  placement?: TooltipPlacement;
  /** 历史显示延迟，无效果，仅保留类型兼容 */
  delay?: number;
  /** 禁用名称补充 */
  disabled?: boolean;
}

/** 触发元素上的指令私有状态 */
interface TooltipState {
  /** 规范化后的选项 */
  options: TooltipOptions;
  /** 指令最近写入的 aria-label 值，空串表示当前不持有 */
  ownedLabel: string;
}

type TooltipElement = HTMLElement & { [STATE_KEY]?: TooltipState };

const STATE_KEY = Symbol("sTooltip");

/**
 * 解析绑定值为规范选项
 * @param value - 字符串简写或对象形式
 * @returns 规范化的提示选项
 */
const normalizeOptions = (value: unknown): TooltipOptions => {
  if (value && typeof value === "object") {
    return value as TooltipOptions;
  }
  return { content: typeof value === "string" ? value : "", placement: "top" };
};

/**
 * 判断名称补充是否生效
 * @param state - 触发元素状态
 * @returns 未禁用且内容非空
 */
const isEnabled = (state: TooltipState): boolean =>
  !state.options.disabled && !!state.options.content;

/**
 * 元素是否已有显式可访问名称
 * @param el - 目标元素
 * @returns 是否带 aria-label 或 aria-labelledby
 */
const hasExplicitLabel = (el: HTMLElement): boolean =>
  el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby");

/**
 * 同步可访问名称：生效且元素无名（无显式标签、无文本内容）时写入 aria-label；
 * 写入后出现可见文本则回收标签让位；外部改写的名称一律不动并放弃所有权
 * @param el - 触发元素
 */
const applyLabel = (el: TooltipElement): void => {
  const state = el[STATE_KEY];
  if (!state) return;
  const current = el.getAttribute("aria-label");
  // 指令写入的标签被外部改写时放弃所有权，此后外部名称不再触碰
  if (state.ownedLabel && current !== state.ownedLabel) {
    state.ownedLabel = "";
    return;
  }
  // 可见文本本身可充当名称，指令让位避免重复朗读
  const hasText = !!el.textContent?.trim();
  const keep = isEnabled(state) && !hasText && (state.ownedLabel || !hasExplicitLabel(el));
  if (keep) {
    const content = state.options.content;
    if (current !== content) el.setAttribute("aria-label", content);
    state.ownedLabel = content;
    return;
  }
  if (state.ownedLabel) {
    el.removeAttribute("aria-label");
    state.ownedLabel = "";
  }
};

/** 指令选项（供 app.directive 与测试本地注册） */
export const vTooltip: Directive<TooltipElement, unknown> = {
  mounted(el, binding) {
    // 原生 title 已迁移为指令内容；残留时主动移除避免双重提示
    if (el.hasAttribute("title")) el.removeAttribute("title");
    el[STATE_KEY] = { options: normalizeOptions(binding.value), ownedLabel: "" };
    applyLabel(el);
  },
  updated(el, binding) {
    const state = el[STATE_KEY];
    if (!state) return;
    // 动态 :title 绑定会在补丁后重挂 title，同样主动剥离
    if (el.hasAttribute("title")) el.removeAttribute("title");
    state.options = normalizeOptions(binding.value);
    applyLabel(el);
  },
  unmounted(el) {
    const state = el[STATE_KEY];
    if (state?.ownedLabel && el.getAttribute("aria-label") === state.ownedLabel) {
      el.removeAttribute("aria-label");
    }
    delete el[STATE_KEY];
  },
};
