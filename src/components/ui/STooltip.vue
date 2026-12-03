<script setup lang="ts">
import { onBeforeUnmount } from "vue";
import { usePopupZIndex } from "@/composables/useZIndex";
import { holdComponentTooltip, releaseComponentTooltip } from "@/directives/tooltip";

withDefaults(
  defineProps<{
    /** 提示文本 */
    content: string;
    /** 弹出位置 */
    side?: "top" | "right" | "bottom" | "left";
    /** 对齐方式 */
    align?: "start" | "center" | "end";
    /** 与触发元素的距离（px） */
    sideOffset?: number;
    /** 打开延迟（ms） */
    delay?: number;
    /** 是否禁用 */
    disabled?: boolean;
  }>(),
  {
    side: "top",
    align: "center",
    sideOffset: 6,
    delay: 300,
    disabled: false,
  },
);

const { zIndex, onOpenChange } = usePopupZIndex();

/** 当前实例是否处于打开状态 */
let isOpen = false;

/**
 * 打开状态变化：同步层级，并抑制共享指令浮层避免同目标双提示
 * @param open - 是否打开
 */
const handleOpenChange = (open: boolean): void => {
  if (open === isOpen) return;
  isOpen = open;
  if (open) {
    holdComponentTooltip();
  } else {
    releaseComponentTooltip();
  }
  onOpenChange(open);
};

// 打开期间被卸载（如虚拟列表回收）时兜底释放抑制计数
onBeforeUnmount(() => {
  if (isOpen) {
    isOpen = false;
    releaseComponentTooltip();
  }
});
</script>

<template>
  <TooltipProvider :delay-duration="delay" :disable-hoverable-content="true">
    <TooltipRoot :disabled="disabled" @update:open="handleOpenChange">
      <TooltipTrigger as-child>
        <slot />
      </TooltipTrigger>
      <TooltipPortal>
        <TooltipContent
          :side="side"
          :align="align"
          :side-offset="sideOffset"
          :avoid-collisions="true"
          :collision-padding="12"
          :style="{ zIndex }"
          class="s-tooltip data-[state=delayed-open]:animate-popover-in data-[state=closed]:animate-popover-out"
        >
          {{ content }}
        </TooltipContent>
      </TooltipPortal>
    </TooltipRoot>
  </TooltipProvider>
</template>
