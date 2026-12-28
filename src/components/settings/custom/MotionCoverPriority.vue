<script setup lang="ts">
import { AVAILABLE_MOTION_COVER_SOURCES } from "@/composables/useMotionCover";
import type { MotionCoverSourceId } from "@shared/types/motionCover";

/** 优先级预设；存储值为来源数组，经预设字符串与 SSelect 标量值互转 */
const presets: { value: string; sources: MotionCoverSourceId[]; labelKey: string }[] = [
  { value: "netease", sources: ["netease"], labelKey: "settings.motionCoverPriority.netease" },
  {
    value: "neteaseFirst",
    sources: ["netease", "apple"],
    labelKey: "settings.motionCoverPriority.neteaseFirst",
  },
  {
    value: "appleFirst",
    sources: ["apple", "netease"],
    labelKey: "settings.motionCoverPriority.appleFirst",
  },
];

const props = defineProps<{ modelValue?: MotionCoverSourceId[] }>();

const emit = defineEmits<{ "update:modelValue": [value: MotionCoverSourceId[]] }>();

const { t } = useI18n();

/** 仅展示全部来源均已声明支持的预设 */
const options = computed(() =>
  presets
    .filter((p) => p.sources.every((s) => AVAILABLE_MOTION_COVER_SOURCES.includes(s)))
    .map((p) => ({ value: p.value, label: t(p.labelKey) })),
);

/** 当前数组匹配的预设值；未匹配时留空显示占位 */
const current = computed(() => {
  const key = props.modelValue?.join(",");
  return presets.find((p) => p.sources.join(",") === key)?.value;
});

/**
 * 预设变更时回写来源数组
 * @param value - 选中的预设值
 */
const onChange = (value: string | number | boolean): void => {
  const preset = presets.find((p) => p.value === value);
  if (preset) emit("update:modelValue", [...preset.sources]);
};
</script>

<template>
  <SSelect
    class="w-full"
    :model-value="current"
    :options="options"
    @update:model-value="onChange"
  />
</template>
