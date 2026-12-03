<script setup lang="ts">
import type { MvDownloadState, MvDownloadTask } from "@shared/types/mv";
import { toast } from "@/composables/useToast";
import { formatFileSize } from "@/utils/format";
import IconLucideDownload from "~icons/lucide/download";
import IconLucideFolderOpen from "~icons/lucide/folder-open";
import IconLucideRotateCcw from "~icons/lucide/rotate-ccw";
import IconLucideX from "~icons/lucide/x";

const { t, te } = useI18n();

/** 进行中的下载任务快照 */
const tasks = shallowRef<MvDownloadTask[]>([]);
/** 订阅失败或列表拉取失败的信息 */
const loadError = ref("");
let unsubscribe: (() => void) | null = null;

/** 任务状态对应的展示文案 */
const stateText = (state: MvDownloadState): string => {
  if (state === "queued") return t("mv.taskQueued");
  if (state === "downloading") return t("mv.taskDownloading");
  if (state === "done") return t("mv.taskDone");
  if (state === "failed") return t("mv.taskFailed");
  return t("mv.taskCancelled");
};

/** 任务状态对应的标签色 */
const stateType = (
  state: MvDownloadState,
): "default" | "info" | "success" | "warning" | "error" => {
  if (state === "downloading") return "info";
  if (state === "done") return "success";
  if (state === "failed") return "error";
  if (state === "cancelled") return "warning";
  return "default";
};

/** 是否可取消（排队/下载中） */
const cancellable = (state: MvDownloadState): boolean =>
  state === "queued" || state === "downloading";

/** 是否可重试（失败/取消，按原 vid+清晰度重新解析下载） */
const retryable = (state: MvDownloadState): boolean => state === "failed" || state === "cancelled";

/** 下载进度百分比；total 未知时返回 0 */
const percent = (task: MvDownloadTask): number =>
  task.totalBytes && task.totalBytes > 0
    ? Math.min(100, Math.round((task.receivedBytes / task.totalBytes) * 100))
    : 0;

/**
 * 将主进程错误码映射为本地化文案；未知码原样展示
 * @param code - 任务 error 字段中的错误码
 * @returns 本地化错误文案
 */
const errorText = (code?: string): string => {
  if (!code) return "";
  const key = `mv.downloadErrors.${code}`;
  return te(key) ? t(key) : code;
};

/**
 * 拉取任务列表并订阅主进程变更推送
 */
const load = async (): Promise<void> => {
  loadError.value = "";
  try {
    tasks.value = await window.api.mv.listDownloads();
    unsubscribe?.();
    unsubscribe = window.api.mv.onDownloadChanged((next) => {
      tasks.value = next;
    });
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
  }
};

/**
 * 取消进行中的任务
 * @param task - 目标任务
 */
const cancel = async (task: MvDownloadTask): Promise<void> => {
  try {
    await window.api.mv.cancelDownload(task.id);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
};

/**
 * 重试失败/取消的任务（主进程按 vid+qualityId 重新解析，渲染层不携带 URL）
 * @param task - 目标任务
 */
const retry = async (task: MvDownloadTask): Promise<void> => {
  try {
    await window.api.mv.startDownload({
      source: task.source,
      vid: task.vid,
      qualityId: task.qualityId,
    });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
};

/**
 * 打开已完成任务的所在文件夹
 * @param task - 目标任务
 */
const openFolder = async (task: MvDownloadTask): Promise<void> => {
  try {
    await window.api.mv.openDownloadFolder(task.id);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
};

onMounted(() => void load());

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-2">
    <div
      v-if="loadError && tasks.length === 0"
      class="flex flex-1 flex-col items-center justify-center gap-3 text-on-surface-variant"
    >
      <div class="text-sm">{{ loadError }}</div>
      <SButton variant="outline" @click="load">{{ t("common.retry") }}</SButton>
    </div>
    <div
      v-else-if="tasks.length === 0"
      class="flex flex-1 items-center justify-center text-on-surface-variant/50"
    >
      <div class="text-center">
        <IconLucideDownload class="mx-auto mb-3 size-10 opacity-30" />
        <div class="text-sm">{{ t("mv.downloadEmpty") }}</div>
      </div>
    </div>
    <div v-else class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-1">
      <SCard v-for="task in tasks" :key="task.id" size="small" radius="lg">
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div v-tooltip="task.title" class="truncate text-sm font-medium">{{ task.title }}</div>
            <div class="mt-1 flex items-center gap-2 text-xs text-on-surface-variant">
              <STag :type="stateType(task.state)" size="small">{{ stateText(task.state) }}</STag>
              <span>{{ task.qualityLabel }}</span>
              <span v-if="task.totalBytes" class="tabular-nums">
                {{ formatFileSize(task.receivedBytes) }} / {{ formatFileSize(task.totalBytes) }}
              </span>
              <span v-else class="tabular-nums">{{ formatFileSize(task.receivedBytes) }}</span>
            </div>
            <div
              v-if="task.state === 'downloading' && task.totalBytes"
              class="mt-2 h-1 w-full overflow-hidden rounded-full bg-on-surface/10"
            >
              <div
                class="h-full rounded-full bg-primary transition-[width]"
                :style="{ width: `${percent(task)}%` }"
              />
            </div>
            <div
              v-if="task.error"
              v-tooltip="errorText(task.error)"
              class="mt-1 truncate text-xs text-danger"
            >
              {{ errorText(task.error) }}
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1">
            <SButton
              v-if="cancellable(task.state)"
              v-tooltip="t('common.cancel')"
              variant="ghost"
              circle
              size="small"
              :aria-label="t('common.cancel')"
              @click="cancel(task)"
            >
              <template #icon><IconLucideX /></template>
            </SButton>
            <SButton
              v-if="retryable(task.state)"
              v-tooltip="t('common.retry')"
              variant="ghost"
              circle
              size="small"
              :aria-label="t('common.retry')"
              @click="retry(task)"
            >
              <template #icon><IconLucideRotateCcw /></template>
            </SButton>
            <SButton
              v-if="task.state === 'done'"
              v-tooltip="t('mv.openFolder')"
              variant="ghost"
              circle
              size="small"
              :aria-label="t('mv.openFolder')"
              @click="openFolder(task)"
            >
              <template #icon><IconLucideFolderOpen /></template>
            </SButton>
          </div>
        </div>
      </SCard>
    </div>
  </div>
</template>
