<script setup lang="ts">
/**
 * 歌手头像对话框
 *
 * batch 模式：为曲库中缺头像的歌手批量匹配官方头像，逐个生效，可随时停止；
 *   行内"手动选择"切到该歌手的单个编辑视图，返回批量时进度与在途结果原样保留；
 * single 模式：单个歌手更换头像——官方候选（按身份应用）、本地图片、锁定/解锁与刷新
 */
import type { ArtistSummary } from "@shared/types/library";
import type { ArtistAvatarCandidate, ArtistAvatarRecord } from "@shared/types/artistAvatar";
import { useLibraryStore } from "@/stores/library";
import {
  applyCandidate,
  cancelQueue,
  getCandidates,
  onQueueError,
  onResolved,
  pickLocalImage,
  refreshRecord,
  setLocked,
  startBatch,
} from "@/services/artistAvatarResolver";
import { toast } from "@/composables/useToast";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";
import IconLucideLock from "~icons/lucide/lock";
import IconLucideLockOpen from "~icons/lucide/lock-open";
import IconLucideFolderOpen from "~icons/lucide/folder-open";
import IconLucideCircleCheck from "~icons/lucide/check-circle-2";
import IconLucideCircleAlert from "~icons/lucide/alert-circle";
import IconLucideSquare from "~icons/lucide/square";
import IconLucidePlay from "~icons/lucide/play";
import IconLucideImagePlus from "~icons/lucide/image-plus";
import IconLucideArrowLeft from "~icons/lucide/arrow-left";

const props = defineProps<{
  /** 是否打开 */
  open: boolean;
  /** batch=批量补齐缺失；single=单个歌手更换 */
  mode: "batch" | "single";
  /** single 模式的歌手显示名 */
  artistName?: string;
  /** batch 模式的歌手列表（展示顺序） */
  artists?: ArtistSummary[];
}>();

const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18n();
const libraryStore = useLibraryStore();

/** 列表最多展示行数，其余以"+N"提示，避免大曲库整屏 DOM */
const MAX_ROWS = 100;

/** 该歌手是否待补：无记录，或未锁定且终态无图（stale 有图不算缺失，backend 会后台刷新） */
const needsResolve = (name: string): boolean => {
  const record = libraryStore.getArtistAvatarRecord(name);
  return !record || (!record.locked && record.status === "missing");
};

/** 记录是否已有可用头像（以图为准，锁定但无图不算） */
const hasAvatar = (record: ArtistAvatarRecord | undefined): boolean => Boolean(record?.avatar);

/** 批量模式 */
const batchRunning = ref(false);
const batchStopped = ref(false);
/** 开局快照的待补目标（展示顺序） */
const batchTargets = ref<string[]>([]);
/** 已收到终态（事件或入队失败）的 key */
const settledKeys = ref(new Set<string>());
let unsubscribeResolved: (() => void) | null = null;
let unsubscribeError: (() => void) | null = null;

/** 批量进度 */
const settledCount = computed(
  () =>
    batchTargets.value.filter((name) => settledKeys.value.has(name.trim().toLowerCase())).length,
);
const percent = computed(() =>
  batchTargets.value.length === 0
    ? 0
    : Math.round((settledCount.value / batchTargets.value.length) * 100),
);
/** 已获得可用头像的目标数 */
const readyCount = computed(
  () =>
    batchTargets.value.filter((name) => hasAvatar(libraryStore.getArtistAvatarRecord(name))).length,
);
/** 当前正在匹配的目标（backend 已置 pending 且未收到终态） */
const currentTarget = computed(() =>
  batchTargets.value.find((name) => {
    const record = libraryStore.getArtistAvatarRecord(name);
    return record?.status === "pending" && !settledKeys.value.has(record.key);
  }),
);

/** 订阅终态事件做进度结算（按 key，不依赖 revision 单调） */
const subscribeProgress = (): void => {
  unsubscribeResolved?.();
  unsubscribeError?.();
  unsubscribeResolved = onResolved((record) => {
    settledKeys.value = new Set(settledKeys.value).add(record.key);
  });
  unsubscribeError = onQueueError((key) => {
    settledKeys.value = new Set(settledKeys.value).add(key);
  });
};

/** 启动或重新开始批量补齐 */
const startBatchFill = (): void => {
  const names = (props.artists ?? []).map((item) => item.name);
  batchTargets.value = names.filter((name) => needsResolve(name));
  if (batchTargets.value.length === 0) {
    toast.info(t("library.artistAvatar.batchNothing"));
    return;
  }
  batchStopped.value = false;
  batchRunning.value = true;
  settledKeys.value = new Set();
  subscribeProgress();
  startBatch(names);
};

/** 停止：未开始的取消，在途项完成后仍会保存 */
const stopBatchFill = async (): Promise<void> => {
  batchRunning.value = false;
  batchStopped.value = true;
  await cancelQueue();
};

watch(settledCount, (count) => {
  if (batchRunning.value && batchTargets.value.length > 0 && count >= batchTargets.value.length) {
    batchRunning.value = false;
    toast.success(t("library.artistAvatar.batchDone", { count: readyCount.value }));
  }
});

/** batch 行内手动编辑的歌手（null=批量列表视图） */
const manualArtist = ref<string | null>(null);

/** 当前手动编辑的歌手：single 模式取 props，batch 行内手动入口取内部状态 */
const editingArtist = computed(() =>
  props.mode === "single" ? (props.artistName ?? null) : manualArtist.value,
);

/** batch 行内进入手动编辑：只切换编辑视图，不取消批量队列，进度与订阅保持 */
const openManualEdit = (name: string): void => {
  if (manualArtist.value === name) return;
  manualArtist.value = name;
  loadCandidates();
};

/** 返回批量列表：批量任务、快照与已结算进度原样保留 */
const backToBatch = (): void => {
  manualArtist.value = null;
};

/** 单个歌手的记录 */
const singleRecord = computed(() =>
  editingArtist.value ? libraryStore.getArtistAvatarRecord(editingArtist.value) : undefined,
);

/** 候选列表与加载态 */
const candidates = ref<ArtistAvatarCandidate[]>([]);
const candidatesLoading = ref(false);
const candidatesError = ref(false);
/** 单动作互斥：防连点并发，不锁关闭 */
const actionBusy = ref(false);
const applyingKey = ref("");
/** 候选请求代次：歌手切换/关闭后迟到响应直接丢弃 */
let candidateToken = 0;

/**
 * 统一动作执行：busy 互斥 + 异常 toast + 名称快照防错人
 * @param action - 待执行的异步动作
 */
const runAction = async (action: () => Promise<void>): Promise<void> => {
  if (actionBusy.value) return;
  actionBusy.value = true;
  try {
    await action();
  } catch (error) {
    toast.error(
      t(
        error instanceof Error && error.message === "NETWORK_ERROR"
          ? "library.artistAvatar.tagNetwork"
          : "library.artistAvatar.toastActionFailed",
      ),
    );
  } finally {
    actionBusy.value = false;
  }
};

/**
 * 拉取候选（排除当前已用来源）；响应按歌手快照与代次校验，不覆盖已切换歌手的列表
 * （single 模式与 batch 行内手动编辑共用）
 */
const loadCandidates = async (): Promise<void> => {
  if (!editingArtist.value || actionBusy.value) return;
  const token = ++candidateToken;
  const name = editingArtist.value;
  candidatesLoading.value = true;
  candidatesError.value = false;
  try {
    const exclude = singleRecord.value?.providerId ? [singleRecord.value.providerId] : [];
    const list = await getCandidates(name, exclude);
    if (token !== candidateToken || editingArtist.value !== name || !props.open) return;
    candidates.value = list;
  } catch {
    if (token !== candidateToken || editingArtist.value !== name) return;
    candidatesError.value = true;
    candidates.value = [];
  } finally {
    if (token === candidateToken) candidatesLoading.value = false;
  }
};

/** 应用候选：主进程按身份重取并锁定 */
const handleApplyCandidate = (candidate: ArtistAvatarCandidate): void => {
  runAction(async () => {
    const name = editingArtist.value;
    if (!name) return;
    applyingKey.value = candidate.platform + ":" + candidate.id;
    try {
      const record = await applyCandidate(name, candidate);
      if (record) {
        toast.success(t("library.artistAvatar.toastApplied"));
        if (editingArtist.value === name && props.open) loadCandidates();
      }
    } finally {
      applyingKey.value = "";
    }
  });
};

/** 平台展示名（四源官方标签） */
const platformLabel = (platform: ArtistAvatarCandidate["platform"]): string =>
  t(`library.artistAvatar.${platform}`);

/** 从本地文件选择（主进程弹选择器，图片复制进持久目录并锁定） */
const handlePickLocal = (): void => {
  runAction(async () => {
    const name = editingArtist.value;
    if (!name) return;
    const record = await pickLocalImage(name);
    if (record) toast.success(t("library.artistAvatar.toastApplied"));
  });
};

/** 刷新：自动结果不覆盖手动锁定记录 */
const handleRefresh = (): void => {
  runAction(async () => {
    const name = editingArtist.value;
    if (!name) return;
    const record = await refreshRecord(name);
    if (!record) {
      toast.error(t("library.artistAvatar.toastRefreshFailed"));
    } else if (record.locked) {
      toast.info(t("library.artistAvatar.lockedNoOverwrite"));
    } else {
      toast.success(
        record.status === "ready"
          ? t("library.artistAvatar.toastRefreshed")
          : t("library.artistAvatar.toastRefreshMiss"),
      );
    }
    if (editingArtist.value === name && props.open) loadCandidates();
  });
};

/** 锁定/解锁 */
const handleToggleLock = (): void => {
  runAction(async () => {
    const name = editingArtist.value;
    if (!name) return;
    const next = !(singleRecord.value?.locked ?? false);
    const record = await setLocked(name, next);
    if (record) {
      toast.success(
        next ? t("library.artistAvatar.toastLocked") : t("library.artistAvatar.toastUnlocked"),
      );
    }
  });
};

/** 对话框标题：batch 行内手动编辑时切为该歌手的单个更换标题 */
const dialogTitle = computed(() => {
  if (props.mode === "batch") {
    return editingArtist.value
      ? t("library.artistAvatar.singleTitle", { name: editingArtist.value })
      : t("library.artistAvatar.batchTitle");
  }
  return t("library.artistAvatar.singleTitle", { name: props.artistName ?? "" });
});

/** 打开、模式或歌手变化时初始化：batch 自动开始，single 拉候选 */
watch(
  () => [props.open, props.mode, props.artistName] as const,
  ([open, mode], previous) => {
    if (!open) {
      manualArtist.value = null;
      if (batchRunning.value) stopBatchFill();
      return;
    }
    if (mode === "batch") {
      if (!batchRunning.value) startBatchFill();
      return;
    }
    // 首次打开或切换歌手时重新拉候选（代次守卫丢弃迟到响应）
    const prevArtist = previous?.[2];
    if (
      !previous ||
      previous[0] !== open ||
      previous[1] !== mode ||
      prevArtist !== props.artistName
    ) {
      loadCandidates();
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  if (batchRunning.value) cancelQueue();
  unsubscribeResolved?.();
  unsubscribeError?.();
});

// KeepAlive：对话框随页面隐藏时不再显示运行态；在途项完成仍会保存
onDeactivated(() => {
  if (batchRunning.value) {
    batchRunning.value = false;
    batchStopped.value = true;
  }
});

/** 按失败原因显示标签，避免把平台异常误报为没有歌手 */
const missingLabel = (record?: ArtistAvatarRecord): string =>
  t(
    record?.missReason === "network"
      ? "library.artistAvatar.tagNetwork"
      : record?.missReason === "invalid"
        ? "library.artistAvatar.tagInvalid"
        : "library.artistAvatar.tagMissing",
  );

/** 目标行的状态标签 */
const targetStatus = (
  name: string,
): {
  type: "done" | "missing" | "locked" | "pending" | "waiting";
  record?: ArtistAvatarRecord;
} => {
  const record = libraryStore.getArtistAvatarRecord(name);
  const settled = settledKeys.value.has(name.trim().toLowerCase());
  if (hasAvatar(record)) {
    return { type: record?.locked ? "locked" : "done", record };
  }
  if (record?.status === "missing" && settled) return { type: "missing", record };
  if (record?.status === "pending" && !settled) return { type: "pending", record };
  return { type: settled ? "missing" : "waiting", record };
};

/** 打开对话框（透传给 SDialog） */
const setOpen = (value: boolean): void => {
  emit("update:open", value);
};
</script>

<template>
  <SDialog
    :open="open"
    :title="dialogTitle"
    :description="t('library.artistAvatar.description')"
    width="620px"
    @update:open="setOpen"
  >
    <!-- 批量补齐（行内手动编辑时整块让位给单个编辑视图） -->
    <div v-if="mode === 'batch' && !editingArtist" class="flex flex-col gap-3">
      <div class="flex items-center gap-2 flex-wrap">
        <SButton
          type="primary"
          variant="secondary"
          class="shrink-0"
          :disabled="batchRunning"
          @click="startBatchFill"
        >
          <template #icon><IconLucidePlay class="size-4" /></template>
          {{ t("library.artistAvatar.batchStart") }}
        </SButton>
        <SButton v-if="batchRunning" variant="tertiary" class="shrink-0" @click="stopBatchFill">
          <template #icon><IconLucideSquare class="size-3.5" /></template>
          {{ t("library.artistAvatar.batchStop") }}
        </SButton>
        <span v-if="batchStopped" class="text-xs text-on-surface-variant/60">
          {{ t("library.artistAvatar.batchStoppedHint") }}
        </span>
      </div>

      <!-- 进度 -->
      <div v-if="batchRunning" class="flex items-center gap-2 text-sm text-on-surface-variant">
        <SLoading class="size-3.5 text-primary shrink-0" />
        <span class="truncate">
          {{
            currentTarget
              ? t("library.artistAvatar.batchCurrent", { name: currentTarget })
              : t("library.artistAvatar.batchWaiting")
          }}
        </span>
        <span class="ml-auto shrink-0 tabular-nums text-on-surface-variant/70">
          {{ settledCount }}/{{ batchTargets.length }} · {{ percent }}%
        </span>
      </div>
      <div
        v-else-if="batchTargets.length > 0"
        class="flex items-center gap-x-3 gap-y-1 flex-wrap text-xs"
      >
        <span class="text-on-surface-variant/70">
          {{ t("library.artistAvatar.batchTotal", { count: batchTargets.length }) }}
        </span>
        <span class="text-green-500">
          {{ t("library.artistAvatar.batchReady", { count: readyCount }) }}
        </span>
        <span class="text-on-surface-variant/50">
          {{ t("library.artistAvatar.batchSettled", { count: settledCount }) }}
        </span>
      </div>

      <!-- 目标列表 -->
      <div
        v-if="batchTargets.length > 0"
        class="max-h-72 overflow-y-auto flex flex-col gap-1 -mx-1 px-1"
      >
        <div
          v-for="name in batchTargets.slice(0, MAX_ROWS)"
          :key="name"
          class="flex items-center gap-2.5 p-2 rounded-lg"
        >
          <IconLucideCircleCheck
            v-if="targetStatus(name).type === 'done'"
            class="size-4 shrink-0 text-green-500"
          />
          <IconLucideLock
            v-else-if="targetStatus(name).type === 'locked'"
            class="size-4 shrink-0 text-primary"
          />
          <IconLucideCircleAlert
            v-else-if="targetStatus(name).type === 'missing'"
            class="size-4 shrink-0 text-on-surface-variant/40"
          />
          <SLoading
            v-else-if="targetStatus(name).type === 'pending'"
            class="size-4 shrink-0 text-primary/70"
          />
          <div v-else class="w-4 shrink-0" />
          <div class="flex-1 min-w-0 text-sm text-on-surface truncate">{{ name }}</div>
          <STag
            v-if="targetStatus(name).type === 'locked'"
            size="small"
            round
            type="primary"
            variant="soft"
          >
            <template #icon><IconLucideLock class="size-3" /></template>
            {{ t("library.artistAvatar.tagLocked") }}
          </STag>
          <STag
            v-else-if="targetStatus(name).type === 'done'"
            size="small"
            round
            type="success"
            variant="soft"
          >
            {{ t("library.artistAvatar.tagDone") }}
          </STag>
          <STag
            v-else-if="targetStatus(name).type === 'missing'"
            size="small"
            round
            type="default"
            variant="soft"
          >
            {{ missingLabel(targetStatus(name).record) }}
          </STag>
          <STag
            v-else-if="targetStatus(name).type === 'pending'"
            size="small"
            round
            type="info"
            variant="soft"
          >
            {{ t("library.artistAvatar.tagPending") }}
          </STag>
          <STag v-else size="small" round type="default" variant="soft">
            {{ t("library.artistAvatar.tagWaiting") }}
          </STag>
          <!-- 行内手动入口：切到该歌手的候选/本地图片编辑，批量进度保持 -->
          <SButton
            variant="tertiary"
            class="shrink-0"
            :aria-label="t('library.artistAvatar.batchManualAria', { name })"
            @click="openManualEdit(name)"
          >
            <template #icon><IconLucideImagePlus class="size-4" /></template>
            {{ t("library.artistAvatar.batchManual") }}
          </SButton>
        </div>
        <div
          v-if="batchTargets.length > MAX_ROWS"
          class="text-xs text-on-surface-variant/50 text-center py-1"
        >
          {{ t("library.artistAvatar.moreRows", { count: batchTargets.length - MAX_ROWS }) }}
        </div>
      </div>

      <div v-else-if="!batchRunning" class="py-6 text-center text-sm text-on-surface-variant/50">
        {{ t("library.artistAvatar.batchNothing") }}
      </div>
    </div>

    <!-- 单个更换（single 模式或 batch 行内手动编辑） -->
    <div v-else class="flex flex-col gap-4">
      <!-- 当前头像与操作 -->
      <div class="flex items-center gap-4">
        <SImg
          :src="singleRecord?.avatar"
          class="size-20 rounded-full shrink-0"
          :alt="editingArtist ?? ''"
        />
        <div class="flex-1 min-w-0 flex flex-col gap-1.5">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-sm font-medium text-on-surface truncate">{{ editingArtist }}</span>
            <STag v-if="singleRecord?.locked" size="small" round type="primary" variant="soft">
              <template #icon><IconLucideLock class="size-3" /></template>
              {{ t("library.artistAvatar.tagLocked") }}
            </STag>
            <STag
              v-else-if="singleRecord && singleRecord.status === 'ready'"
              size="small"
              round
              type="success"
              variant="soft"
            >
              {{ t("library.artistAvatar.tagDone") }}
            </STag>
            <STag
              v-else-if="singleRecord && singleRecord.status === 'missing'"
              size="small"
              round
              type="default"
              variant="soft"
            >
              {{ missingLabel(singleRecord ?? undefined) }}
            </STag>
            <STag
              v-if="singleRecord?.lockSource === 'manual-image'"
              size="small"
              round
              type="info"
              variant="soft"
            >
              {{ t("library.artistAvatar.tagLocalImage") }}
            </STag>
            <STag
              v-else-if="singleRecord?.lockSource === 'manual-candidate'"
              size="small"
              round
              type="info"
              variant="soft"
            >
              {{ t("library.artistAvatar.tagCandidate") }}
            </STag>
          </div>
          <div class="text-xs text-on-surface-variant/60 leading-relaxed">
            {{ t("library.artistAvatar.lockHint") }}
          </div>
        </div>
      </div>

      <!-- 操作行 -->
      <div class="flex items-center gap-2 flex-wrap">
        <SButton v-if="mode === 'batch'" variant="tertiary" class="shrink-0" @click="backToBatch">
          <template #icon><IconLucideArrowLeft class="size-4" /></template>
          {{ t("library.artistAvatar.backToBatch") }}
        </SButton>
        <SButton
          variant="secondary"
          class="shrink-0"
          :disabled="actionBusy"
          @click="handlePickLocal"
        >
          <template #icon><IconLucideFolderOpen class="size-4" /></template>
          {{ t("library.artistAvatar.pickLocal") }}
        </SButton>
        <SButton variant="secondary" class="shrink-0" :disabled="actionBusy" @click="handleRefresh">
          <template #icon><IconLucideRefreshCw class="size-4" /></template>
          {{ t("library.artistAvatar.refreshBtn") }}
        </SButton>
        <SButton
          variant="secondary"
          class="shrink-0"
          :disabled="actionBusy"
          @click="handleToggleLock"
        >
          <template #icon>
            <IconLucideLockOpen v-if="singleRecord?.locked" class="size-4" />
            <IconLucideLock v-else class="size-4" />
          </template>
          {{
            singleRecord?.locked
              ? t("library.artistAvatar.menuUnlock")
              : t("library.artistAvatar.menuLock")
          }}
        </SButton>
      </div>

      <!-- 官方候选 -->
      <div class="flex flex-col gap-2">
        <div class="text-sm text-on-surface-variant">
          {{ t("library.artistAvatar.candidatesTitle") }}
        </div>
        <SLoading v-if="candidatesLoading" class="size-4 text-primary" />
        <div v-else-if="candidatesError" class="flex items-center gap-2 text-xs text-red-400 py-1">
          {{ t("library.artistAvatar.candidatesError") }}
          <SButton variant="tertiary" class="shrink-0" @click="loadCandidates">
            {{ t("library.artistAvatar.candidatesRetry") }}
          </SButton>
        </div>
        <div v-else-if="candidates.length > 0" class="grid grid-cols-3 gap-3">
          <button
            v-for="candidate in candidates"
            :key="candidate.platform + ':' + candidate.id"
            type="button"
            :aria-label="
              t('library.artistAvatar.chooseCandidate', {
                name: candidate.name,
                platform: platformLabel(candidate.platform),
              })
            "
            class="min-w-0 flex flex-col items-center gap-1.5 p-3 rounded-xl border border-solid border-on-surface/10 bg-on-surface/3 text-on-surface cursor-pointer transition-colors hover:bg-on-surface/8 focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-50 disabled:cursor-wait"
            :disabled="actionBusy || applyingKey === candidate.platform + ':' + candidate.id"
            @click="handleApplyCandidate(candidate)"
          >
            <SImg :src="candidate.avatar" class="size-16 rounded-full" :alt="candidate.name" />
            <span class="text-xs text-on-surface truncate w-full text-center">
              {{ candidate.name }}
            </span>
            <STag size="tiny" round type="default" variant="soft">
              {{ platformLabel(candidate.platform) }}
            </STag>
          </button>
        </div>
        <div v-else class="text-xs text-on-surface-variant/50 py-2">
          {{ t("library.artistAvatar.candidatesEmpty") }}
        </div>
      </div>
    </div>

    <template #footer="{ close }">
      <div class="flex items-center justify-between w-full">
        <span v-if="mode === 'batch'" class="text-xs text-on-surface-variant/50">
          {{ t("library.artistAvatar.batchPersistHint") }}
        </span>
        <span v-else />
        <SButton variant="tertiary" @click="close">{{ t("common.close") }}</SButton>
      </div>
    </template>
  </SDialog>
</template>
