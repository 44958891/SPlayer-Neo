<script setup lang="ts">
import { mvMatchRequest, settleMvMatch, type MvCandidateOption } from "@/services/mvNavigation";
import { PLATFORM_NAME } from "@shared/types/platform";

const { t } = useI18n();
const route = useRoute();
watch(
  () => route.fullPath,
  () => settleMvMatch(null),
);
onBeforeUnmount(() => settleMvMatch(null));

const open = computed(() => mvMatchRequest.value !== null);
const request = computed(() => mvMatchRequest.value);

/** 时长展示（毫秒 → mm:ss） */
const formatDuration = (durationMs?: number): string => {
  if (!durationMs || durationMs <= 0) return "";
  const totalSeconds = Math.round(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
};

/**
 * 选择候选并关闭
 * @param candidate - 用户点选的候选
 */
const choose = (candidate: MvCandidateOption): void => {
  settleMvMatch({ source: candidate.source, vid: candidate.vid });
};

/** 取消选择 */
const cancel = (): void => {
  settleMvMatch(null);
};
</script>

<template>
  <SDialog
    :open="open"
    :title="t('mv.matchTitle')"
    width="min(420px, calc(100vw - 32px))"
    destroy-on-close
    @update:open="cancel"
  >
    <div class="flex flex-col gap-2">
      <p class="text-xs text-on-surface-variant">{{ t("mv.matchHint") }}</p>
      <p v-if="request" class="text-xs font-medium text-primary">
        {{ PLATFORM_NAME[request.source] }}
      </p>
      <button
        v-for="candidate in request?.candidates"
        :key="`${candidate.source}:${candidate.vid}`"
        type="button"
        class="flex items-center gap-3 w-full rounded-lg border border-solid border-primary/10 bg-surface-panel px-2 py-2 text-left transition-colors hover:border-primary/40 cursor-pointer"
        @click="choose(candidate)"
      >
        <SImg v-if="candidate.cover" :src="candidate.cover" class="size-10 rounded-md shrink-0" />
        <div
          v-else
          class="size-10 rounded-md shrink-0 flex items-center justify-center bg-surface-container text-on-surface-variant/50"
        >
          <IconLucideMusic2 class="size-4" />
        </div>
        <div class="flex-1 min-w-0">
          <div class="text-sm font-medium truncate">{{ candidate.title }}</div>
          <div class="text-xs text-on-surface-variant truncate">
            <span>{{ candidate.artist }}</span>
            <span class="opacity-60">· {{ PLATFORM_NAME[candidate.source] }}</span>
          </div>
        </div>
        <span
          v-if="candidate.duration"
          class="text-xs text-on-surface-variant/70 tabular-nums shrink-0"
        >
          {{ formatDuration(candidate.duration) }}
        </span>
        <IconLucideMonitorPlay class="size-4 text-primary shrink-0" />
      </button>
    </div>

    <template #footer>
      <SButton variant="secondary" @click="cancel">{{ t("common.cancel") }}</SButton>
    </template>
  </SDialog>
</template>
