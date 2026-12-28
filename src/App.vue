<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";

watchEffect(() => {
  const v = useSettingsStore().appearance.fontFamily;
  const root = document.documentElement.style;
  if (v) root.setProperty("--user-font", `${v}, var(--app-font)`);
  else root.removeProperty("--user-font");
});

// 减弱动画：只保留透明度过渡，位移与缩放直接到位
watchEffect(() => {
  document.documentElement.toggleAttribute("data-reduced-motion", useSettingsStore().reducedMotion);
});
</script>

<template>
  <AppBackground />
  <RouterView />
</template>
