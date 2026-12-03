<script setup lang="ts">
import type { NeteaseScrobbleStatus } from "@shared/types/neteaseScrobble";

defineOptions({ inheritAttrs: false });
const { t } = useI18n();
const status = ref<NeteaseScrobbleStatus | null>(null);
const unavailable = ref(false);
let unsubscribe: (() => void) | undefined;
let disposed = false;
let generation = 0;
const refreshing = ref(false);

/**
 * 将毫秒快照格式化为秒
 * @param value - 毫秒数
 */
const seconds = (value: number): string => `${Math.floor(value / 1000)}s`;

/** 手动读取快照，迟到查询不覆盖较新状态 */
const refresh = async (): Promise<void> => {
  const request = ++generation;
  refreshing.value = true;
  try {
    const value = await window.api.neteaseScrobble.getStatus();
    if (!disposed && request === generation) {
      status.value = value;
      unavailable.value = false;
    }
  } catch {
    if (!disposed && request === generation) unavailable.value = true;
  } finally {
    if (!disposed) refreshing.value = false;
  }
};

onMounted(() => {
  unsubscribe = window.api.neteaseScrobble.onStatus((value) => {
    generation++;
    unavailable.value = false;
    status.value = value;
  });
  void refresh();
});
onBeforeUnmount(() => {
  disposed = true;
  unsubscribe?.();
});
</script>

<template>
  <div
    class="rounded-xl bg-surface-panel border border-solid border-outline-variant/15 px-4 py-3 text-sm"
    role="status"
    aria-live="polite"
  >
    <div class="flex items-center justify-between gap-3">
      <span class="text-on-surface-variant">{{ t("settings.neteaseScrobbleStatus.label") }}</span>
      <span
        v-if="status"
        class="font-medium"
        :class="status.state === 'accepted' ? 'text-primary' : 'text-on-surface'"
      >
        {{ t(`settings.neteaseScrobbleStatus.${status.state}`) }}
      </span>
      <span v-else-if="unavailable" class="text-on-surface-variant">
        {{ t("settings.neteaseScrobbleStatus.unavailable") }}
      </span>
      <SButton variant="ghost" size="small" :loading="refreshing" @click="refresh">
        {{ t("settings.neteaseScrobbleStatus.refresh") }}
      </SButton>
    </div>
    <div
      v-if="status"
      class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-on-surface-variant tabular-nums"
    >
      <span>{{ t(`settings.neteaseScrobbleMode.${status.mode}`) }}</span>
      <span>{{ t(`settings.neteaseScrobbleStatus.reason.${status.reason}`) }}</span>
      <span v-if="status.elapsedMs !== undefined && status.thresholdMs !== undefined">
        {{ t("settings.neteaseScrobbleStatus.snapshot") }} ·
        {{ t("settings.neteaseScrobbleStatus.elapsed") }} {{ seconds(status.elapsedMs) }} /
        {{ t("settings.neteaseScrobbleStatus.threshold") }} {{ seconds(status.thresholdMs) }}
      </span>
      <span v-if="status.at">
        {{ t("settings.neteaseScrobbleStatus.updated") }}
        {{ new Date(status.at).toLocaleTimeString() }}
      </span>
    </div>
  </div>
</template>
