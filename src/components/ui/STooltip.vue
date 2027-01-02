<script lang="ts">
import { defineComponent, withDirectives } from "vue";
import { vTooltip } from "@/directives/tooltip";

/**
 * 无浮层提示容器
 *
 * 悬停文字提示已移除：组件只把默认插槽原样渲染为触发元素，不创建弹出层；
 * content 转为触发元素的可访问名称（无显式标签且无文本内容时补充 aria-label，
 * 显式名称保持不动）。单根组件插槽的指令由 Vue 转发到其单根元素。
 * side / align / sideOffset / delay 为历史兼容参数，不再产生效果
 */
export default defineComponent({
  name: "STooltip",
  props: {
    /** 提示文本，作为触发元素可访问名称的来源 */
    content: { type: String, required: true },
    /** 历史弹出位置，仅保留兼容 */
    side: { type: String, default: "top" },
    /** 历史对齐方式，仅保留兼容 */
    align: { type: String, default: "center" },
    /** 历史距离参数，仅保留兼容 */
    sideOffset: { type: Number, default: 6 },
    /** 历史延迟参数，仅保留兼容 */
    delay: { type: Number, default: 300 },
    /** 禁用可访问名称补充 */
    disabled: { type: Boolean, default: false },
  },
  setup(props, { slots }) {
    /** 渲染默认插槽并挂上可访问名称规范化指令 */
    return () => {
      const vnodes = slots.default?.() ?? [];
      const vnode = vnodes.length === 1 ? vnodes[0] : null;
      // 单根插槽（原生元素或组件）都挂指令，组件指令由 Vue 转发到单根元素；其余结构原样渲染
      if (!vnode || typeof vnode.type === "symbol") return vnodes;
      return withDirectives(vnode, [
        [vTooltip, { content: props.content, disabled: props.disabled }],
      ]);
    };
  },
});
</script>
