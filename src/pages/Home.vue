<script setup lang="ts">
defineOptions({ name: "Home" });

import type { Track } from "@shared/types/player";
import { onBeforeRouteLeave } from "vue-router";
import type { CoverItem } from "@/types/artist";
import { PLATFORM_NAME } from "@shared/types/platform";
import type { DiscoveryGenre } from "@/utils/discoveryGenre";
import { DISCOVERY_GENRE_OPTIONS } from "@/utils/discoveryGenre";
import { toast } from "@/composables/useToast";
import { useHomeHeader } from "@/composables/home/useHomeHeader";
import { useDailyRecommend } from "@/composables/home/useDailyRecommend";
import { useContinueListening } from "@/composables/home/useContinueListening";
import { useQuickActions } from "@/composables/home/useQuickActions";
import { useHomeDiscover } from "@/composables/home/useHomeDiscover";
import { useFloatingPlayerBar } from "@/composables/useFloatingPlayerBar";
import { useSettingsStore } from "@/stores/settings";
import { navigateToPlaylist, navigateToArtist } from "@/utils/navigate";
import * as player from "@/core/player";

const { t } = useI18n();
const { isFloatingBar } = useFloatingPlayerBar();
const settings = useSettingsStore();

/** 头部 */
const { greetingTitle, greetingSub, headerStats, load: loadHeader } = useHomeHeader();
/** 重点推荐 */
const {
  hero,
  loading: heroLoading,
  previewTracks: heroPreview,
  playAll: playHero,
  addToQueue: addHeroToQueue,
  load: loadHero,
} = useDailyRecommend();
/** 快捷入口 */
const { quickActions } = useQuickActions();
/** 继续聆听 / 反复聆听 */
const {
  items: continueItems,
  title: continueTitle,
  subtitle: continueSubtitle,
  load: loadContinue,
} = useContinueListening();

/** 推荐内容：发现歌单 / 雷达 / 歌手；风格变化由组合式函数内部监听并只刷新本区块 */
const {
  recommendPlaylists,
  recommendTitle,
  recommendSubtitle,
  playlistsLoading,
  playlistsError,
  unavailablePlatforms,
  ensurePlaylists,
  refreshPlaylists,
  radarPlaylists,
  artists,
  load: loadDiscover,
} = useHomeDiscover(computed(() => settings.home.discoveryGenre));

/** 风格选择项：label 走 i18n，菜单文案随语言切换 */
const genreOptions = computed(() =>
  DISCOVERY_GENRE_OPTIONS.map((option) => ({ value: option.genre, label: t(option.labelKey) })),
);

/**
 * 切换发现歌单的检索风格，写入设置持久化，重取本区块由组合式函数监听完成
 * @param value - 新选中的风格 key
 */
const handleGenreChange = (value: string | number | boolean): void => {
  settings.home.discoveryGenre = value as DiscoveryGenre;
};

onMounted(() => {
  void loadHeader();
  void loadHero();
  void loadContinue();
  void loadDiscover();
});

/** 首页使用独立滚动容器，位置随 KeepAlive 实例保存 */
const homeScrollRef = shallowRef<HTMLElement | null>(null);
let savedScrollTop = 0;
let homeActive = true;

/** 仅在首页可见时记录位置，避免离场时的容器归零覆盖记录 */
const rememberHomeScroll = (): void => {
  if (homeActive && homeScrollRef.value) savedScrollTop = homeScrollRef.value.scrollTop;
};

onBeforeRouteLeave(() => {
  rememberHomeScroll();
  homeActive = false;
});
onDeactivated(() => {
  homeActive = false;
});
onActivated(async () => {
  homeActive = true;
  void ensurePlaylists();
  await nextTick();
  if (homeActive && homeScrollRef.value) homeScrollRef.value.scrollTop = savedScrollTop;
});

/**
 * 手动更换发现歌单，仅刷新当前区块
 * @returns 刷新完成后保留现有位置和其他推荐内容
 */
const shufflePlaylists = async (): Promise<void> => {
  if (playlistsLoading.value) return;
  const requestedGenre = settings.home.discoveryGenre;
  const refreshed = await refreshPlaylists();
  if (!homeActive || requestedGenre !== settings.home.discoveryGenre) return;
  if (!refreshed) {
    toast.warning(t(playlistsError.value ?? "home.discovery.refreshFailed"));
  }
};

/** 可用平台不足时说明来源与当前数量 */
const discoveryNotice = computed(() => {
  if (playlistsError.value) return t(playlistsError.value);
  const notices: string[] = [];
  if (unavailablePlatforms.value.length > 0) {
    notices.push(
      t("home.discovery.partial", {
        platforms: unavailablePlatforms.value.map((source) => PLATFORM_NAME[source]).join(" / "),
      }),
    );
  }
  if (recommendPlaylists.value.length > 0 && recommendPlaylists.value.length < 25) {
    notices.push(t("home.discovery.shortfall", { count: recommendPlaylists.value.length }));
  }
  return notices.join(" · ");
});

/** 拼接歌手名 */
const artistName = (track: Track): string => track.artists.map((artist) => artist.name).join(" / ");

/** 序号补零为两位 */
const trackNo = (index: number): string => String(index + 1).padStart(2, "0");

/**
 * 按卡片真实来源打开歌单，历史网易卡片沿用默认来源
 * @param item - 被点击的歌单摘要
 */
const openPlaylist = (item: CoverItem): void => {
  navigateToPlaylist(item.id, { source: item.source ?? "netease", name: item.title });
};

/** 打开歌手页 */
const openArtist = (item: CoverItem): void => {
  navigateToArtist(item.title, { source: "netease", artistId: item.id });
};
</script>

<template>
  <div ref="homeScrollRef" class="h-full overflow-y-auto" @scroll.passive="rememberHomeScroll">
    <div
      class="mx-auto flex max-w-[1400px] flex-col gap-6 px-6 pt-6"
      :class="isFloatingBar ? 'pb-28' : 'pb-10'"
    >
      <!-- 问候 -->
      <header class="flex items-start justify-between gap-6">
        <div class="min-w-0">
          <h1 class="text-3xl font-bold text-on-surface text-balance">{{ greetingTitle }}</h1>
          <p class="mt-2 text-sm text-on-surface-variant/70">{{ greetingSub }}</p>
        </div>
        <div class="shrink-0 flex items-center gap-6">
          <div v-for="stat in headerStats" :key="stat.label" class="text-right">
            <div class="flex items-baseline justify-end gap-0.5">
              <span class="text-2xl font-bold text-on-surface tabular-nums">{{ stat.value }}</span>
              <span class="text-sm text-on-surface-variant">{{ stat.unit }}</span>
            </div>
            <div class="mt-0.5 text-xs text-on-surface-variant/50">{{ stat.label }}</div>
          </div>
        </div>
      </header>
      <!-- Hero -->
      <SCard v-if="heroLoading || hero" radius="xl" flush class="min-h-40 -mb-3">
        <div class="flex items-stretch gap-4 p-4">
          <!-- 封面 -->
          <div class="size-32 shrink-0 self-center overflow-hidden rounded-lg">
            <SImg :src="hero?.cover" :alt="hero?.title" class="size-full" />
          </div>
          <!-- 信息 -->
          <div class="flex min-w-0 flex-1 flex-col justify-center gap-1.5">
            <STag v-if="hero" type="default" round size="small" class="self-start">
              {{ hero.tag }}
            </STag>
            <h2 class="truncate text-xl font-bold text-on-surface">{{ hero?.title }}</h2>
            <p class="truncate text-sm text-on-surface-variant/70">{{ hero?.subtitle }}</p>
            <div class="mt-0.5 flex flex-wrap items-center gap-2">
              <SButton
                type="primary"
                round
                size="small"
                class="shrink-0 whitespace-nowrap"
                :disabled="heroLoading"
                @click="playHero"
              >
                <template #icon><IconLucidePlay /></template>
                {{ t("home.hero.play") }}
              </SButton>
              <SButton
                variant="secondary"
                round
                size="small"
                class="shrink-0 whitespace-nowrap"
                :disabled="heroLoading"
                @click="addHeroToQueue"
              >
                <template #icon><IconLucidePlus /></template>
                {{ t("home.hero.addQueue") }}
              </SButton>
            </div>
          </div>
          <!-- 队列预览 -->
          <ul
            v-if="heroPreview.length > 0"
            class="hidden w-80 shrink-0 flex-col border-l border-on-surface/8 pl-4 sidebar:flex"
          >
            <li
              v-for="(track, index) in heroPreview"
              :key="`${track.source}:${track.id}`"
              class="flex flex-1 items-center gap-2.5"
            >
              <span class="w-5 shrink-0 text-xs tabular-nums text-on-surface-variant/35">
                {{ trackNo(index) }}
              </span>
              <span class="flex-1 truncate text-sm text-on-surface">{{ track.title }}</span>
              <span class="max-w-24 shrink-0 truncate text-xs text-on-surface-variant/45">
                {{ artistName(track) }}
              </span>
            </li>
          </ul>
        </div>
      </SCard>
      <!-- 快捷入口 -->
      <section class="grid grid-cols-4 gap-3">
        <SCard
          v-for="action in quickActions"
          :key="action.title"
          radius="xl"
          hoverable
          class="flex items-center gap-3"
          @click="action.run()"
        >
          <div
            class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
          >
            <component :is="action.icon" class="size-5" />
          </div>
          <div class="min-w-0">
            <div class="truncate text-sm font-medium text-on-surface">{{ action.title }}</div>
            <div class="truncate text-xs text-on-surface-variant/50">{{ action.desc }}</div>
          </div>
        </SCard>
      </section>
      <!-- 继续聆听 / 反复聆听 -->
      <section class="flex flex-col gap-3">
        <div>
          <h3 class="text-lg font-semibold text-on-surface">{{ continueTitle }}</h3>
          <p v-if="continueSubtitle" class="mt-0.5 text-xs text-on-surface-variant/50">
            {{ continueSubtitle }}
          </p>
        </div>
        <div v-if="continueItems.length > 0" class="grid grid-cols-3 gap-3">
          <SCard
            v-for="(item, index) in continueItems"
            :key="`${item.track.source}:${item.track.id}`"
            radius="xl"
            size="small"
            hoverable
            class="group flex items-center gap-3"
            @click="player.playNow(item.track)"
          >
            <span
              class="w-5 shrink-0 text-center text-sm font-semibold tabular-nums text-on-surface-variant/30"
            >
              {{ trackNo(index) }}
            </span>
            <div class="relative size-12 shrink-0">
              <SImg :src="item.track.cover" :alt="item.track.title" class="size-12 rounded-lg" />
              <div
                class="absolute inset-0 flex items-center justify-center rounded-lg bg-black/45 opacity-0 transition-opacity duration-200 group-hover:opacity-100"
              >
                <IconLucidePlay class="size-5 text-white" />
              </div>
            </div>
            <div class="min-w-0 flex-1">
              <div class="truncate text-sm text-on-surface">{{ item.track.title }}</div>
              <div class="truncate text-xs text-on-surface-variant/50">
                {{ artistName(item.track) }}
              </div>
            </div>
            <span class="shrink-0 text-xs tabular-nums text-on-surface-variant/45 lt-xl:hidden">
              {{ t("home.continue.playCount", { count: item.playCount }, item.playCount) }}
            </span>
          </SCard>
        </div>
        <div
          v-else
          class="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-on-surface/12 py-10 text-on-surface-variant/40"
        >
          <IconLucideHeadphones class="size-7" />
          <span class="text-sm">{{ t("home.continue.empty") }}</span>
        </div>
      </section>
      <!-- 五平台发现歌单 -->
      <section class="flex flex-col gap-3" :aria-busy="playlistsLoading">
        <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div class="min-w-0">
            <h3 class="text-lg font-semibold text-on-surface">{{ recommendTitle }}</h3>
            <p class="mt-0.5 text-xs text-on-surface-variant/50">{{ recommendSubtitle }}</p>
          </div>
          <div class="flex flex-wrap items-center justify-end gap-2">
            <SPopselect
              :model-value="settings.home.discoveryGenre"
              :options="genreOptions"
              align="end"
              @update:model-value="handleGenreChange"
            >
              <template #trigger="{ selected }">
                <SButton
                  v-tooltip="t('home.discovery.genreHint')"
                  variant="secondary"
                  size="small"
                  round
                  class="shrink-0 whitespace-nowrap"
                  :aria-label="t('home.discovery.genreLabel')"
                >
                  <IconLucideMusic class="size-3.5 shrink-0 opacity-60" />
                  {{ selected?.label ?? t("home.discovery.genreLabel") }}
                  <IconLucideChevronDown class="size-3.5 shrink-0 opacity-50" />
                </SButton>
              </template>
            </SPopselect>
            <SButton
              v-tooltip="t('home.discovery.refreshHint')"
              variant="tertiary"
              size="small"
              round
              class="shrink-0"
              :disabled="playlistsLoading"
              :aria-label="t('home.discovery.refreshHint')"
              @click="shufflePlaylists"
            >
              <template #icon>
                <IconLucideRefreshCw :class="{ 'animate-spin': playlistsLoading }" />
              </template>
              {{ t(playlistsLoading ? "home.discovery.refreshing" : "home.discovery.refresh") }}
            </SButton>
          </div>
        </div>
        <p
          v-if="discoveryNotice && recommendPlaylists.length > 0"
          role="status"
          class="text-xs text-on-surface-variant/65"
        >
          {{ discoveryNotice }}
        </p>
        <CoverList
          v-if="recommendPlaylists.length > 0"
          :items="recommendPlaylists"
          :virtual="false"
          :gap="16"
          show-source
          @click="openPlaylist"
        />
        <div
          v-else
          class="flex min-h-36 items-center justify-center gap-2 rounded-xl border border-dashed border-on-surface/12 text-sm text-on-surface-variant/60"
          role="status"
        >
          <SLoading v-if="playlistsLoading" class="size-4 text-primary/70" />
          <span>
            {{
              t(
                playlistsLoading
                  ? "common.loading"
                  : playlistsError
                    ? "home.discovery.loadFailed"
                    : "home.discovery.empty",
              )
            }}
          </span>
        </div>
      </section>
      <!-- 雷达歌单 -->
      <section v-if="radarPlaylists.length > 0" class="flex flex-col gap-3">
        <div>
          <h3 class="text-lg font-semibold text-on-surface">{{ t("home.radar.title") }}</h3>
          <p class="mt-0.5 text-xs text-on-surface-variant/50">{{ t("home.radar.subtitle") }}</p>
        </div>
        <CoverList :items="radarPlaylists" :virtual="false" :gap="16" @click="openPlaylist" />
      </section>
      <!-- 歌手推荐 -->
      <section v-if="artists.length > 0" class="flex flex-col gap-3">
        <div>
          <h3 class="text-lg font-semibold text-on-surface">{{ t("home.artists.title") }}</h3>
          <p class="mt-0.5 text-xs text-on-surface-variant/50">{{ t("home.artists.subtitle") }}</p>
        </div>
        <CoverList
          :items="artists"
          type="artist"
          :min-size="120"
          :virtual="false"
          :gap="16"
          @click="openArtist"
        />
      </section>
    </div>
  </div>
</template>
