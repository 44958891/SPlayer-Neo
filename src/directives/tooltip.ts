import type { Directive } from "vue";
import { nextZIndex } from "@/composables/useZIndex";

/**
 * v-tooltip 全局提示指令
 *
 * 全局共用一个活动浮层（单例 DOM，惰性创建、仅显示期间挂在 body 上），
 * 纯事件驱动：hover/focus 延迟显示，离开/按下/Esc/滚动/缩放/失焦/卸载立即清理。
 * 视觉见 src/styles/tooltip.css（.s-tooltip 皮肤 + .s-tooltip--fixed 定位层）。
 *
 * 用法：
 *   v-tooltip="'文本'"
 *   v-tooltip="{ content: '文本', placement: 'bottom', delay: 0, disabled: false }"
 *   v-tooltip="false"  — 禁用
 */

/** 提示方位 */
export type TooltipPlacement = "top" | "bottom" | "left" | "right";

/** v-tooltip 对象形式绑定值 */
export interface TooltipOptions {
  /** 提示内容（空内容不显示） */
  content: string;
  /** 弹出方位，默认 top */
  placement?: TooltipPlacement;
  /** 显示延迟（ms），默认 300 */
  delay?: number;
  /** 禁用提示 */
  disabled?: boolean;
}

/** 触发元素上的指令私有状态 */
interface TooltipState {
  /** 规范化后的选项 */
  options: TooltipOptions;
  /** 点击收起后到指针移开前不再复现 */
  holdUntilLeave: boolean;
  /** 指针按下触发的抑制是否仍生效（指针尚未离开本元素） */
  pointerPressed: boolean;
}

type TooltipElement = HTMLElement & { [STATE_KEY]?: TooltipState };

const STATE_KEY = Symbol("sTooltip");

/** 默认显示延迟（ms） */
const DEFAULT_DELAY = 300;
/** 视口安全边距（px） */
const VIEWPORT_PADDING = 8;
/** 浮层与触发元素的间距（px），与 --s-tooltip-offset 一致 */
const LAYER_GAP = 8;
/** 离场过渡时长（ms），与 .s-tooltip--fixed 的 transition 对齐 */
const HIDE_TRANSITION_MS = 160;
/** 共享浮层 id，同时作为 aria-describedby 引用目标 */
const LAYER_ID = "s-tooltip-layer";

/** 共享浮层节点（全应用仅一个） */
let layer: HTMLElement | null = null;
/** 当前持有浮层的触发元素 */
let activeTarget: TooltipElement | null = null;
/** 全局唯一待显示定时器（切目标即取消旧的，杜绝竞态） */
let showTimer: ReturnType<typeof setTimeout> | null = null;
/** 待显示定时器对应的目标 */
let pendingTarget: TooltipElement | null = null;
/** 淡入 RAF 句柄（隐藏时取消，防止旧回调复活浮层） */
let showFrame = 0;
/** 离场收尾定时器（到期把浮层摘出 DOM） */
let hideTimer: ReturnType<typeof setTimeout> | null = null;
/** 组件浮层（STooltip 等）打开期间抑制指令浮层，避免同目标双提示 */
let componentHoldCount = 0;
/** 当前浮层层级（随全局 nextZIndex 序列增长，弹窗开合时体系自动压实） */
let activeZIndex = 0;

/** 方位翻转表 */
const FLIPPED: Record<TooltipPlacement, TooltipPlacement> = {
  top: "bottom",
  bottom: "top",
  left: "right",
  right: "left",
};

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
 * 判断当前选项是否允许显示
 * @param state - 触发元素状态
 * @returns 是否启用且内容非空
 */
const isEnabled = (state: TooltipState): boolean =>
  !state.options.disabled && !!state.options.content;

/**
 * 获取或创建共享浮层节点
 * @returns 浮层元素
 */
const ensureLayer = (): HTMLElement => {
  if (!layer) {
    layer = document.createElement("div");
    layer.id = LAYER_ID;
    layer.className = "s-tooltip s-tooltip--fixed";
    layer.setAttribute("role", "tooltip");
  }
  return layer;
};

/**
 * 数值钳制（区间上限可能小于下限，取 max 兜底）
 * @param value - 原始值
 * @param min - 下限
 * @param max - 上限
 * @returns 钳制后的值
 */
const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), Math.max(min, max));

/**
 * 判断某方位是否有足够空间容纳浮层
 * @param placement - 方位
 * @param rect - 触发元素矩形
 * @param width - 浮层宽
 * @param height - 浮层高
 * @param viewportWidth - 视口宽
 * @param viewportHeight - 视口高
 * @returns 是否放得下
 */
const fits = (
  placement: TooltipPlacement,
  rect: DOMRect,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): boolean => {
  switch (placement) {
    case "top":
      return rect.top - LAYER_GAP >= height;
    case "bottom":
      return rect.bottom + LAYER_GAP + height <= viewportHeight;
    case "left":
      return rect.left - LAYER_GAP >= width;
    case "right":
      return rect.right + LAYER_GAP + width <= viewportWidth;
  }
};

/**
 * 选择最终方位：首选 → 翻转 → 垂直/水平互换（剩余空间大的一侧优先）
 * @param preferred - 首选方位
 * @param rect - 触发元素矩形
 * @param width - 浮层宽
 * @param height - 浮层高
 * @param viewportWidth - 视口宽
 * @param viewportHeight - 视口高
 * @returns 最终方位
 */
const pickPlacement = (
  preferred: TooltipPlacement,
  rect: DOMRect,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): TooltipPlacement => {
  const isVertical = preferred === "top" || preferred === "bottom";
  const cross = isVertical
    ? rect.left >= viewportWidth - rect.right
      ? (["left", "right"] as const)
      : (["right", "left"] as const)
    : rect.top >= viewportHeight - rect.bottom
      ? (["top", "bottom"] as const)
      : (["bottom", "top"] as const);
  const candidates: TooltipPlacement[] = [preferred, FLIPPED[preferred], ...cross];
  for (const candidate of candidates) {
    if (fits(candidate, rect, width, height, viewportWidth, viewportHeight)) return candidate;
  }
  return preferred;
};

/**
 * 计算浮层坐标：横纵两轴都钳制进视口，方位完全放不下时也不会出屏
 * @param placement - 方位
 * @param rect - 触发元素矩形
 * @param width - 浮层宽
 * @param height - 浮层高
 * @param viewportWidth - 视口宽
 * @param viewportHeight - 视口高
 * @returns 浮层左上角坐标
 */
const positionFor = (
  placement: TooltipPlacement,
  rect: DOMRect,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } => {
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  const clampX = (x: number): number =>
    clamp(x, VIEWPORT_PADDING, viewportWidth - VIEWPORT_PADDING - width);
  const clampY = (y: number): number =>
    clamp(y, VIEWPORT_PADDING, viewportHeight - VIEWPORT_PADDING - height);
  switch (placement) {
    case "top":
      return { left: clampX(centerX - width / 2), top: clampY(rect.top - LAYER_GAP - height) };
    case "bottom":
      return { left: clampX(centerX - width / 2), top: clampY(rect.bottom + LAYER_GAP) };
    case "left":
      return { left: clampX(rect.left - LAYER_GAP - width), top: clampY(centerY - height / 2) };
    case "right":
      return { left: clampX(rect.right + LAYER_GAP), top: clampY(centerY - height / 2) };
  }
};

/**
 * 取消全局唯一的待显示定时器
 */
const clearShowTimer = (): void => {
  if (showTimer) {
    clearTimeout(showTimer);
    showTimer = null;
  }
  pendingTarget = null;
};

/**
 * 把共享浮层 id 追加进目标元素的 aria-describedby（保留既有引用 token）
 * @param target - 触发元素
 */
const addDescribedBy = (target: HTMLElement): void => {
  const tokens = (target.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  if (tokens.includes(LAYER_ID)) return;
  tokens.push(LAYER_ID);
  target.setAttribute("aria-describedby", tokens.join(" "));
};

/**
 * 只移除自己加入的浮层 id token，不动元素既有的其他描述引用
 * @param target - 触发元素
 */
const removeDescribedBy = (target: HTMLElement): void => {
  const tokens = (target.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  const remaining = tokens.filter((token) => token !== LAYER_ID);
  if (remaining.length === 0) {
    target.removeAttribute("aria-describedby");
  } else {
    target.setAttribute("aria-describedby", remaining.join(" "));
  }
};

/**
 * 浮层显示期间的全局关闭监听：任意滚动/缩放/窗口失焦立即收起，Esc 键收起
 * @param event - 窗口事件
 */
const onWindowDismiss = (event: Event): void => {
  if (event.type === "keydown") {
    if ((event as KeyboardEvent).key === "Escape") hideLayer();
    return;
  }
  hideLayer();
};

/**
 * 指针按下落在活动目标之外时收起（覆盖真实点击对话框 footer 关闭等场景）
 * @param event - document 指针事件
 */
const onOutsidePointerDown = (event: Event): void => {
  const target = activeTarget;
  if (!target) return;
  const node = event.target as Node | null;
  if (node && (node === target || target.contains(node))) return;
  hideLayer();
};

/**
 * 焦点落到活动目标之外时收起（覆盖对话框关闭后焦点归还触发器等场景）
 * @param event - document 焦点事件
 */
const onOutsideFocusIn = (event: Event): void => {
  const target = activeTarget;
  if (!target) return;
  const node = event.target as Node | null;
  if (node && (node === target || target.contains(node))) return;
  hideLayer();
};

/**
 * 绑定浮层显示期间的全局监听（隐藏时移除，无轮询无常驻）
 */
const bindWindowDismiss = (): void => {
  window.addEventListener("scroll", onWindowDismiss, true);
  window.addEventListener("resize", onWindowDismiss);
  window.addEventListener("blur", onWindowDismiss);
  window.addEventListener("keydown", onWindowDismiss, true);
  document.addEventListener("pointerdown", onOutsidePointerDown, true);
  document.addEventListener("focusin", onOutsideFocusIn, true);
};

/**
 * 移除浮层显示期间的全局监听
 */
const unbindWindowDismiss = (): void => {
  window.removeEventListener("scroll", onWindowDismiss, true);
  window.removeEventListener("resize", onWindowDismiss);
  window.removeEventListener("blur", onWindowDismiss);
  window.removeEventListener("keydown", onWindowDismiss, true);
  document.removeEventListener("pointerdown", onOutsidePointerDown, true);
  document.removeEventListener("focusin", onOutsideFocusIn, true);
};

/**
 * 立即隐藏共享浮层并清理描述引用
 */
const hideLayer = (): void => {
  clearShowTimer();
  if (showFrame) {
    cancelAnimationFrame(showFrame);
    showFrame = 0;
  }
  unbindWindowDismiss();
  const target = activeTarget;
  activeTarget = null;
  activeZIndex = 0;
  if (target) removeDescribedBy(target);
  if (!layer || layer.parentNode !== document.body) return;
  layer.classList.remove("s-tooltip--visible");
  if (hideTimer) clearTimeout(hideTimer);
  // 过渡结束后摘出 DOM，空闲期零节点成本
  hideTimer = setTimeout(() => {
    hideTimer = null;
    layer?.remove();
  }, HIDE_TRANSITION_MS);
};

/**
 * 立即显示共享浮层（跳过延迟）
 * @param target - 触发元素
 */
const showLayer = (target: TooltipElement): void => {
  const state = target[STATE_KEY];
  if (!state || componentHoldCount > 0 || !isEnabled(state) || !target.isConnected) return;

  const isRefresh = activeTarget === target;
  // 切换目标时先释放旧目标的描述引用
  if (activeTarget && !isRefresh) removeDescribedBy(activeTarget);

  const el = ensureLayer();
  // 上一轮离场收尾未执行时取消之，复用同一节点
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  el.textContent = state.options.content;
  if (el.parentNode !== document.body) document.body.appendChild(el);

  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const rect = target.getBoundingClientRect();
  const placement = pickPlacement(
    state.options.placement ?? "top",
    rect,
    el.offsetWidth,
    el.offsetHeight,
    viewportWidth,
    viewportHeight,
  );
  el.dataset.placement = placement;
  // 层级接入全局弹层序列；同目标内容刷新不递增
  if (!isRefresh) activeZIndex = nextZIndex();
  el.style.zIndex = String(activeZIndex);
  const { left, top } = positionFor(
    placement,
    rect,
    el.offsetWidth,
    el.offsetHeight,
    viewportWidth,
    viewportHeight,
  );
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;

  activeTarget = target;
  addDescribedBy(target);
  bindWindowDismiss();
  if (showFrame) cancelAnimationFrame(showFrame);
  showFrame = requestAnimationFrame(() => {
    showFrame = 0;
    if (activeTarget === target) el.classList.add("s-tooltip--visible");
  });
};

/**
 * 计划显示（带延迟），同一时间只允许一个目标持有待显示定时器
 * @param target - 触发元素
 */
const scheduleShow = (target: TooltipElement): void => {
  const state = target[STATE_KEY];
  if (!state || !isEnabled(state) || state.holdUntilLeave) return;
  clearShowTimer();
  pendingTarget = target;
  showTimer = setTimeout(() => {
    showTimer = null;
    pendingTarget = null;
    // 持层目标已断连（虚拟回收/未卸载）时让位给新目标
    if (activeTarget && activeTarget !== target && activeTarget.isConnected) return;
    showLayer(target);
  }, state.options.delay ?? DEFAULT_DELAY);
};

/**
 * 指针/焦点离开或按下时收起：取消本目标的待显示，浮层归属本元素则立即隐藏
 * @param target - 触发元素
 */
const dismissFor = (target: TooltipElement): void => {
  if (pendingTarget === target) clearShowTimer();
  if (activeTarget === target) hideLayer();
};

/**
 * 元素级指针进入处理：重新进入视为放弃此前的按下抑制
 * @param event - 元素事件
 */
const onPointerEnter = (event: Event): void => {
  const target = event.currentTarget as TooltipElement;
  const state = target[STATE_KEY];
  if (state) {
    state.holdUntilLeave = false;
    state.pointerPressed = false;
  }
  scheduleShow(target);
};

/**
 * 元素级焦点进入处理：键盘焦点正常调度显示；
 * 指针按下引发的 focusin（真实 button pointerdown 后浏览器会立即聚焦）保留抑制，
 * 避免按住期间提示在延迟到期后复现
 * @param event - 元素事件
 */
const onFocusEnter = (event: Event): void => {
  const target = event.currentTarget as TooltipElement;
  const state = target[STATE_KEY];
  if (!state) return;
  if (state.pointerPressed) return;
  state.holdUntilLeave = false;
  scheduleShow(target);
};

/**
 * 元素级指针离开处理：解除按下抑制，此后的重新进入或键盘焦点可恢复显示
 * @param event - 元素事件
 */
const onPointerLeave = (event: Event): void => {
  const target = event.currentTarget as TooltipElement;
  const state = target[STATE_KEY];
  if (state) {
    state.holdUntilLeave = false;
    state.pointerPressed = false;
  }
  dismissFor(target);
};

/**
 * 元素级焦点离开处理
 * @param event - 元素事件
 */
const onFocusLeave = (event: Event): void => {
  dismissFor(event.currentTarget as TooltipElement);
};

/**
 * 元素级按下处理：收起并抑制到指针移开为止（pointerdown 后的 focusin 不解除抑制）
 * @param event - 元素事件
 */
const onPointerDown = (event: Event): void => {
  const target = event.currentTarget as TooltipElement;
  const state = target[STATE_KEY];
  if (state) {
    state.holdUntilLeave = true;
    state.pointerPressed = true;
  }
  dismissFor(target);
};

/**
 * 组件浮层打开期间抑制共享指令浮层（引用计数，支持多个组件浮层叠开），
 * 同时取消全部待显示定时器
 */
export const holdComponentTooltip = (): void => {
  componentHoldCount++;
  if (componentHoldCount === 1) hideLayer();
};

/**
 * 组件浮层关闭后解除抑制；计数归零前指令浮层保持抑制
 */
export const releaseComponentTooltip = (): void => {
  componentHoldCount = Math.max(0, componentHoldCount - 1);
};

/** 指令选项（供 app.directive 与测试本地注册） */
export const vTooltip: Directive<TooltipElement, unknown> = {
  mounted(el, binding) {
    // 原生 title 已迁移为指令内容；残留时主动移除避免双重提示
    if (el.hasAttribute("title")) el.removeAttribute("title");
    el[STATE_KEY] = {
      options: normalizeOptions(binding.value),
      holdUntilLeave: false,
      pointerPressed: false,
    };
    el.addEventListener("mouseenter", onPointerEnter);
    el.addEventListener("mouseleave", onPointerLeave);
    el.addEventListener("focusin", onFocusEnter);
    el.addEventListener("focusout", onFocusLeave);
    el.addEventListener("pointerdown", onPointerDown);
  },
  updated(el, binding) {
    const state = el[STATE_KEY];
    if (!state) return;
    state.options = normalizeOptions(binding.value);
    if (!isEnabled(state)) {
      // 禁用或内容清空：取消待显示并收起已显示的浮层
      if (pendingTarget === el) clearShowTimer();
      if (activeTarget === el) hideLayer();
      return;
    }
    // 活动目标内容/方位变化时即时刷新，不重新计延迟
    if (activeTarget === el) showLayer(el);
  },
  unmounted(el) {
    if (pendingTarget === el) clearShowTimer();
    if (activeTarget === el) hideLayer();
    el.removeEventListener("mouseenter", onPointerEnter);
    el.removeEventListener("mouseleave", onPointerLeave);
    el.removeEventListener("focusin", onFocusEnter);
    el.removeEventListener("focusout", onFocusLeave);
    el.removeEventListener("pointerdown", onPointerDown);
    delete el[STATE_KEY];
  },
};
