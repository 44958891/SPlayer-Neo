<script setup lang="ts">
defineOptions({ name: "MvPage" });

import {
  isMvPlaybackPlatform,
  mvKey,
  type MvInfo,
  type MvPlayback,
  type MvStream,
  type MvReference,
} from "@shared/types/mv";
import { ALL_PLATFORMS, PLATFORM_NAME, isPlatform, type Platform } from "@shared/types/platform";
import { ensureMvForTrack, mvInfoToTrack } from "@/services/mvNavigation";
import type { Track } from "@shared/types/player";
import type { MvVideoControls } from "@/composables/mv/useMvPlaybackSession";
import { fetchMvInfo, fetchMvUrl } from "@/apis/mv";
import { useMvFavoritesStore } from "@/stores/mvFavorites";
import { useMvPlaybackSession } from "@/composables/mv/useMvPlaybackSession";
import { toast } from "@/composables/useToast";
import { formatDate } from "@/utils/time";
import { formatCompact, formatFileSize } from "@/utils/format";
import MvVideoPlayer from "@/components/mv/MvVideoPlayer.vue";
import MvComments from "@/components/mv/MvComments.vue";
import MvFavorites from "@/components/mv/MvFavorites.vue";
import MvDownloads from "@/components/mv/MvDownloads.vue";
import IconLucideHeart from "~icons/lucide/heart";
import IconLucideDownload from "~icons/lucide/download";
import IconLucideFolderOpen from "~icons/lucide/folder-open";
import IconLucideStar from "~icons/lucide/star";

const { t, te, locale } = useI18n();
const route = useRoute();
const router = useRouter();

const favoriteStore = useMvFavoritesStore();
const session = useMvPlaybackSession();

/** 路由 vid；缺失时展示收藏列表视图 */
const vid = computed(() => (typeof route.params.vid === "string" ? route.params.vid : ""));
const source = computed<Platform>(() =>
  isPlatform(String(route.params.source ?? "")) ? (route.params.source as Platform) : "qqmusic",
);
const reference = computed<MvReference>(() => ({ source: source.value, vid: vid.value }));
const referenceKey = computed(() => mvKey(reference.value));
const platformOptions = computed(() =>
  ALL_PLATFORMS.map((platform) => ({
    value: platform,
    label: isMvPlaybackPlatform(platform)
      ? PLATFORM_NAME[platform]
      : PLATFORM_NAME[platform] + " · " + t("mv.temporarilyUnavailable"),
    disabled: !isMvPlaybackPlatform(platform),
  })),
);
const switchingPlatform = ref(false);
const matchingTrack = shallowRef<Track | null>(null);

const info = shallowRef<MvInfo | null>(null);
const playback = shallowRef<MvPlayback | null>(null);
const infoLoading = ref(false);
const urlLoading = ref(false);
const infoError = ref("");
const urlError = ref("");
/** vid 加载代数：切换/卸载后丢弃迟到响应 */
let vidEpoch = 0;
/** 组件已卸载：丢弃一切在途加载与会话进入 */
let disposed = false;

/** 下载清晰度弹窗 */
const showDownloadQuality = ref(false);
/** 正在提交的清晰度；提交期间禁止重复下载 */
const downloadingQualityId = ref("");
/** 下载目录；null 表示走主进程默认目录 */
const chosenDir = ref<string | null>(null);
/** 下载任务抽屉 */
const showDownloads = ref(false);

const playerRef = ref<InstanceType<typeof MvVideoPlayer> | null>(null);

/** 暴露给互斥会话的播放控制句柄（句柄惰性读 playerRef） */
const playerControls: MvVideoControls = {
  play: () => playerRef.value?.play(),
  pause: () => playerRef.value?.pause(),
  seek: (positionMs) => playerRef.value?.seek(positionMs),
  setVolume: (volume) => playerRef.value?.setVolume(volume),
};

/** 下载清晰度选项：仅展示实际可下载的 MP4 流 */
const qualityOptions = computed(() =>
  (playback.value?.streams ?? [])
    .filter((stream) => stream.format === "mp4")
    .map((stream: MvStream) => ({
      value: stream.id,
      label: stream.label,
      size: stream.sizeBytes != null ? formatFileSize(stream.sizeBytes) : "",
    })),
);

const isFavorite = computed(() => (info.value ? favoriteStore.isFavorite(info.value) : false));

/**
 * 加载 MV 信息；过期响应丢弃；成功后等待互斥会话进入，
 * 会话被拒/失败时不拉 mv_url（不自动起播），展示通用错误
 * @param target - 平台与视频身份
 * @param epoch - 发起时的加载代数
 */
const openMv = async (target: MvReference, epoch: number): Promise<void> => {
  infoLoading.value = true;
  infoError.value = "";
  try {
    if (!isMvPlaybackPlatform(target.source)) {
      infoError.value = t("mv.platformUnavailable");
      return;
    }
    const result = await fetchMvInfo(target);
    if (epoch !== vidEpoch || disposed) return;
    info.value = result;
    matchingTrack.value = mvInfoToTrack(result);
  } catch {
    if (epoch !== vidEpoch || disposed) return;
    // 不透传原始错误（可能含播放地址），仅展示通用文案
    infoError.value = t("mv.infoError");
    return;
  } finally {
    if (epoch === vidEpoch && !disposed) infoLoading.value = false;
  }
  await ensureSessionThenLoadUrl(target, epoch);
};

/**
 * 进入互斥会话；拿到有效令牌后才加载播放地址。
 * 会话被拒展示通用错误且不加载流；晚于卸载/换 vid 的进入由桥内代数自动释放令牌
 * @param id - MV 的 vid
 * @param epoch - 发起时的加载代数
 */
const ensureSessionThenLoadUrl = async (target: MvReference, epoch: number): Promise<void> => {
  const mv = info.value ?? { ...target, title: t("mv.name"), artists: [] };
  const token = await session.enter(mv, playerControls);
  if (epoch !== vidEpoch || disposed) return;
  if (!token) {
    urlError.value = t("mv.sessionDenied");
    return;
  }
  await loadUrl(target, epoch);
};

/**
 * 加载 MV 播放地址；过期响应丢弃，错误仅展示通用文案
 * @param id - MV 的 vid
 * @param epoch - 发起时的加载代数
 */
const loadUrl = async (target: MvReference, epoch: number): Promise<void> => {
  urlLoading.value = true;
  urlError.value = "";
  try {
    const result = await fetchMvUrl(target);
    if (epoch !== vidEpoch || disposed) return;
    playback.value = result;
  } catch {
    if (epoch !== vidEpoch || disposed) return;
    // 不透传原始错误（可能含签名地址），仅展示通用文案
    urlError.value = t("mv.urlError");
  } finally {
    if (epoch === vidEpoch && !disposed) urlLoading.value = false;
  }
};

/** 重试播放：重新进入会话后再拉 mv_url（覆盖会话被拒与地址失效两种场景） */
const retryPlayback = (): void => {
  if (vid.value) void ensureSessionThenLoadUrl(reference.value, vidEpoch);
};

/** 重试 MV 信息加载（成功后继续拉取播放地址） */
const retryInfo = (): void => {
  if (vid.value) void openMv(reference.value, vidEpoch);
};

watch(
  referenceKey,
  () => {
    const target = reference.value;
    const epoch = ++vidEpoch;
    showDownloadQuality.value = false;
    downloadingQualityId.value = "";
    info.value = null;
    matchingTrack.value = null;
    playback.value = null;
    infoError.value = "";
    urlError.value = "";
    if (!target.vid) {
      // 离开 MV 详情（回列表/离开路由）：退出互斥会话
      void session.leave();
      return;
    }
    void favoriteStore.load().catch(() => {});
    void openMv(target, epoch);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  // 失效未决 fetch / 在途 session enter，并退出互斥会话
  disposed = true;
  vidEpoch += 1;
  void session.leave();
});

/** 打开我的 MV 收藏列表 */
const openFavorites = (): void => {
  router.push({ name: "mv", params: { source: source.value } });
};

/**
 * 收藏列表点选 MV，跳转详情
 * @param id - MV 的 vid
 */
const selectFavorite = (target: MvReference): void => {
  router.push({ name: "mv", params: { source: target.source, vid: target.vid } });
};

/** 在指定平台按当前歌曲匹配 MV，仅成功且页面未切换时跳转
 * @param value - 用户选中的平台
 */
const switchPlatform = async (value: string | number | boolean): Promise<void> => {
  if (
    !isPlatform(String(value)) ||
    value === source.value ||
    switchingPlatform.value ||
    !matchingTrack.value
  )
    return;
  const targetSource = value as Platform;
  const key = referenceKey.value;
  switchingPlatform.value = true;
  try {
    const target = await ensureMvForTrack(
      matchingTrack.value,
      targetSource,
      () => !disposed && key === referenceKey.value,
    );
    if (disposed || key !== referenceKey.value) return;
    if (!target) return;
    await router.push({ name: "mv", params: { source: target.source, vid: target.vid } });
  } catch {
    if (!disposed && key === referenceKey.value) toast.error(t("mv.matchFailed"));
  } finally {
    if (!disposed) switchingPlatform.value = false;
  }
};

/** 收藏/取消收藏当前 MV */
const toggleFavorite = async (): Promise<void> => {
  const current = info.value;
  if (!current) return;
  try {
    if (isFavorite.value) await favoriteStore.remove(current);
    else await favoriteStore.add(toRaw(current));
  } catch {
    toast.error(t("mv.favoriteFailed"));
  }
};

/** 选择下载目录（可选；不选走主进程默认目录） */
const pickDir = async (): Promise<void> => {
  try {
    const dir = await window.api.mv.pickDownloadDir();
    if (dir) chosenDir.value = dir;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
};

/**
 * 将下载错误码映射为本地化文案；未知码原样展示
 * @param message - 主进程返回的错误码或消息
 * @returns 本地化错误文案
 */
const mvErrorText = (message: string): string => {
  const key = `mv.downloadErrors.${message}`;
  return te(key) ? t(key) : message;
};

/**
 * 点选清晰度后创建下载任务；切换 MV 后忽略旧请求的界面更新
 * @param qualityId - 当前 MV 的实际 MP4 清晰度标识
 */
const startDownload = async (qualityId: string): Promise<void> => {
  const id = vid.value;
  if (
    !id ||
    !showDownloadQuality.value ||
    downloadingQualityId.value ||
    !qualityOptions.value.some((option) => option.value === qualityId)
  ) {
    return;
  }
  const epoch = vidEpoch;
  downloadingQualityId.value = qualityId;
  try {
    await window.api.mv.startDownload({
      source: source.value,
      vid: id,
      qualityId,
      dir: chosenDir.value ?? undefined,
    });
    if (epoch !== vidEpoch || disposed) return;
    showDownloadQuality.value = false;
    toast.success(t("mv.downloadStarted"));
    showDownloads.value = true;
  } catch (err) {
    if (epoch !== vidEpoch || disposed) return;
    toast.error(mvErrorText(err instanceof Error ? err.message : t("mv.downloadFailed")));
  } finally {
    if (epoch === vidEpoch && !disposed) downloadingQualityId.value = "";
  }
};

/**
 * 播放器状态变化 → 互斥会话
 * @param state - 播放状态快照
 */
const onPlayerStateChange = (state: { playing: boolean; positionMs: number; durationMs: number }) =>
  session.notifyState(state);

/** 播放结束 → 互斥会话 */
const onPlayerEnded = (): void => session.notifyEnded();

/**
 * 播放器内错误 → 展示重试覆盖层
 * @param message - 错误文案
 */
const onPlayerError = (message: string): void => {
  urlError.value = message;
};
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <!-- 顶栏 -->
    <div class="shrink-0 px-5 pt-2 pb-3">
      <div class="flex items-center gap-3">
        <h1 class="min-w-0 flex-1 truncate text-2xl font-bold text-on-surface">
          {{ vid ? (info?.title ?? t("mv.name")) : t("mv.favoritesTitle") }}
        </h1>
        <div v-if="vid" class="flex shrink-0 items-center gap-2">
          <span class="text-xs text-on-surface-variant">{{ t("mv.platform") }}</span>
          <div class="w-32">
            <SSelect
              :model-value="source"
              :options="platformOptions"
              :disabled="!matchingTrack || switchingPlatform"
              @update:model-value="switchPlatform"
            />
          </div>
          <SLoading v-if="switchingPlatform" class="size-4 text-primary" />
        </div>
        <SButton variant="secondary" round size="small" @click="openFavorites">
          <template #icon><IconLucideStar /></template>
          {{ t("mv.myFavorites") }}
        </SButton>
        <SButton v-if="vid" variant="secondary" round size="small" @click="showDownloads = true">
          <template #icon><IconLucideFolderOpen /></template>
          {{ t("mv.downloads") }}
        </SButton>
      </div>
    </div>

    <!-- 收藏列表视图（无 vid） -->
    <div v-if="!vid" class="min-h-0 flex-1 px-5 pb-5">
      <MvFavorites @select="selectFavorite" />
    </div>

    <!-- MV 详情视图 -->
    <div v-else class="min-h-0 flex-1 overflow-y-auto px-5 pb-8">
      <div class="mx-auto flex max-w-[960px] flex-col gap-4">
        <MvVideoPlayer
          ref="playerRef"
          :playback="playback"
          :poster="info?.cover"
          :loading="urlLoading"
          :error="urlError"
          @retry="retryPlayback"
          @error="onPlayerError"
          @state-change="onPlayerStateChange"
          @ended="onPlayerEnded"
        />

        <!-- 信息与操作 -->
        <div v-if="infoLoading && !info" class="flex justify-center py-8">
          <SLoading class="text-4xl text-primary/70" />
        </div>
        <div
          v-else-if="infoError && !info"
          class="flex flex-col items-center gap-3 py-8 text-on-surface-variant"
        >
          <div class="text-sm">{{ infoError }}</div>
          <SButton variant="outline" @click="retryInfo">
            {{ t("common.retry") }}
          </SButton>
        </div>
        <div v-else-if="info" class="flex flex-col gap-3">
          <div class="flex items-start justify-between gap-4">
            <div class="min-w-0">
              <h2 class="text-xl font-semibold text-on-surface">{{ info.title }}</h2>
              <div class="mt-1 truncate text-sm text-on-surface-variant">
                {{ info.artists.map((artist) => artist.name).join(" / ") }}
              </div>
              <div class="mt-1 flex flex-wrap gap-3 text-xs text-on-surface-variant/70">
                <span v-if="info.publishTime">
                  {{ t("mv.publishAt", { date: formatDate(info.publishTime) }) }}
                </span>
                <span v-if="info.playCount != null">
                  {{ t("mv.playCount", { count: formatCompact(info.playCount, locale) }) }}
                </span>
              </div>
            </div>
          </div>
          <p v-if="info.description" class="text-sm leading-6 text-on-surface-variant">
            {{ info.description }}
          </p>

          <div class="flex flex-wrap items-center gap-3">
            <SButton
              variant="secondary"
              round
              size="small"
              :disabled="qualityOptions.length === 0"
              :loading="urlLoading"
              @click="showDownloadQuality = true"
            >
              <template #icon><IconLucideDownload /></template>
              {{ t("mv.download") }}
            </SButton>
            <SButton v-if="chosenDir" variant="secondary" round size="small" @click="pickDir">
              {{ chosenDir }}
            </SButton>
            <SButton v-else variant="secondary" round size="small" @click="pickDir">
              {{ t("mv.defaultDir") }}
            </SButton>
            <SButton variant="secondary" round size="small" @click="toggleFavorite">
              <template #icon>
                <IconLucideHeart :class="isFavorite ? 'text-danger' : ''" />
              </template>
              {{ isFavorite ? t("mv.favorited") : t("mv.favorite") }}
            </SButton>
          </div>
        </div>

        <!-- 评论区 -->
        <div v-if="info" class="scroll-mt-4">
          <MvComments :vid="vid" :source="source" :supported="info.commentsSupported === true" />
        </div>
      </div>
    </div>

    <SDialog
      v-model:open="showDownloadQuality"
      :title="t('mv.downloadQualityTitle')"
      :description="t('mv.downloadQualityHint')"
      width="min(460px, calc(100vw - 32px))"
      destroy-on-close
    >
      <div class="flex flex-col gap-3">
        <SCard size="small" radius="lg" variant="settings">
          <p class="truncate font-medium text-on-surface">{{ info?.title }}</p>
          <p class="mt-1 truncate text-xs text-on-surface-variant">
            {{ info?.artists.map((artist) => artist.name).join(" / ") }}
          </p>
        </SCard>
        <div class="flex items-center gap-1.5">
          <span class="h-3 w-1 rounded-full bg-primary" aria-hidden="true" />
          <h4 class="text-sm font-semibold text-on-surface">{{ t("mv.quality") }}</h4>
        </div>
        <div class="flex flex-col gap-2">
          <button
            v-for="option in qualityOptions"
            :key="option.value"
            type="button"
            :disabled="Boolean(downloadingQualityId)"
            class="flex w-full cursor-pointer items-center gap-3 rounded-lg border border-solid border-outline-variant/30 bg-surface-panel px-4 py-3 text-left transition-colors enabled:hover:border-primary/40 enabled:hover:bg-primary/8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-wait disabled:opacity-60"
            @click="startDownload(option.value)"
          >
            <span class="flex-1 font-medium text-on-surface">{{ option.label }}</span>
            <span v-if="option.size" class="text-xs tabular-nums text-on-surface-variant">
              {{ option.size }}
            </span>
            <SLoading v-if="downloadingQualityId === option.value" class="size-4 text-primary" />
            <IconLucideDownload v-else class="size-4 text-on-surface-variant" />
          </button>
        </div>
      </div>
      <template #footer="{ close }">
        <SButton variant="secondary" :disabled="Boolean(downloadingQualityId)" @click="close">
          {{ t("common.cancel") }}
        </SButton>
      </template>
    </SDialog>

    <!-- 下载任务抽屉 -->
    <SDrawer v-model:open="showDownloads" side="right" width="400px" :title="t('mv.downloads')">
      <MvDownloads />
    </SDrawer>
  </div>
</template>
